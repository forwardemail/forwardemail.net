/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const os = require('node:os');
const punycode = require('node:punycode');
const { Buffer } = require('node:buffer');
const { pipeline } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { createPublicKey, randomBytes, createHmac } = require('node:crypto');

const Boom = require('@hapi/boom');
const dayjs = require('dayjs-with-plugins');
const getStream = require('get-stream');
const intoStream = require('into-stream');
const ip = require('ip');
const isSANB = require('is-string-and-not-blank');
const ms = require('ms');
const pMap = require('p-map');
const pMapSeries = require('p-map-series');
const parseErr = require('parse-err');
const prettyMilliseconds = require('pretty-ms');
const safeStringify = require('fast-safe-stringify');
const { encode } = require('html-entities');
const { SRS } = require('sender-rewriting-scheme');
const { Splitter, Joiner } = require('mailsplit');
const { dkimSign } = require('mailauth/lib/dkim/sign');
const { isURL } = require('@forwardemail/validator');

const pkg = require('../package.json');

const _ = require('./lodash');
const {
  authenticateSent,
  limits: authenticationLimits
} = require('./authentication-limits');
const bsonOverflowFallbackSave = require('./bson-overflow-fallback-save');
const isBsonOverflow = require('./is-bson-overflow');
const combineErrors = require('./combine-errors');
const createBounce = require('./create-bounce');
const createMtaStsCache = require('./create-mta-sts-cache');
const createSession = require('./create-session');
const { getSMTPAccessError } = require('./check-and-auto-approve-smtp');
const emailHelper = require('./email');
const getBlockedHashes = require('./get-blocked-hashes');
const getBounceInfo = require('./get-bounce-info');
const recordSmtpReputationReport = require('./record-smtp-reputation-report');

const { isSenderVerdict } = recordSmtpReputationReport;
const getErrorCode = require('./get-error-code');
const i18n = require('./i18n');
const isCodeBug = require('./is-code-bug');
const isEmail = require('./is-email');
const logger = require('./logger');
const parseRootDomain = require('./parse-root-domain');
const retryRequest = require('./retry-request');
const sendSmtpPreventedEmail = require('./send-smtp-prevented-email');
const spamScanner = require('./spam-scanner');
const { isPrivateHostResolved } = require('./is-private-host');
const { isTemporaryDnsError } = require('./is-retryable-error');
const sendEmail = require('./send-email');
const { addFeedbackFields, learnRejected } = require('./arf-report');
const { getOurSignatureData } = require('./sign-message');
const updateHeaders = require('./update-headers');
const { encoder } = require('./encoder-decoder');
const { encrypt, decrypt } = require('./encrypt-decrypt');
const shouldSendDSN = require('./should-send-dsn');
const { isWithinGracePeriod } = require('./is-within-grace-period');
const { canSendBounceTo } = require('./reserve-auto-reply');
const { grantSrsReverseOnce } = require('./srs-reverse');

// the most a Spam Scanner check is waited for as a message is sent (the send
// job gives a message two minutes in all, see `jobs/send-emails.js`)
const SPAM_CHECK_LIMIT = 45_000;

const config = require('#config');
const env = require('#config/env');
const { Emails, Users, Domains, Aliases } = require('#models');

const USER_AGENT = `${pkg.name}/${pkg.version}`;
const HOSTNAME = os.hostname();
const IP_ADDRESS = ip.address();
const ONE_SECOND_AFTER_UNIX_EPOCH = new Date(1000);

const RETURN_PATH =
  config.webHost === 'localhost' && config.env === 'development'
    ? 'localhost' // TODO: is this wrong? We want localhost or we need DNS involved?
    : config.webHost;

const srs = new SRS(config.srs);

function getTruthSourceSuspensionThreshold(category) {
  return category === 'virus'
    ? config.smtpSpamSuspensionVirusThreshold
    : config.smtpSpamSuspensionSpamThreshold;
}

async function getTruthSourceSuspensionState({
  client,
  domain,
  email,
  recipient,
  truthSource,
  category
}) {
  const ttlMs = config.smtpSpamSuspensionWindow;
  const prefix = `${config.fingerprintPrefix}:smtp_abuse:${domain.id}:${category}`;
  const emailId =
    isSANB(email.id) && email.id !== 'undefined'
      ? email.id
      : typeof email?._id?.toString === 'function'
      ? email._id.toString()
      : String(email._id);
  const normalizedRecipient = recipient.toLowerCase().trim();
  const normalizedTruthSource = truthSource.toLowerCase().trim();
  const dedupeKey = `${prefix}:event:${emailId}:${normalizedRecipient}:${normalizedTruthSource}`;
  const countKey = `${prefix}:count`;
  const recipientsKey = `${prefix}:recipients`;
  const truthSourcesKey = `${prefix}:truth_sources`;

  const wasAdded = await client.set(dedupeKey, 'true', 'PX', ttlMs, 'NX');

  if (wasAdded === 'OK') {
    await Promise.all([
      client.incr(countKey),
      client.sadd(recipientsKey, normalizedRecipient),
      client.sadd(truthSourcesKey, normalizedTruthSource),
      client.pexpire(dedupeKey, ttlMs),
      client.pexpire(countKey, ttlMs),
      client.pexpire(recipientsKey, ttlMs),
      client.pexpire(truthSourcesKey, ttlMs)
    ]);
  }

  const [count, uniqueRecipients, uniqueTruthSources] = await Promise.all([
    client.get(countKey),
    client.scard(recipientsKey),
    client.scard(truthSourcesKey)
  ]);

  const threshold = getTruthSourceSuspensionThreshold(category);
  const parsedCount = Number(count) || 0;
  const parsedUniqueRecipients = Number(uniqueRecipients) || 0;
  const parsedUniqueTruthSources = Number(uniqueTruthSources) || 0;

  return {
    count: parsedCount,
    threshold,
    uniqueRecipients: parsedUniqueRecipients,
    uniqueTruthSources: parsedUniqueTruthSources,
    shouldSuspend:
      parsedCount >= threshold &&
      (parsedUniqueRecipients >= config.smtpSpamSuspensionMinUniqueRecipients ||
        parsedUniqueTruthSources >= 2)
  };
}

//
// Mail of a domain that is suspended, or that has no SMTP access (which has a
// message of its own, as it is not suspended), is deferred until it may send
//
function createDomainSuspendedError(
  message = i18n.translateError('DOMAIN_SUSPENDED')
) {
  const err = Boom.badRequest(message);
  err.responseCode = 421;
  err.bounceCategory = 'policy';
  return err;
}

//
// Whether a message is one we sent in response to inbound mail (an
// auto-reply, or a bounce of inbound mail), whose recipient and content
// whoever sent that mail chose (these are capped on their own, see
// `helpers/reserve-auto-reply.js`), and not a delivery status notification
// for mail the user submitted (whose return address the user chose)
//
function isInboundTriggered(email) {
  return Boolean(email && email.is_bounce && !email.is_dsn);
}

//
// A delivery status notification to a return address outside the sender's
// domains only includes the original message's identifying headers and a
// truncated response (so it cannot carry content of the sender's choosing to
// an address the sender chose, see `helpers/create-bounce.js`)
//
//
// (a message Spam Scanner blocked or rejected is not sent back in its
// bounce either, whatever the sender asked for: only its headers)
//
function getBounceDsn(email, bounceTo, error) {
  if (error?.is_spam_scanner && bounceTo !== 'external')
    return {
      dsn: {
        ...(email && typeof email.dsn === 'object' ? email.dsn : {}),
        return: 'headers'
      }
    };
  if (bounceTo !== 'external') return {};
  return {
    dsn: {
      ...(email && typeof email.dsn === 'object' ? email.dsn : {}),
      return: 'headers',
      minimal: true
    }
  };
}

//
// The conditions a deferred email meets once it is due to be tried again, one
// for each of `config.smtpRetryIntervals`: it was last tried at least as long
// ago as mail of its age waits.
//
// (they are on `updated_at` and `date` alone, which the queue's index holds,
//  so the finder in `jobs/send-emails.js` reads mail that is due and no other)
//
function getRetryConditions(now = new Date()) {
  return config.smtpRetryIntervals.map(({ age, wait }, i, intervals) => ({
    updated_at: { $lte: new Date(now.getTime() - wait) },
    date: {
      $lte: new Date(now.getTime() - age),
      ...(intervals[i + 1]
        ? { $gt: new Date(now.getTime() - intervals[i + 1].age) }
        : {})
    }
  }));
}

// how long a deferred email of that age waits before it is tried again
function getRetryWait(age) {
  const interval = config.smtpRetryIntervals.findLast((i) => i.age <= age);
  return (interval || config.smtpRetryIntervals[0]).wait;
}

// whether `to` was already refused for good (a 5xx error)
function isRejected(email, to) {
  return (
    Array.isArray(email.rejectedErrors) &&
    email.rejectedErrors.some(
      (err) =>
        Number.isFinite(err.responseCode) &&
        err.responseCode >= 500 &&
        typeof err.recipient === 'string' &&
        err.recipient.toLowerCase() === to.toLowerCase()
    )
  );
}

// `email` is an Email object from mongoose
// `resolver` is a Tangerine instance

async function processEmail({ email, port = 25, resolver, client }) {
  const meta = {
    session: createSession(email),
    user: email.user,
    email: email._id,
    domains: [email.domain],
    ignore_hook: false
  };

  //
  // ATOMIC LOCK ACQUISITION
  //
  // Use findOneAndUpdate with conditions to atomically:
  // 1. Check if email exists
  // 2. Check if email is not already locked
  // 3. Check if email status is 'queued'
  // 4. Check if email date is in the past
  // 5. Lock the email if all conditions are met
  //
  // This prevents race conditions where multiple workers could
  // try to process the same email simultaneously.
  //
  try {
    const now = new Date();
    //
    // A `deferred` email is one whose previous attempt soft-failed (4xx); it is
    // a first-class retryable state, not a terminal one, so we claim it here the
    // same way as `queued` and normalize it back to `queued` on lock. We require
    // it to be due (see `getRetryConditions`) so an email that was just deferred
    // is not retried in a tight loop (the send-emails job runs every 30s); the
    // time-based `config.maxRetryDuration` bounce below still bounces messages
    // that keep failing past the retry window.
    //
    email = await Emails.findOneAndUpdate(
      {
        _id: email._id,
        is_locked: false,
        date: { $lte: now },
        $or: [
          { status: 'queued' },
          ...getRetryConditions(now).map((due) => ({
            status: 'deferred',
            ...due
          }))
        ]
      },
      {
        $set: {
          is_locked: true,
          locked_by: IP_ADDRESS,
          locked_at: now,
          status: 'queued'
        }
      },
      {
        new: true,
        returnDocument: 'after',
        // Lock acquisition is idempotent — if the write is lost due to
        // a replica failover, the email stays unlocked and gets picked up
        // on the next cycle. Using w:1 eliminates 500-700ms of replication
        // wait that was the primary cause of slow queries in the logs.
        writeConcern: { w: 1 }
      }
    );

    // If no document was returned, the email either:
    // - doesn't exist
    // - is already locked by another worker
    // - has a terminal status (already sent/bounced/rejected)
    // - was deferred and is not due to be tried again yet
    // - has a date in the future
    if (!email) {
      // TODO: remove debug instrumentation once queue issue is resolved
      console.log(
        '[DEBUG:process-email] lock acquisition returned null',
        JSON.stringify({ emailId: meta.email, ip: IP_ADDRESS })
      );
      logger.debug(
        'Email not available for processing (already locked, sent, or not ready)',
        meta
      );
      return;
    }

    // TODO: remove debug instrumentation once queue issue is resolved
    console.log(
      '[DEBUG:process-email] lock acquired',
      JSON.stringify({
        emailId: email._id,
        lockedBy: email.locked_by,
        status: email.status,
        ip: IP_ADDRESS
      })
    );
  } catch (err) {
    if (isBsonOverflow(err)) {
      err.isCodeBug = false;
      logger.error(err, { ...meta, bson_overflow_fallback: true });
      await Emails.findByIdAndUpdate(email._id, {
        $set: { status: 'bounced', is_locked: false },
        $unset: { locked_by: 1, locked_at: 1 }
      });
      return;
    }

    logger.debug(err, meta);
    return;
  }

  try {
    // ensure user, domain, and alias still exist and are all enabled
    let [user, domain, alias] = await Promise.all([
      Users.findById(email.user).lean().exec(),
      Domains.findById(email.domain)
        .populate(
          'members.user',
          `id plan ${config.userFields.isBanned} ${config.userFields.hasVerifiedEmail} ${config.userFields.planExpiresAt} ${config.userFields.stripeSubscriptionID} ${config.userFields.paypalSubscriptionID}`
        )
        .exec(),
      Aliases.findById(email.alias)
        .populate(
          'user',
          `id ${config.userFields.isBanned} email ${config.userFields.fullEmail} ${config.lastLocaleField}`
        )
        .lean()
        .exec()
    ]);

    // user must exist
    if (!user) throw Boom.notFound(i18n.translateError('INVALID_USER'));

    // user must not be banned
    if (user[config.userFields.isBanned])
      throw Boom.forbidden(i18n.translateError('ACCOUNT_BANNED'));

    // domain must exist
    if (!domain) throw Boom.notFound(i18n.translateError('INVALID_DOMAIN'));

    // domain must be on paid plan
    if (domain.plan === 'free')
      throw Boom.paymentRequired(
        i18n.translateError(
          'PLAN_UPGRADE_REQUIRED',
          user[config.lastLocaleField],
          `${config.urls.web}/my-account/domains/${punycode.toASCII(
            domain.name
          )}/billing?plan=enhanced_protection`
        )
      );

    // domain cannot be in suspended domains list
    if (_.isDate(domain.smtp_suspended_sent_at))
      throw createDomainSuspendedError();

    // domain must be enabled
    // (a link to finish the setup, or that it waits for approval)
    if (!domain.has_smtp)
      throw Boom.badRequest(
        getSMTPAccessError(domain, user[config.lastLocaleField])
      );

    // safeguard for global
    if (domain.is_global)
      throw Boom.notFound(
        i18n.translateError('EMAIL_SMTP_GLOBAL_NOT_PERMITTED')
      );

    //
    // TODO: domain must have credits to be accepted for processing
    //       (unless it is a non-global domain where one of the admins is an admin)
    //       (since they get unlimited credits, e.g. ourselves forwardemail.net)
    //

    // NOTE: we support catch-all passwords so alias may not always exist

    if (alias) {
      // alias must be enabled
      if (!alias.is_enabled)
        throw Boom.notFound(i18n.translateError('ALIAS_IS_NOT_ENABLED'));

      // user must exist
      if (!alias.user) {
        const err = new TypeError(i18n.translateError('INVALID_USER'));
        err.alias = alias;
        err.email = email;
        throw err;
        // throw Boom.notFound(i18n.translateError('INVALID_USER'));
      }

      // alias owner must not be banned
      if (alias.user[config.userFields.isBanned])
        throw Boom.forbidden(i18n.translateError('ACCOUNT_BANNED'));
    }

    //
    // validate that at least one paying, non-banned admin on >= same plan without expiration
    //
    const validPlans =
      domain.plan === 'team' ? ['team'] : ['team', 'enhanced_protection'];

    if (
      !domain.members.some(
        (m) =>
          m.user &&
          !m.user[config.userFields.isBanned] &&
          m.user[config.userFields.hasVerifiedEmail] &&
          validPlans.includes(m.user.plan) &&
          (new Date(m.user[config.userFields.planExpiresAt]).getTime() >=
            Date.now() ||
            isSANB(m.user[config.userFields.stripeSubscriptionID]) ||
            isSANB(m.user[config.userFields.paypalSubscriptionID]) ||
            // Allow access during 15-day grace period for paid users
            isWithinGracePeriod(m.user)) &&
          m.group === 'admin'
      )
    )
      throw Boom.paymentRequired(
        i18n.translateError('PAST_DUE_OR_INVALID_ADMIN')
      );

    // create log
    logger.debug('email queued', meta);

    const message = await Emails.getMessage(email.message);

    // after 5+ days of attempted delivery, send bounce email
    const shouldBounce =
      new Date(email.date).getTime() + config.maxRetryDuration < Date.now();

    if (shouldBounce) {
      //
      // TODO: send bounce email (which is in itself belongs in the queue and will consume a user's credit)
      //       (but only send the bounce email to the recipients that it failed to send to)
      //

      //
      // NOTE: this mirrors the same error and `config.maxRetryDuration` from email forwarding codebase
      //
      const err = new Error(
        `This message has been retried for the maximum period of ${prettyMilliseconds(
          config.maxRetryDuration,
          { verbose: true, secondsDecimalDigits: 0 }
        )} and has permanently failed.`
      );

      err.responseCode = 550;

      // helper boolean for setting "bounced" status (see email pre-save hook)
      err.maxRetryDuration = true;

      // lookup the email by id to get most recent data and version key (`__v`)
      email = await Emails.findById(email._id);
      if (!email) throw new Error('Email does not exist');

      // NOTE: save() will automatically remove from `rejectedErrors` any already `accepted`
      email.rejectedErrors.push(
        ...email.envelope.to.map((recipient) => {
          const error = parseErr(err);
          error.recipient = recipient;
          error.date = new Date();
          return error;
        })
      );

      // NOTE: we leave it up to the pre-save hook to determine the "status"
      email = await bsonOverflowFallbackSave(email, meta);

      const filteredErrors = email.rejectedErrors.filter(
        (error) =>
          isSANB(error.recipient) &&
          isEmail(error.recipient) &&
          !email.hard_bounces.includes(error.recipient) &&
          // code must be 550 (safeguard)
          getErrorCode(error) === 550
      );

      if (!email.is_bounce && filteredErrors.length > 0) {
        const hardBounces = [];
        await pMap(
          filteredErrors,
          async (error) => {
            try {
              // bounces are unique by email id, recipient, and error code
              const key = `${config.fingerprintPrefix}:${
                email.id
              }:${encoder.pack([error.recipient, getErrorCode(error)])}`;

              // prevent sending a duplicate bounce to this address
              const count = await client.incrby(key, 0);
              if (count > 0) return;

              // check for DSN here
              if (!shouldSendDSN(email, error.recipient, 'FAILURE')) return;

              // (bounces to a return address outside the domain are capped,
              // and one not sent for that is handled, so it is not retried)
              const bounceTo = await canSendBounceTo({ client, email, domain });
              if (!bounceTo) {
                client
                  .pipeline()
                  .incr(key)
                  .pexpire(key, config.fingerprintTTL)
                  .exec()
                  .then()
                  .catch((err) => logger.fatal(err));
                hardBounces.push(error.recipient);
                return;
              }

              const envelope = {
                from: punycode.toASCII(`mailer-daemon@${domain.name}`),
                to: email.envelope.from
              };

              const stream = await createBounce(
                {
                  ...(typeof email.toObject === 'function'
                    ? email.toObject()
                    : email),
                  ...getBounceDsn(email, bounceTo, error),
                  envelope
                },
                error,
                message
              );
              const raw = await getStream.buffer(stream);
              const bounceEmail = await Emails.queue({
                message: {
                  envelope,
                  raw
                },
                alias,
                domain,
                user,
                date: new Date(),
                is_bounce: true,
                is_dsn: true
              });

              // store that we sent this so we don't again
              client
                .pipeline()
                .incr(key)
                .pexpire(key, config.fingerprintTTL)
                .exec()
                .then()
                .catch((err) => logger.fatal(err));

              hardBounces.push(error.recipient);

              logger.debug('email created', {
                session: createSession(bounceEmail),
                user: bounceEmail.user,
                email: bounceEmail._id,
                domains: [bounceEmail.domain],
                ignore_hook: false
              });
            } catch (err) {
              logger.fatal(err, meta);
            }
          },
          { concurrency: config.concurrency }
        );

        if (hardBounces.length > 0) {
          try {
            await Emails.findByIdAndUpdate(
              email._id,
              {
                $addToSet: {
                  hard_bounces: {
                    $each: hardBounces
                  }
                }
              },
              { writeConcern: { w: 1 } }
            );
          } catch (err) {
            if (isBsonOverflow(err)) {
              err.isCodeBug = false;
              logger.error(err, { ...meta, bson_overflow_fallback: true });
              await Emails.findByIdAndUpdate(email._id, {
                $set: { status: 'bounced', is_locked: false },
                $unset: { locked_by: 1, locked_at: 1 }
              });
            } else {
              throw err;
            }
          }
        }
      }

      return;
    }

    //
    // check against list of emails suspended
    //
    // if all recipients are blocked then throw early
    // (otherwise the blocked ones are rejected as the rest is sent, below)
    //
    if (
      Array.isArray(domain.smtp_emails_blocked) &&
      domain.smtp_emails_blocked.length > 0 &&
      email.envelope.to.every((to) => domain.smtp_emails_blocked.includes(to))
    )
      throw Boom.forbidden(
        i18n.translateError(
          email.envelope.to.length === 1
            ? 'RECIPIENT_BLOCKED'
            : 'ALL_RECIPIENTS_BLOCKED'
        )
      );

    //
    // Spam Scanner's verdict (see `checkOutbound` in `helpers/spam-scanner.js`):
    // from the scan kept when the message was submitted, or a scan now (with
    // the language model's verdict on a close call, or for mail that was not
    // checked then, such as mail this server made); kept with the email, so a
    // retry is not scanned again
    //
    // (not the bounces we make, which only repeat a message's headers and why
    //  it was not delivered)
    //
    // In monitor mode (SPAM_SCANNER_MONITOR_ONLY) nothing is rejected or
    // deferred for it, and the message does not wait for it: a scan made now
    // runs alongside sending, and what it would block or reject is logged
    // (see `logResult`); but mail this server made with no scan kept from
    // when it was queued is waited for, and refused for what blocks it
    // (`blocksAsSent`), as it would have been then
    //
    // (what Spam Scanner's logs say of the email: not `meta.session`, which
    //  holds its recipients' addresses and its headers)
    const scanMeta = {
      email: email._id,
      user: email.user,
      domains: [email.domain]
    };
    let spamRejection;
    // (how long the check was waited for: the DNS queries of the message's
    //  authentication then take no longer than what is left of its time, see
    //  `authenticateSent`, so both stay within the send job's two minutes)
    let spamCheckTook = 0;
    // (the Spam Scanner settings of the domain, see `protectionOf`)
    const protection = spamScanner.protectionOf(domain);
    const scansAsSent =
      !email.is_dsn &&
      spamScanner.shouldScanOutbound(email.envelope, domain.name);
    // (in monitor mode, not a message larger than a scan that only logs
    //  reads, which would only take a send slot, see `withSendSlot`; counted
    //  as skipped, see `flushStats`)
    const tooLargeToLog =
      !spamScanner.isEnforcing() &&
      !spamScanner.blocksAsSent(email.spam_scan) &&
      config.spamScanner.maxSize > 0 &&
      message.length > config.spamScanner.maxSize;
    // (only one that would have been scanned: not one decided by the scan
    //  kept from when it was submitted, see `checkOutbound`)
    if (
      scansAsSent &&
      tooLargeToLog &&
      config.spamScanner.enabled &&
      (!spamScanner.isCurrent(email.spam_scan, protection) ||
        (spamScanner.needsLanguageModel(email.spam_scan) &&
          email.spam_scan.blocking.length === 0))
    )
      spamScanner.countSkipped('sending', 'skipped_size');
    if (scansAsSent && !tooLargeToLog) {
      const checking = spamScanner
        .checkOutbound({
          message,
          stored: email.spam_scan,
          envelope: email.envelope,
          session: { id: String(email._id) },
          client,
          resolver,
          protection
        })
        .then(async (check) => {
          // (not for one queued unchecked in monitor mode, see `blocksAsSent`:
          //  a result that came after the message stopped waiting for it
          //  would be kept without what refuses it, and the next attempt
          //  would send it, so that attempt scans it again)
          if (check.scanned && !spamScanner.blocksAsSent(email.spam_scan)) {
            try {
              await Emails.findByIdAndUpdate(
                email._id,
                { $set: { spam_scan: check.stored } },
                // (not `updated_at`, which retries and backoff go by)
                { timestamps: false, writeConcern: { w: 1 } }
              );
            } catch (err) {
              // (scanned again on the next attempt)
              spamScanner.errorOften('spam scanner could not keep its result', {
                error: err,
                email: String(email._id)
              });
            }
          }

          return check;
        });

      // (in monitor mode waited for only by one refused for what blocks it,
      //  see `blocksAsSent`)
      let check = null;
      if (
        spamScanner.isEnforcing() ||
        spamScanner.blocksAsSent(email.spam_scan)
      ) {
        // (no longer than a check may take before the message is sent within
        //  the send job's time for it: one that took longer is unchecked)
        const limit = new AbortController();
        const checkStarted = Date.now();
        try {
          check = await Promise.race([
            checking,
            delay(SPAM_CHECK_LIMIT, null, { signal: limit.signal }).then(
              () => ({ verdict: 'unchecked', enforced: false, stored: null }),
              () => null
            )
          ]);
        } finally {
          limit.abort();
          spamCheckTook = Date.now() - checkStarted;
        }
      } else
        checking.catch((err) =>
          spamScanner.errorOften('spam scanner could not check a message', {
            error: err,
            email: String(email._id)
          })
        );

      if (check?.verdict === 'unchecked') {
        // (tried again later, as a temporary error, out of monitor mode; or
        //  sent unchecked, with SPAM_SCANNER_OUTBOUND_FAIL_CLOSED=false; see
        //  `holdUnchecked`)
        if (
          await spamScanner.holdUnchecked({
            client,
            // (in monitor mode, one refused for what blocks it as it is
            //  sent, see `blocksAsSent`, is held back too: it could carry
            //  what is refused)
            failed: spamScanner.blocksAsSent(email.spam_scan),
            // (when it was first to be sent: the later of when it was
            //  queued and the date it was scheduled for)
            since: Math.max(
              new Date(email.created_at).getTime() || 0,
              new Date(email.date).getTime() || 0
            ),
            meta: {
              ...scanMeta,
              ignore_hook: false,
              ...(check.stored ? { links_incomplete: true } : {})
            }
          })
        ) {
          const err = Boom.badRequest(
            i18n.translateError('SPAM_SCANNER_UNCHECKED_RETRY')
          );
          err.isCodeBug = false;
          err.ignoreHook = true;
          throw err;
        }
      } else if (
        check?.enforced &&
        (check.verdict === 'block' ||
          //
          // (spam is not rejected for auto-replies, redirects and bounces,
          //  which get no bounce of their own and would just disappear, nor
          //  for the rest of a message already sent to some recipients)
          //
          (check.verdict === 'spam' &&
            !email.is_bounce &&
            !(Array.isArray(email.accepted) && email.accepted.length > 0)))
      ) {
        // (each recipient is rejected below, see `createRejection`)
        spamRejection = check;
        logger.warn(
          new Error(`Outbound message prevented: ${check.response}`),
          {
            ...scanMeta,
            ignore_hook: false,
            spam_scanner: true,
            verdict: check.verdict,
            score: check.stored.score
          }
        );
        sendSmtpPreventedEmail({
          Domains,
          client,
          domain,
          category: check.verdict === 'block' ? 'virus' : 'spam',
          responseCode: check.verdict === 'block' ? 554 : 550,
          response: check.response,
          email: {
            envelope: email.envelope,
            messageId: email.messageId,
            subject: email.subject,
            date: email.date
          }
        })
          .then()
          .catch((err) =>
            logger.fatal(err, { ...scanMeta, ignore_hook: true })
          );
      }
    }

    //
    // prepare message for sending with mailsplit
    //
    // - [x] remove Bcc header
    // - [x] set Message-ID header
    // - [x] set Date header
    // - [x] add X-* headers (e.g. version + report-to)
    // - [x] DKIM sign message
    // - [x] rewrite envelope From with SRS using CNAME (custom Return-Path but we don't add this header since IMAP does)
    // - [x] verify DKIM
    // - [x] verify SPF
    // - [x] verify DMARC
    //
    // headers can be modified until passed to a joiner
    const splitter = new Splitter();
    const joiner = new Joiner();

    let hasNewsletter = false;

    // these are used for bounce webhooks
    let listId;
    let listUnsubscribe;
    let feedbackId;

    // <https://github.com/andris9/mailsplit#events>

    splitter.on('data', (data) => {
      if (data.type !== 'node' || data.root !== true) return;
      // - data.headers.get
      // - data.headers.getFirst
      // - data.headers.hasHeader
      // - data.headers.add(key, value)
      // - data.headers.update(key, value)
      // - data.headers.remove(key)
      // - data.disposition = 'attachment' or 'inline'
      // - data.value

      //
      // NOTE: if user did not have newsletter add-on approval for the domain
      //       then throw an error and email admins if not sent already for approval
      //       (e.g. user's can use our service with ListMonk, etc)
      //       <https://github.com/knadh/listmonk>
      //
      //       * `List-Id`
      //       * `List-Unsubscribe`
      //
      //       if the message had any of these headers then don't allow
      //       <https://www.jitbit.com/maxblog/18-detecting-outlook-autoreplyout-of-office-emails-and-x-auto-response-suppress-header/>
      //       <https://github.com/nodemailer/smtp-server/issues/129>
      //       <https://www.arp242.net/autoreply.html>
      //
      // NOTE: hasHeader from mailsplit library is case-insensitive and trimmed
      //
      // <https://datatracker.ietf.org/doc/html/rfc5230#:~:text=Implementations%20SHOULD%20NOT,in%20%5BRFC3834%5D.>
      if (
        //
        // NOTE: vacation responders are bounces (aka auto responses) and have "precedence" header
        //       (in future we may want to rewrite for readability `is_bounce` to `is_auto_response`)
        //
        !email.is_bounce &&
        (data.headers.hasHeader('list-id') ||
          data.headers.hasHeader('list-subscribe') ||
          data.headers.hasHeader('list-unsubscribe') ||
          data.headers.hasHeader('list-help') ||
          data.headers.hasHeader('list-post') ||
          data.headers.hasHeader('list-owner') ||
          data.headers.hasHeader('list-archive') ||
          (data.headers.hasHeader('precedence') &&
            ['bulk', 'list'].includes(
              data.headers.getFirst('precedence').toLowerCase().trim()
            )))
      )
        hasNewsletter = true;

      //
      // NOTE: these are used for bounce webhooks
      //
      if (data.headers.hasHeader('list-id'))
        listId = data.headers.getFirst('list-id');
      if (data.headers.hasHeader('list-unsubscribe'))
        listUnsubscribe = data.headers.getFirst('list-unsubscribe');
      if (data.headers.hasHeader('feedback-id'))
        feedbackId = data.headers.getFirst('feedback-id');

      // remove Bcc header
      data.headers.remove('bcc');

      // set Message-ID header
      const messageId = data.headers.getFirst('message-id');
      if (!messageId || messageId !== `<${email.messageId}>`) {
        data.headers.remove('message-id');
        data.headers.add('Message-ID', `<${email.messageId}>`);
      }

      // set Date header
      const date = data.headers.getFirst('date');
      const dateValue = new Date(date);
      if (
        !date ||
        dateValue.toString() === 'Invalid Date' ||
        dateValue < ONE_SECOND_AFTER_UNIX_EPOCH ||
        dateValue.getTime() !== new Date(email.date).getTime()
      ) {
        data.headers.remove('date');
        data.headers.add(
          'Date',
          new Date(email.date).toUTCString().replace(/GMT/, '+0000')
        );
      }

      // add X-* headers (e.g. version + report-to)
      updateHeaders(data.headers);

      // additional headers to add specifically for outbound smtp
      // (and none naming a forwarding destination, which only our MX servers
      //  add, see `helpers/arf-recipient-block.js`)
      data.headers.remove('x-forward-email-report');
      data.headers.remove('x-forward-email-sender');
      // (nor any X-Spam-Scanner-* header a sender added, nor, out of monitor
      //  mode, where ours are the standard X-Spam-* ones too, any of those:
      //  either would read as our verdict to whoever receives it)
      spamScanner.removeHeaders(data.headers);
      data.headers.add(
        'X-Forward-Email-Sender',
        `rfc822; ${[
          punycode.toASCII(email.envelope.from),
          HOSTNAME,
          IP_ADDRESS
        ].join(', ')}`
        // data.headers.lines.length
      );
      data.headers.remove('x-forward-email-id');
      data.headers.add(
        'X-Forward-Email-ID',
        email.id
        // data.headers.lines.length
      );
      // (where mailbox providers send their users' complaints about it,
      //  RFC 9477, and what names it in them)
      addFeedbackFields(data.headers, email.id);
    });

    // if domain does not have DKIM key/selector then create one
    if (!isSANB(domain.dkim_private_key) || !isSANB(domain.return_path)) {
      domain.skip_payment_check = true;
      domain.skip_verification = true;
      // Set audit metadata for system-initiated DKIM key generation
      domain.__audit_metadata = {
        isSystem: true
      };
      domain = await domain.save();
    }

    // (with pipeline an error of any stream, such as mailsplit refusing a
    //  header over 1 MB, rejects: with pipe it was uncaught and this never
    //  settled)
    const unsigned = await getStream.buffer(
      pipeline(intoStream(message), splitter, joiner, () => {})
    );

    //
    // (a message Spam Scanner blocked or rejected is not sent, so the checks
    // of how it would be sent below are skipped: it is rejected for each
    // recipient, not retried for a setting of the domain)
    //
    if (hasNewsletter && !domain.has_newsletter && !spamRejection) {
      // only send email if it's not sent yet or been more than three days without approval
      if (
        !_.isDate(domain.newsletter_sent_at) ||
        new Date(domain.newsletter_sent_at).getTime() <
          dayjs().subtract(3, 'days').toDate().getTime()
      ) {
        // send an email to all admins of the domain
        const obj = await Domains.getToAndMajorityLocaleByDomain(domain);
        const subject = i18n.translate(
          'NEWSLETTER_APPROVAL_REQUIRED_SUBJECT',
          obj.locale,
          domain.name
        );
        const message = i18n.translate(
          'NEWSLETTER_APPROVAL_REQUIRED_MESSAGE',
          obj.locale,
          domain.name
        );
        // Fire-and-forget: alert emails must not block delivery.
        // If our SMTP transport is rate-limited/overloaded, awaiting
        // this would hang processEmail and freeze the queue.
        emailHelper({
          template: 'alert',
          message: {
            to: obj.to,
            subject
          },
          locals: {
            message,
            locale: obj.locale
          }
        })
          .then()
          .catch((err) => logger.fatal(err, { ignore_hook: true }));
        //
        // support is asked to review it (like SMTP access requests), with
        // replies going to the domain's admins and a link to the domain
        // (it was a Bcc of the email above, so a reply went to ourselves)
        //
        emailHelper({
          template: 'alert',
          message: {
            to: config.supportEmail,
            replyTo: obj.to,
            subject
          },
          locals: {
            message: `<p>${_.escape(
              domain.name
            )} attempted to send an outbound SMTP newsletter and needs newsletter approval.</p><a href="${
              config.urls.web
            }/admin/domains?name=${encodeURIComponent(
              domain.name
            )}" class="btn btn-dark btn-md">Review Domain</a>`,
            locale: obj.locale
          }
        })
          .then()
          .catch((err) => logger.fatal(err, { ignore_hook: true }));
        await Domains.findByIdAndUpdate(domain._id, {
          $set: {
            newsletter_sent_at: new Date()
          }
        });
      }

      throw Boom.badRequest(
        i18n.translateError('NEWSLETTER_USAGE_NOT_APPROVED')
      );
    }

    //
    // NOTE: we switched to use mailauth vs nodemailer for DKIM signing since body hash calculations were different
    //       <https://github.com/postalsys/mailauth/issues/39>
    //       <https://github.com/postalsys/mailauth/issues/17>
    //
    // <https://github.com/postalsys/mailauth#signing>
    //
    const signResult = await dkimSign(unsigned, {
      canonicalization: 'relaxed/relaxed',
      algorithm: 'rsa-sha256',
      signTime: new Date(),
      headerList: config.dkimHeaderList,
      signatureData: [
        {
          signingDomain: punycode.toASCII(domain.name),
          selector: domain.dkim_key_selector,
          privateKey: decrypt(domain.dkim_private_key),
          algorithm: 'rsa-sha256',
          canonicalization: 'relaxed/relaxed'
        },
        // (as it is signed when sent, see `helpers/sign-message.js`)
        ...getOurSignatureData(domain)
      ]
    });

    if (signResult.errors.length > 0) {
      const err = combineErrors(signResult.errors.map((error) => error.err));
      // we may want to remove cyclical reference
      // for (const error of signResult.errors) {
      //   delete error.err;
      // }
      err.signResult = signResult;
      throw err;
    }

    const signatures = Buffer.from(signResult.signatures, 'utf8');

    // create new raw message
    const raw = Buffer.concat(
      [signatures, unsigned],
      signatures.length + unsigned.length
    );

    //
    // if domain has CNAME pointing to forwardemail.net with the domain.return_path
    // then use that as the return path for SRS rewrite, otherwise use our normal value
    //
    let srsDomain;
    const returnPath = `${domain.return_path}.${punycode.toASCII(domain.name)}`;
    let returnPathResults;
    // (a lookup that got no answer, e.g. our resolver timing out or being
    //  throttled, says nothing about the domain's setup)
    let isLookupFailure = false;
    try {
      returnPathResults = await resolver.resolveCname(returnPath);
      if (
        Array.isArray(returnPathResults) &&
        isSANB(returnPathResults[0]) &&
        returnPathResults[0] === RETURN_PATH
      )
        srsDomain = returnPath;
    } catch (err) {
      isLookupFailure = isTemporaryDnsError(err);
      logger.warn(err, meta);
    }

    // verify Return-Path (enforces domain reputation)
    if (srsDomain !== returnPath && !spamRejection) {
      //
      // NOTE: this indicates typically an outbound SMTP configuration issue
      //       (as a courtesy send this once a week to the user on a per-domain basis)
      //       (not when the lookup got no answer: the message is deferred and
      //       tried again either way)
      //
      const cache =
        isLookupFailure || (await client.get(`return_path_check:${domain.id}`));
      if (!cache) {
        await client.set(
          `return_path_check:${domain.id}`,
          true,
          'PX',
          ms('1d')
        );
        // send an email to all admins of the domain
        const obj = await Domains.getToAndMajorityLocaleByDomain(domain);
        const subject = i18n.translate(
          'RETURN_PATH_ERROR_SUBJECT',
          obj.locale,
          domain.name
        );
        const message = i18n.translate(
          'RETURN_PATH_ERROR_MESSAGE',
          obj.locale,
          domain.name,
          `${config.urls.web}/${
            obj.locale
          }/my-account/domains/${punycode.toASCII(domain.name)}/verify-smtp`
        );
        // TODO: if error occurs then unset cache
        // Fire-and-forget: alert emails must not block delivery.
        emailHelper({
          template: 'alert',
          message: {
            to: obj.to,
            subject
          },
          locals: {
            message,
            locale: obj.locale
          }
        })
          .then()
          .catch((err) => logger.fatal(err, { ignore_hook: true }));
      }

      const err = Boom.badRequest(i18n.translateError('INVALID_RETURN_PATH'));
      err.returnPathResults = returnPathResults;
      err.srsDomain = srsDomain;
      err.returnPath = returnPath;
      throw err;
    }

    // rewrite envelope From with SRS using CNAME
    // (custom Return-Path but we don't add this header since IMAP does)
    const envelope = {
      from: punycode
        .toASCII(email.envelope.from)
        .toLowerCase()
        .endsWith(`@${env.WEB_HOST}`)
        ? punycode.toASCII(email.envelope.from)
        : srs.forward(punycode.toASCII(email.envelope.from), srsDomain),
      to: [...email.envelope.to]
    };

    // allow a few replies to the SRS address per recipient (e.g. bounces or
    // an auto-reply to the Return-Path, see `helpers/srs-reverse`)
    if (
      envelope.from !== punycode.toASCII(email.envelope.from) &&
      !spamRejection
    )
      await grantSrsReverseOnce(
        client,
        envelope.from,
        String(email._id),
        Math.max(1, envelope.to.length) * config.srsReverseRepliesPerDestination
      );

    // development mode hack for passing SPF
    let ip = IP_ADDRESS;
    if (config.webHost === 'localhost' && config.env === 'development') {
      const ips = await resolver.resolve('forwardemail.net');
      ip = ips[0];
    }

    const { dkim, spf, dmarc } = spamRejection
      ? { dkim: { results: [] }, spf: null, dmarc: null }
      : // (our own signature, which comes first, and a few more: mailauth
        //  hashes the body once for each, and a sender may add hundreds; and
        //  at most so many DNS queries, see `helpers/authentication-limits`)
        await authenticateSent(raw, {
          sender: envelope.from,
          ip,
          helo: HOSTNAME,
          mta: HOSTNAME,
          disableArc: true,
          disableBimi: true,
          resolver: resolver.resolve,
          // (what is left of the time the check and these queries may take
          //  together, at least 10s)
          timeout: Math.max(
            10_000,
            authenticationLimits.timeout - spamCheckTook
          )
        });

    const dkimPublicKey = createPublicKey(
      Buffer.from(
        `-----BEGIN PUBLIC KEY-----\n${domain.dkim_public_key.toString(
          'base64'
        )}\n-----END PUBLIC KEY-----`
      ),
      { encoding: 'base64' }
    );

    let dkimAlignedMatch;

    try {
      dkimAlignedMatch = dkim?.results
        ? dkim.results.find((result) => {
            const isAligned =
              punycode.toASCII(result.signingDomain) ===
                punycode.toASCII(domain.name) &&
              result.selector === domain.dkim_key_selector &&
              result?.status?.result === 'pass' &&
              ((result?.status?.aligned &&
                punycode.toASCII(result.status.aligned) ===
                  punycode.toASCII(domain.name)) ||
                (result?.status?.aligned &&
                  punycode.toASCII(result.status.aligned) ===
                    parseRootDomain(punycode.toASCII(domain.name))));

            if (!isAligned) return;

            // <https://github.com/postalsys/mailauth/issues/48#issuecomment-1797936586>
            return dkimPublicKey.equals(createPublicKey(result.publicKey));
          })
        : false;
    } catch (err) {
      logger.fatal(err);
    }

    // verify DKIM
    // <https://github.com/postalsys/mailauth/issues/48>

    // TODO: https://github.com/postalsys/mailauth/issues/58
    let bodyHashIssue = false;
    if (
      dkim.results &&
      dkim.results.some(
        (r) =>
          r.status?.comment === 'body hash did not verify' &&
          punycode.toASCII(r.signingDomain) === punycode.toASCII(domain.name) &&
          r.selector === domain.dkim_key_selector &&
          ((r.status?.aligned &&
            punycode.toASCII(r.status.aligned) ===
              punycode.toASCII(domain.name)) ||
            (r.status?.aligned &&
              punycode.toASCII(r.status.aligned) ===
                parseRootDomain(punycode.toASCII(domain.name))))
      )
    )
      bodyHashIssue = true;

    if (!spamRejection && !bodyHashIssue && (!dkim || !dkimAlignedMatch)) {
      const err = Boom.badRequest(
        i18n.translateError('INVALID_DKIM_SIGNATURE')
      );
      err.dkim = dkim;
      throw err;
    }

    // verify SPF
    if (
      !spamRejection &&
      (!spf ||
        !spf.domain ||
        ![
          `${domain.return_path}.${punycode.toASCII(domain.name)}`,
          env.WEB_HOST
        ].includes(punycode.toASCII(spf.domain)) ||
        spf?.status?.result !== 'pass')
    ) {
      const err = Boom.badRequest(i18n.translateError('INVALID_SPF_RESULT'));
      if (spf) err.spf = spf;
      err.envelope = envelope;
      err.srsDomain = srsDomain;
      err.returnPath = returnPath;
      throw err;
    }

    // verify DMARC
    if (
      !spamRejection &&
      (!dmarc ||
        (dmarc?.domain &&
          punycode.toASCII(dmarc.domain) !== punycode.toASCII(domain.name) &&
          dmarc?.domain &&
          punycode.toASCII(dmarc.domain) !==
            parseRootDomain(punycode.toASCII(domain.name))) ||
        // !isSANB(dmarc?.policy) ||
        // !['none', 'reject', 'quarantine'].includes(dmarc.policy) ||
        // dmarc?.policy !== 'reject' ||
        dmarc?.status?.result !== 'pass' ||
        (typeof dmarc?.pct === 'number' && dmarc.pct !== 100))
    ) {
      const err = Boom.badRequest(i18n.translateError('INVALID_DMARC_RESULT'));
      if (dmarc) err.dmarc = dmarc;
      throw err;
    }

    //
    // accepted [String]
    // rejectedErrors [Object] (an Array of Objects which were parsed Errors via `parse-err`)
    //
    // - [x] filter out recipients already accepted
    // - [x] filter out recipients that have 5xx errors and were already rejected
    // - [x] group by same target
    //
    // NOTE: `sendEmail` either throws an error or returns an info nodemailer object
    //       info = { accepted: [String], rejected: [String], rejectedErrors [err] }
    //       (whereas `err` in `rejectedErrors` has `err.recipient`)
    //       (if an error is thrown then it is assumed that all recipients to target failed)
    //
    const map = new Map();
    for (const to of envelope.to) {
      // filter out recipients already accepted
      if (
        Array.isArray(email.accepted) &&
        email.accepted.includes(to.toLowerCase())
      )
        continue;

      // filter out recipients that have 5xx errors and were already rejected
      if (isRejected(email, to)) continue;

      // group by same target
      const target = to.split('@')[1];
      if (map.has(target)) {
        map.set(target, map.get(target).add(to));
      } else {
        map.set(target, new Set([to]));
      }
    }

    // safeguard
    if (map.size === 0) {
      //
      // NOTE: this is a safeguard so that if every envelope recipient
      //       already accepted or rejected it (e.g. an attempt that ended
      //       before it was saved) the pre-save hook sets its final status
      //
      email = await Emails.findById(email._id);
      if (!email) throw new Error('Email does not exist');
      email = await bsonOverflowFallbackSave(email, meta);

      return;
    }

    const cache = createMtaStsCache(client);

    // sort by targets from trusted list first so that we can block spam quickly
    const keys = _.sortBy([...map.keys()], (key) =>
      config.truthSources.has(parseRootDomain(key)) ? 0 : 1
    );

    // prepare an array of emails to send to
    const addresses = [];
    for (const target of keys) {
      addresses.push(...map.get(target));
    }

    // (set once a truth source rejects the message as spam or a virus below:
    //  the rest is not sent, nor is it when this message is tried again)
    let isSpamRejected =
      user.group !== 'admin' &&
      domain.name !== env.WEB_HOST &&
      !isInboundTriggered(email) &&
      Boolean(alias?._id) &&
      email.rejectedErrors.some(
        (err) =>
          err.truthSource &&
          ['virus', 'spam'].includes(err.bounceInfo?.category)
      );
    const rejectRecipient = (err, to) => {
      const error = parseErr(err);
      error.recipient = to;
      error.date = new Date();
      return { accepted: [], rejected: to, rejectedErrors: [error] };
    };

    let results = [];
    if (addresses.length > 0)
      results = await pMap(
        addresses,

        async (address) => {
          const to = address.toLowerCase();
          const target = address.split('@')[1];

          const isRecipientBlocked =
            Array.isArray(domain.smtp_emails_blocked) &&
            (domain.smtp_emails_blocked.includes(address) ||
              domain.smtp_emails_blocked.includes(to));
          if (isSpamRejected || isRecipientBlocked) {
            // (a refusal as spam suspends nothing by itself, see below)
            const err = Boom.forbidden(
              i18n.translateError(
                isRecipientBlocked
                  ? 'RECIPIENT_BLOCKED'
                  : 'SPAM_REJECTED_NOT_SENT'
              )
            );
            err.responseCode = 550;
            // (not sent to, so there is no bounce of its own for it, see below)
            if (!isRecipientBlocked) err.is_spam_rejected = true;
            return rejectRecipient(err, to);
          }

          //
          // check if exists for domain being blocked
          // (ensures real-time blocking working)
          // or if the domain no longer has smtp access
          //
          const blocked = await Domains.findOne({
            $or: [
              {
                _id: domain._id,
                has_smtp: false
              },
              {
                _id: domain._id,
                is_smtp_suspended: true
              }
            ]
          })
            .select('is_smtp_suspended')
            .lean()
            .exec();

          // (the others being sent to go on, and their results are kept)
          if (blocked)
            return rejectRecipient(
              createDomainSuspendedError(
                blocked.is_smtp_suspended
                  ? undefined
                  : getSMTPAccessError(domain, user[config.lastLocaleField])
              ),
              to
            );

          try {
            // (blocked or rejected by Spam Scanner, see above)
            if (spamRejection)
              throw spamScanner.createRejection(spamRejection, to);

            //
            // if target is our own service then ignore
            //
            if (target !== env.WEB_HOST) {
              //
              // NOTE: check `target` against recently blocked domains and if so then retry later
              //       (this gives postmasters like Outlook and Gmail a back-off period)
              //       (and gives opportunity for another server to try sending it)
              //
              const isRecentlyBlocked = await Emails.findOne({
                updated_at: {
                  $gte: dayjs().subtract(1, 'hour').toDate(),
                  $lte: new Date()
                },
                has_blocked_hashes: true,
                blocked_hashes: {
                  $in: getBlockedHashes(IP_ADDRESS)
                },
                rejectedErrors: {
                  $elemMatch: {
                    date: {
                      $gte: dayjs().subtract(1, 'hour').toDate(),
                      $lte: new Date()
                    },
                    target,
                    'bounceInfo.category': 'blocklist',
                    'mx.localAddress': IP_ADDRESS
                  }
                }
              })
                .hint({ has_blocked_hashes: 1, updated_at: -1 })
                .select('_id')
                .lean()
                .maxTimeMS(5000)
                .exec();

              if (isRecentlyBlocked) {
                const err = Boom.badRequest(
                  i18n.translateError(
                    'RECENTLY_BLOCKED',
                    i18n.config.defaultLocale,
                    target
                  )
                );
                err.is_recently_blocked = true;
                throw err;
              }
            }

            const options = {
              session: createSession(email),
              cache,
              target,
              port,
              envelope: {
                from: envelope.from,
                to
              },
              raw: unsigned,
              localAddress: IP_ADDRESS,
              localHostname: HOSTNAME,
              resolver,
              client,
              // (an alias with WKD lookup disabled does not encrypt the
              // messages it sends to a key found with WKD either, see #621)
              hasWkdDisabled: alias?.has_wkd_disabled === true
            };

            // NOTE: sendEmail will PGP/DKIM sign the message
            const info = await sendEmail(options, email, domain);
            logger.debug('sent email', {
              info,
              options: _.omit(options, ['raw', 'session']),
              session: options.session
            });

            //
            // Recorded now, not only once every recipient was tried, so that
            // it is not sent to this one again if this attempt does not end
            // (e.g. a restart while another recipient's server is slow), and
            // the lock lasts while the message makes progress
            // (see jobs/unlock-emails)
            //
            if (addresses.length > 1 && info?.accepted?.length > 0) {
              try {
                await Emails.updateOne(
                  { _id: email._id },
                  {
                    $addToSet: { accepted: to },
                    $set: { locked_at: new Date() }
                  },
                  { writeConcern: { w: 1 } }
                );
              } catch (err) {
                // (it was delivered: it is saved with the rest below)
                logger.fatal(err, meta);
              }
            }

            return info;
          } catch (err) {
            // log the error (dups will be removed)
            logger.error(err, {
              user: email.user,
              email: email._id,
              domains: [email.domain],
              session: createSession(email)
            });

            //
            // spam and virus verdicts from truth sources count against the
            // sender's reputation (for every sender, including catch-all
            // passwords that do not resolve to an alias)
            //
            if (
              user.group !== 'admin' &&
              domain.name !== env.WEB_HOST &&
              err.truthSource &&
              // (not for bounces and auto-replies we send in response to other
              // mail, whose recipients whoever sent that mail chose)
              !isInboundTriggered(email) &&
              // (only permanent verdicts about the message, not deferrals or
              // verdicts about our shared IP addresses)
              isSenderVerdict(err)
            ) {
              try {
                // (not for domains an internal admin owns)
                const isInternal = await Users.exists({
                  _id: {
                    $in: domain.members
                      .filter((m) => m.user && m.group === 'admin')
                      .map((m) =>
                        typeof m.user === 'object' &&
                        typeof m?.user?._id === 'object'
                          ? m.user._id
                          : m.user
                      )
                  },
                  group: 'admin'
                });
                if (!isInternal) {
                  await recordSmtpReputationReport({
                    Users,
                    client,
                    user,
                    domain,
                    email,
                    recipient: to,
                    truthSource: err.truthSource,
                    category: err.bounceInfo.category
                  });
                  // (and a message rejected as spam is learned by every
                  //  server's classifier, as a feedback loop's report of it
                  //  is, see `learnRejected`)
                  //  (not waited for, so sending goes on meanwhile)
                  if (err.bounceInfo.category === 'spam')
                    learnRejected(client, {
                      raw: unsigned,
                      email,
                      recipient: to
                    }).catch((err) => logger.fatal(err, { email: email.id }));
                }
              } catch (_err) {
                logger.fatal(_err, { ...meta, ignore_hook: true });
              }
            }

            //
            // if the SMTP response was from trusted root host and it was rejected for spam/virus
            // then denylist the sender (probably a low-reputation domain name spammer)
            //
            if (
              user.group !== 'admin' &&
              domain.name !== env.WEB_HOST &&
              err.truthSource &&
              // (not for mail sent in response to inbound mail, see above)
              !isInboundTriggered(email) &&
              // Catch-all passwords and stale queued emails may not resolve to
              // an Alias document. Only persisted aliases can be suspended or
              // generate a suspension notification.
              alias &&
              alias._id &&
              typeof err.bounceInfo === 'object' &&
              typeof err.bounceInfo.category === 'string' &&
              ['virus', 'spam'].includes(err.bounceInfo.category)
            ) {
              isSpamRejected = true;
              // if any of the domain admins are admins then don't ban
              const adminExists = await Users.exists({
                _id: {
                  $in: domain.members
                    .filter((m) => m.user && m.group === 'admin')
                    .map((m) =>
                      typeof m.user === 'object' &&
                      typeof m?.user?._id === 'object'
                        ? m.user._id
                        : m.user
                    )
                },
                group: 'admin'
              });

              const abuseState = await getTruthSourceSuspensionState({
                client,
                domain,
                email,
                recipient: to,
                truthSource: err.truthSource,
                category: err.bounceInfo.category
              });

              if (!adminExists && abuseState.shouldSuspend) {
                // Suspend the specific alias that triggered the detection
                // NOTE: must set is_smtp_suspended explicitly because
                // findByIdAndUpdate does not trigger pre-validate hooks
                if (alias && alias._id) {
                  await Aliases.findByIdAndUpdate(alias._id, {
                    $set: {
                      smtp_suspended_sent_at: new Date(),
                      is_smtp_suspended: true
                    }
                  });

                  // Log alias suspension for monitoring
                  const suspensionError = new TypeError(
                    `Alias ${alias.name}@${domain.name} (ID ${
                      alias._id
                    }) was suspended from SMTP access after ${
                      abuseState.count
                    } trusted-source ${
                      err.bounceInfo.category
                    } detections within ${prettyMilliseconds(
                      config.smtpSpamSuspensionWindow,
                      { verbose: true, secondsDecimalDigits: 0 }
                    )}`
                  );
                  suspensionError.err = err;
                  suspensionError.smtpSpamSuspension = abuseState;
                  logger.error(suspensionError, meta);

                  // Notify domain admins that alias was suspended
                  Domains.getToAndMajorityLocaleByDomain(domain)
                    .then(({ to, locale }) =>
                      emailHelper({
                        template: 'alert',
                        message: {
                          to,
                          bcc: config.alertsEmail,
                          locale,
                          subject: `Alias suspended: ${alias.name}@${domain.name}`
                        },
                        locals: {
                          locale,
                          message: `The alias <strong>${alias.name}@${domain.name}</strong> has been suspended from outbound SMTP due to ${err.bounceInfo.category} detections exceeding the threshold.`
                        }
                      })
                    )
                    .catch((_err) =>
                      logger.fatal(_err, { ...meta, ignore_hook: true })
                    );

                  //
                  // Check if >= 25% of domain aliases are now suspended.
                  // If so, suspend the domain too (defense in depth).
                  //
                  const [totalAliases, suspendedAliases] = await Promise.all([
                    Aliases.countDocuments({ domain: domain._id }),
                    Aliases.countDocuments({
                      domain: domain._id,
                      is_smtp_suspended: true
                    })
                  ]);

                  if (
                    totalAliases > 0 &&
                    suspendedAliases / totalAliases >=
                      config.smtpDomainSuspensionAliasThreshold &&
                    !_.isDate(domain.smtp_suspended_sent_at)
                  ) {
                    await Domains.findByIdAndUpdate(domain._id, {
                      $set: {
                        smtp_suspended_sent_at: new Date(),
                        is_smtp_suspended: true
                      }
                    });

                    // Notify admins of domain suspension due to alias threshold
                    const obj = await Domains.getToAndMajorityLocaleByDomain(
                      domain
                    );
                    emailHelper({
                      template: 'smtp-suspended',
                      message: { to: obj.to, bcc: config.alertsEmail },
                      locals: {
                        domain:
                          typeof domain.toObject === 'function'
                            ? domain.toObject()
                            : domain,
                        locale: obj.locale,
                        category: err.bounceInfo.category,
                        detectionCount: abuseState.count,
                        threshold: abuseState.threshold,
                        uniqueRecipients: abuseState.uniqueRecipients,
                        uniqueTruthSources: abuseState.uniqueTruthSources,
                        responseCode: err.responseCode,
                        response: err.response,
                        truthSource: err.truthSource,
                        email:
                          typeof email.toObject === 'function'
                            ? email.toObject()
                            : email
                      }
                    })
                      .then()
                      .catch((_err) => {
                        logger.fatal(_err, { ...meta, ignore_hook: true });
                      });

                    // Notify admins with percentage details
                    Domains.getToAndMajorityLocaleByDomain(domain)
                      .then(({ to, locale }) =>
                        emailHelper({
                          template: 'alert',
                          message: {
                            to,
                            bcc: config.alertsEmail,
                            locale,
                            subject: `Domain suspended: ${domain.name}`
                          },
                          locals: {
                            locale,
                            message: `The domain <strong>${
                              domain.name
                            }</strong> has been suspended from outbound SMTP because ${suspendedAliases} of ${totalAliases} aliases (${Math.round(
                              (suspendedAliases / totalAliases) * 100
                            )}%) are suspended, which exceeds the ${Math.round(
                              config.smtpDomainSuspensionAliasThreshold * 100
                            )}% threshold.`
                          }
                        })
                      )
                      .catch((_err) =>
                        logger.fatal(_err, {
                          ...meta,
                          ignore_hook: true
                        })
                      );
                  }
                }
              } else {
                const warning = new TypeError(
                  adminExists
                    ? `${domain.name} (ID ${domain.id}) exceeded the trusted-source suspension threshold but was not auto-suspended because an internal admin owns the domain`
                    : `${domain.name} (ID ${domain.id}) received a trusted-source ${err.bounceInfo.category} detection but did not reach the auto-suspension threshold`
                );
                warning.err = err;
                warning.smtpSpamSuspension = abuseState;
                logger.warn(warning, {
                  ...meta,
                  recipient: to,
                  truthSource: err.truthSource,
                  category: err.bounceInfo.category
                });
              }

              //
              // NOTE: the verdict is permanent (see `getErrorCode`), so it is not
              //       retried, and what was already accepted stays so
              //
            }

            //
            // the recipient's domain does not exist, or has no MX, A or AAAA
            // record (or none with a public address): an answer, not a lookup
            // that failed (which is retried), so the message is bounced at
            // once and not retried until `maxRetryDuration` (RFC 5321 section
            // 5.1: a non-existent domain is reported as an error, a temporary
            // one is queued)
            //
            // (mx-connect's own error for it, by its message: an error with
            //  no code that the lookup threw, e.g. our cache's, leaves it as
            //  ENOTFOUND too, and is retried)
            //
            if (
              err.category === 'dns' &&
              err.code === 'ENOTFOUND' &&
              err.temporary !== true &&
              typeof err.message === 'string' &&
              err.message.endsWith('No MX server found')
            ) {
              err.responseCode = 550;
              err.bounceCategory = 'recipient';
            }

            return rejectRecipient(err, to);
          }
        },
        { concurrency: config.concurrency }
      );

    // - [ ] TODO: credits get deducted regardless (and do not roll over to next period)
    //       (if out of credits then make an automated job email users courtesy)
    //       (once user pays up their credit balance this date email sent is reset)

    meta.results = results;
    logger.debug('sent email', meta);

    // go through the results and determine which were accepted, rejected, or deferred
    const accepted = new Set();
    const rejectedErrors = [];
    const newDeliveries = [];
    for (const info of results) {
      if (Array.isArray(info.accepted) && info.accepted.length > 0) {
        for (const a of info.accepted) {
          accepted.add(a);

          // extract delivery information from info and session
          const delivery = {
            recipient: a,
            date: new Date(),
            response: info.response,
            responseCode: info.responseCode || 250,
            pgp: info.pgp || false,
            dkim: true // always signed by sendEmail
          };

          // add MX information from session if available
          if (info.session?.mx) {
            delivery.mx = {
              host: info.session.mx.host,
              priority: info.session.mx.priority,
              ip: info.session.mx.ip,
              port: info.session.mx.port
            };
          }

          // add TLS information from session if available
          if (info.session?.tls) {
            delivery.tls = {
              enabled: true,
              version: info.session.tls.version,
              cipher: info.session.tls.cipher
            };
          }

          // add truth source and TLS policy information
          if (info.session) {
            delivery.truthSource = info.session.truthSource;
            delivery.requireTLS = info.session.requireTLS;
            delivery.ignoreTLS = info.session.ignoreTLS;
            delivery.opportunisticTLS = info.session.opportunisticTLS;
          }

          // Track only NEW deliveries from this call (not ones loaded from DB)
          newDeliveries.push(delivery);
        }
      }

      if (Array.isArray(info.rejectedErrors) && info.rejectedErrors.length > 0)
        rejectedErrors.push(...info.rejectedErrors);

      //
      // TODO: some servers like Outlook can be configured to
      //       not accept more than one RCPT TO at once
      //       (e.g. EENVELOPE and err.message contains "Too many recipients")
      //       therefore we should detect this an posssibly retry
      //
    }

    // lookup the email by id to get most recent data and version key (`__v`)
    // NOTE: newDeliveries (populated above in the results loop) contains ONLY
    // deliveries added during THIS processEmail call — not ones loaded from DB.
    email = await Emails.findById(email._id);
    if (!email) throw new Error('Email does not exist');

    // merge ONLY new deliveries onto the freshly-fetched document
    // NOTE: we must use direct assignment (not push) to avoid a Mongoose 6
    // internal atomics tracking bug that surfaces when pushing onto an array
    // of a freshly-fetched document before calling save().
    if (newDeliveries.length > 0) {
      const existing = Array.isArray(email.deliveries) ? email.deliveries : [];
      // Deduplicate by recipient+date to prevent growth on retries
      const existingKeys = new Set(
        existing.map(
          (d) => `${d.recipient}|${d.date?.toISOString?.() || d.date}`
        )
      );
      const unique = newDeliveries.filter(
        (d) =>
          !existingKeys.has(
            `${d.recipient}|${d.date?.toISOString?.() || d.date}`
          )
      );
      if (unique.length > 0) {
        email.set('deliveries', [...existing, ...unique]);
      }
    }

    //
    // update `accepted` array
    //
    if (Array.isArray(email.accepted)) {
      for (const a of email.accepted) {
        accepted.add(a);
      }
    }

    email.accepted = [...accepted];

    //
    // store a list of bounced recipients we're going to block
    //
    // TODO: copy over isTLSRequired stuff from SMTP
    // const hasNewlyBlocked = false;

    //
    // update or add to `rejectedErrors` if necessary
    // (we only store the most recent `rejectedError` per recipient)
    //
    if (!Array.isArray(email.rejectedErrors)) email.rejectedErrors = [];
    if (rejectedErrors.length > 0) {
      for (const err of rejectedErrors) {
        if (!isEmail(err.recipient))
          throw new Error('Recipient not assigned to error');

        // enhance error with transport information from session
        const enhancedError = err instanceof Error ? parseErr(err) : err;

        // add MX information if available
        if (err.mx) {
          enhancedError.mx = {
            host: err.mx.host,
            priority: err.mx.priority,
            ip: err.mx.ip,
            port: err.port
          };
        }

        // add TLS information if available
        if (err.tls) {
          enhancedError.tls = {
            enabled: Boolean(err.tls),
            version: err.tls.version,
            cipher: err.tls.cipher
          };
        }

        // add truth source and TLS policy information
        if (err.truthSource) enhancedError.truthSource = err.truthSource;
        if (typeof err.requireTLS === 'boolean')
          enhancedError.requireTLS = err.requireTLS;
        if (typeof err.ignoreTLS === 'boolean')
          enhancedError.ignoreTLS = err.ignoreTLS;
        if (typeof err.opportunisticTLS === 'boolean')
          enhancedError.opportunisticTLS = err.opportunisticTLS;

        email.rejectedErrors.push(enhancedError);
        /*
        // TODO: re-enable this after checking bounceInfo and more
        if (
          typeof err.responseCode === 'number' &&
          err.responseCode >= 500 &&
          err.responseCode < 600
        ) {
          domain.smtp_emails_blocked.push(err.recipient);
          hasNewlyBlocked = true;
        }
        */
      }
    }

    //
    // now we have in-memory the most recent array of `accepted` and `rejectedErrors`
    // and can properly update the `status` of the email as such (by calling `save()`)
    //
    email = await bsonOverflowFallbackSave(email, meta);

    //
    // send bounces if any
    //
    const filteredErrors = email.rejectedErrors.filter(
      (error) =>
        isSANB(error.recipient) &&
        isEmail(error.recipient) &&
        !error.is_recently_blocked &&
        !email.soft_bounces.includes(error.recipient) &&
        !email.hard_bounces.includes(error.recipient)
      // !isRetryableError(error) &&
      // !isSSLError(error) &&
      // !isTLSError(error) &&
      // !isCodeBug(error)
    );

    //
    // NOTE: here's where we send bounce webhook in the background for each of our sending attempts
    //
    const bounceErrors = email.rejectedErrors.filter(
      (error) =>
        isSANB(error.recipient) &&
        isEmail(error.recipient) &&
        !error.is_recently_blocked
      // this is similar to filteredErrors except we send it for every bounce attempt so we don't need these:
      // !email.soft_bounces.includes(error.recipient) &&
      // !email.hard_bounces.includes(error.recipient) &&
      // !isRetryableError(error) &&
      // !isSSLError(error) &&
      // !isTLSError(error) &&
      // !isCodeBug(error)
    );

    if (
      !email.is_bounce &&
      bounceErrors.length > 0 &&
      typeof domain.bounce_webhook === 'string' &&
      isURL(domain.bounce_webhook, config.isURLOptions)
    ) {
      let webhookKey = domain.webhook_key;
      if (!webhookKey) {
        // SHA256 HMAC should not exceed 512 bytes for key length
        // <https://security.stackexchange.com/a/96176>
        webhookKey = encrypt(randomBytes(16).toString('hex'));
        domain.webhook_key = webhookKey;
        await Domains.findByIdAndUpdate(domain._id, {
          $set: { webhook_key: webhookKey }
        });
      }

      // send bounces in the background here
      pMapSeries(bounceErrors, async (error) => {
        const body = JSON.stringify({
          email_id: email.id,
          list_id: listId,
          list_unsubscribe: listUnsubscribe,
          feedback_id: feedbackId,
          recipient: error.recipient,
          message:
            isCodeBug(error) && !error.isBoom
              ? 'An internal server error has occurred, please try again later.'
              : error.message,
          response: error.response,
          response_code: error.responseCode,
          truth_source: error.truthSource,
          bounce: getBounceInfo(error),
          headers: email.headers,
          bounced_at:
            typeof error.date !== 'undefined' && _.isDate(new Date(error.date))
              ? new Date(error.date).toISOString()
              : new Date().toISOString()
        });
        // dummyproofing
        const url = domain.bounce_webhook
          .replace('HTTP://', 'http://')
          .replace('HTTPS://', 'https://')
          .trim();
        // Block requests to private/internal hosts (SSRF prevention)
        // Uses async DNS resolution to prevent DNS rebinding attacks
        // (bypassed in test mode so tests can use local webhook endpoints)
        const parsedWebhookUrl = new URL(url);
        if (
          env.NODE_ENV !== 'test' &&
          (await isPrivateHostResolved(parsedWebhookUrl.hostname, resolver))
        ) {
          logger.warn('bounce_webhook blocked: private host', {
            url,
            domain: domain.name
          });
          return;
        }

        const response = await retryRequest(url, {
          method: 'POST',
          headers: {
            'User-Agent': USER_AGENT,
            'Content-Type': 'application/json',
            'X-Webhook-Signature': createHmac('sha256', decrypt(webhookKey))
              .update(body)
              .digest('hex')
          },
          body,
          timeout: ms('5s'),
          retries: 1,
          resolver
        });
        // consume body
        if (
          !response?.signal?.aborted &&
          typeof response?.body?.dump === 'function'
        )
          await response.body.dump();
      })
        .then()
        .catch(async (err) => {
          logger.fatal(err);
          try {
            // only send email if it's not sent yet or been more than 1 week since last time
            if (
              !_.isDate(domain.bounce_webhook_sent_at) ||
              new Date(domain.bounce_webhook_sent_at).getTime() <
                dayjs().subtract(1, 'week').toDate().getTime()
            ) {
              // send an email to all admins of the domain
              const obj = await Domains.getToAndMajorityLocaleByDomain(domain);
              const subject = i18n.translate(
                'BOUNCE_WEBHOOK_ERROR_SUBJECT',
                obj.locale,
                domain.name
              );
              const message =
                i18n.translate(
                  'BOUNCE_WEBHOOK_ERROR_MESSAGE',
                  obj.locale,
                  domain.name,
                  domain.bounce_webhook
                ) +
                `<pre><code>${encode(
                  safeStringify(_.omit(parseErr(err), 'stack'), null, 2)
                )}</code></pre>`;
              // Fire-and-forget: bounce webhook alerts must not block delivery.
              emailHelper({
                template: 'alert',
                message: {
                  to: obj.to,
                  bcc: config.alertsEmail,
                  subject
                },
                locals: {
                  message,
                  locale: obj.locale
                }
              })
                .then()
                .catch((_err) => logger.fatal(_err, { ignore_hook: true }));
              // Update sent_at without blocking
              Domains.findByIdAndUpdate(domain._id, {
                $set: {
                  bounce_webhook_sent_at: new Date()
                }
              })
                .then()
                .catch((_err) => logger.fatal(_err, { ignore_hook: true }));
            }
          } catch (err) {
            logger.fatal(err);
          }
        });
    }

    if (!email.is_bounce && filteredErrors.length > 0) {
      const softBounces = [];
      const hardBounces = [];
      // (a message Spam Scanner blocked or rejected is bounced once, for a
      //  recipient the sender wants a bounce for, not once for each of its
      //  recipients; the rest are recorded as bounced)
      let spamScannerBounce = false;
      const bouncing = filteredErrors.filter((error) => {
        // (the bounce of the recipient whose server rejected it says why)
        if (error.is_spam_rejected) {
          hardBounces.push(error.recipient);
          return false;
        }

        if (!error.is_spam_scanner) return true;
        if (
          !spamScannerBounce &&
          shouldSendDSN(email, error.recipient, 'FAILURE')
        ) {
          spamScannerBounce = true;
          return true;
        }

        hardBounces.push(error.recipient);
        return false;
      });
      await pMap(
        bouncing,
        async (error) => {
          try {
            //
            // if it was a soft bounce and within 15 mins of email's date then return early
            // (we don't want to send temporary bounce emails too quickly)
            //
            const code = getErrorCode(error);

            if (
              code < 500 &&
              Date.now() <
                dayjs(email.date).add(15, 'minutes').toDate().getTime()
            )
              return;

            // check for DSN here
            if (
              !shouldSendDSN(
                email,
                error.recipient,
                code < 500 ? 'DELAY' : 'FAILURE'
              )
            )
              return;

            // (bounces to a return address outside the domain are capped,
            // and one not sent for that is handled, so it is not retried)
            const bounceTo = await canSendBounceTo({ client, email, domain });
            if (!bounceTo) {
              if (code < 500) softBounces.push(error.recipient);
              else hardBounces.push(error.recipient);
              return;
            }

            const envelope = {
              from: punycode.toASCII(`mailer-daemon@${domain.name}`),
              to: email.envelope.from
            };

            const stream = await createBounce(
              {
                ...(typeof email.toObject === 'function'
                  ? email.toObject()
                  : email),
                ...getBounceDsn(email, bounceTo, error),
                envelope
              },
              error,
              message
            );
            const raw = await getStream.buffer(stream);
            const bounceEmail = await Emails.queue({
              message: {
                envelope,
                raw
              },
              alias,
              domain,
              user,
              date: new Date(),
              is_bounce: true,
              is_dsn: true
            });

            if (code < 500) softBounces.push(error.recipient);
            else hardBounces.push(error.recipient);

            logger.debug('email created', {
              session: createSession(bounceEmail),
              user: bounceEmail.user,
              email: bounceEmail._id,
              domains: [bounceEmail.domain],
              ignore_hook: false
            });
          } catch (err) {
            logger.fatal(err, meta);
          }
        },
        { concurrency: config.concurrency }
      );

      if (softBounces.length > 0 || hardBounces.length > 0) {
        const $addToSet = {};
        if (softBounces.length > 0)
          $addToSet.soft_bounces = {
            $each: softBounces
          };
        if (hardBounces.length > 0)
          $addToSet.hard_bounces = {
            $each: hardBounces
          };
        try {
          await Emails.findByIdAndUpdate(
            email._id,
            { $addToSet },
            { writeConcern: { w: 1 } }
          );
        } catch (err) {
          if (isBsonOverflow(err)) {
            err.isCodeBug = false;
            logger.error(err, { ...meta, bson_overflow_fallback: true });
            await Emails.findByIdAndUpdate(email._id, {
              $set: { status: 'bounced', is_locked: false },
              $unset: { locked_by: 1, locked_at: 1 }
            });
          } else {
            throw err;
          }
        }
      }
    }
    //
    // if the SMTP response indicated the email bounced
    // then prevent the domain sender from sending to this recipient again
    //
    // if (hasNewlyBlocked) {
    //   // wrapped with a try/catch since we want the email still to save if the domain didn't
    //   try {
    //     domain.skip_payment_check = true;
    //     domain.skip_verification = true;
    //     domain = await domain.save();
    //   } catch (err) {
    //     logger.fatal(err);
    //   }
    // }

    //
    // An attempt that only our own limit on the sessions open to a provider
    // stopped (see `acquireSmtpSession`) did not reach the recipient's server:
    // it is tried again a minute later, as mail that was just deferred is,
    // whatever its age, so that mail for such a provider is sent as fast as
    // that limit allows.
    // (`updated_at`, which retries go by, is set to when an email that is due
    //  at that time was last tried, see `getRetryConditions`)
    //
    if (
      email.status === 'deferred' &&
      rejectedErrors.length > 0 &&
      rejectedErrors.every((err) => err.isSessionLimit && err.sessionGroup)
    ) {
      const due = Date.now() + config.smtpRetryIntervals[0].wait;
      try {
        await Emails.findByIdAndUpdate(
          email._id,
          {
            $set: {
              updated_at: new Date(
                due - getRetryWait(due - new Date(email.date).getTime())
              )
            }
          },
          { timestamps: false, writeConcern: { w: 1 } }
        );
      } catch (err) {
        // (it is then tried again when mail of its age is)
        logger.fatal(err, meta);
      }
    }

    // used to detect pgp encryption
    if (config.env === 'test') return results;

    return;
  } catch (err) {
    // TODO: remove debug instrumentation once queue issue is resolved
    console.error(
      '[DEBUG:process-email] caught error in processEmail',
      JSON.stringify({
        emailId: email?._id,
        errName: err.name,
        errMessage: err.message?.slice(0, 200),
        errCode: err.code,
        isBoom: err.isBoom,
        statusCode: err?.output?.statusCode,
        ip: IP_ADDRESS
      })
    );
    //
    // these two properties are set to ensure consistency of `rejectedErrors`
    // (each err has `err.recipient` and `err.responseCode` per nodemailer)
    //
    err.isCodeBug = isCodeBug(err);
    // MongoGridFSChunkError is a data integrity issue, not a code bug
    if (err.name === 'MongoGridFSChunkError') err.isCodeBug = false;
    err.responseCode = getErrorCode(err);

    // create log
    logger.error(err, meta);

    // lookup the email by id to get most recent data and version key (`__v`)
    email = await Emails.findById(email._id);
    if (!email) throw new Error('Email does not exist');

    // (a recipient that was refused for good keeps that error)
    const recipients = email.envelope.to.filter((to) => !isRejected(email, to));

    // if we threw an error with Boom, then based off the type we need to update email status
    if (
      err.isBoom === true &&
      typeof err?.output?.statusCode === 'number' &&
      [400, 402, 403, 404].includes(err.output.statusCode)
    ) {
      // if badRequest (400) then set status to "deferred" and don't throw
      // if paymentRequired (402) then set status to "deferred" and don't throw
      if ([400, 402].includes(err.output.statusCode)) {
        //
        // unless it was retried for the maximum period: then it bounces
        // (an error thrown before the check for that above, e.g. for a domain
        //  that is past due, deferred the message again on every attempt; no
        //  bounce email is queued for it, which the same error would defer)
        //
        if (
          err.responseCode < 500 &&
          new Date(email.date).getTime() + config.maxRetryDuration < Date.now()
        ) {
          err.responseCode = 550;
          // helper boolean for setting "bounced" status (see email pre-save hook)
          err.maxRetryDuration = true;
        }

        // NOTE: save() will automatically remove from `rejectedErrors` any already `accepted`
        email.rejectedErrors.push(
          ...recipients.map((recipient) => {
            const error = parseErr(err);
            error.recipient = recipient;
            error.date = new Date();
            return error;
          })
        );
        // NOTE: we leave it up to the pre-save hook to determine the "status"
        try {
          email = await bsonOverflowFallbackSave(email, meta);
        } catch (saveErr) {
          console.error(
            '[ERROR:process-email] bsonOverflowFallbackSave threw (boom 400/402), unlocking email',
            JSON.stringify({
              emailId: email?._id,
              saveErrName: saveErr.name,
              saveErrMessage: saveErr.message?.slice(0, 200),
              originalErrName: err.name,
              originalErrMessage: err.message?.slice(0, 200),
              ip: IP_ADDRESS
            })
          );
          try {
            await Emails.findByIdAndUpdate(
              email._id,
              {
                $set: { is_locked: false },
                $unset: { locked_by: 1, locked_at: 1 }
              },
              { writeConcern: { w: 1 } }
            );
          } catch (unlockErr) {
            console.error(
              '[ERROR:process-email] failed to unlock email after save failure (boom 400/402),',
              JSON.stringify({
                emailId: email?._id,
                unlockErrName: unlockErr.name,
                unlockErrMessage: unlockErr.message?.slice(0, 200)
              })
            );
          }

          throw saveErr;
        }

        return;
      }

      // if forbidden (403) then set status to "rejected" and don't throw
      // if notFound (404) then set status to "rejected" and don't throw
      if ([403, 404].includes(err.output.statusCode)) {
        // NOTE: save() will automatically remove from `rejectedErrors` any already `accepted`
        email.rejectedErrors.push(
          ...recipients.map((recipient) => {
            const error = parseErr(err);
            error.recipient = recipient;
            error.date = new Date();
            return error;
          })
        );
        // NOTE: we leave it up to the pre-save hook to determine the "status"
        try {
          email = await bsonOverflowFallbackSave(email, meta);
        } catch (saveErr) {
          console.error(
            '[ERROR:process-email] bsonOverflowFallbackSave threw (boom 403/404), unlocking email',
            JSON.stringify({
              emailId: email?._id,
              saveErrName: saveErr.name,
              saveErrMessage: saveErr.message?.slice(0, 200),
              originalErrName: err.name,
              originalErrMessage: err.message?.slice(0, 200),
              ip: IP_ADDRESS
            })
          );
          try {
            await Emails.findByIdAndUpdate(
              email._id,
              {
                $set: { is_locked: false },
                $unset: { locked_by: 1, locked_at: 1 }
              },
              { writeConcern: { w: 1 } }
            );
          } catch (unlockErr) {
            console.error(
              '[ERROR:process-email] failed to unlock email after save failure (boom 403/404)',
              JSON.stringify({
                emailId: email?._id,
                unlockErrName: unlockErr.name,
                unlockErrMessage: unlockErr.message?.slice(0, 200)
              })
            );
          }

          throw saveErr;
        }

        return;
      }
    }

    //
    // if it wasn't a boom error or known error then set status to deferred
    // and ensure that the response code set for the error is 421 (retry later)
    // (this gives transparency to users with internal errors and gives us time to discover and resolve)
    //
    err.responseCode = 421;
    // NOTE: save() will automatically remove from `rejectedErrors` any already `accepted`
    email.rejectedErrors.push(
      ...recipients.map((recipient) => {
        const error = parseErr(err);
        error.recipient = recipient;
        error.date = new Date();
        return error;
      })
    );

    // NOTE: we leave it up to the pre-save hook to determine the "status"
    try {
      email = await bsonOverflowFallbackSave(email, meta);
    } catch (saveErr) {
      //
      // Safety-net: if the save fails (e.g. VersionError, network timeout,
      // MongoServerError), the email would remain locked in the database
      // forever. Atomically unlock it so it can be retried on the next cycle.
      //
      console.error(
        '[ERROR:process-email] bsonOverflowFallbackSave threw, unlocking email',
        JSON.stringify({
          emailId: email?._id,
          saveErrName: saveErr.name,
          saveErrMessage: saveErr.message?.slice(0, 200),
          originalErrName: err.name,
          originalErrMessage: err.message?.slice(0, 200),
          ip: IP_ADDRESS
        })
      );
      try {
        await Emails.findByIdAndUpdate(
          email._id,
          {
            $set: { is_locked: false },
            $unset: { locked_by: 1, locked_at: 1 }
          },
          { writeConcern: { w: 1 } }
        );
      } catch (unlockErr) {
        console.error(
          '[ERROR:process-email] failed to unlock email after save failure',
          JSON.stringify({
            emailId: email?._id,
            unlockErrName: unlockErr.name,
            unlockErrMessage: unlockErr.message?.slice(0, 200)
          })
        );
      }

      throw saveErr;
    }

    // TODO: remove debug instrumentation once queue issue is resolved
    console.error(
      '[DEBUG:process-email] after fallback save (will throw)',
      JSON.stringify({
        emailId: email?._id,
        status: email?.status,
        is_locked: email?.is_locked,
        locked_by: email?.locked_by,
        ip: IP_ADDRESS
      })
    );

    throw err;
  }
}

module.exports = processEmail;
module.exports.getRetryConditions = getRetryConditions;
