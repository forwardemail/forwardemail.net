/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { Buffer } = require('node:buffer');
const punycode = require('node:punycode');

const isSANB = require('is-string-and-not-blank');
const previewEmail = require('preview-email');
const { readKey } = require('openpgp');

const DenylistError = require('./denylist-error');
const WKD = require('./wkd');
const _ = require('./lodash');
const checkSRS = require('./check-srs');
const createDSNSuccess = require('./create-dsn-success');
const { canSendBounceTo } = require('./reserve-auto-reply');
const createSession = require('./create-session');
const encryptMessage = require('./encrypt-message');
const encryptMessageSMIME = require('./encrypt-message-smime');
const getTransporter = require('./get-transporter');
const isDenylisted = require('./is-denylisted');
const isEmail = require('./is-email');
const isMessageEncrypted = require('./is-message-encrypted');
const isRequireTLSError = require('./is-requiretls-error');
const isDaneError = require('./is-dane-error');
const isRetryableError = require('./is-retryable-error');
const isSSLError = require('./is-ssl-error');
const isTLSError = require('./is-tls-error');
const logger = require('./logger');
const shouldSendDSN = require('./should-send-dsn');
const shouldThrow = require('./should-throw');
const signMessage = require('./sign-message');
const { stuffBareCrDots } = require('./sign-message');
const {
  acquireSmtpSession,
  backOffSmtpSessions,
  isSessionLimitError
} = require('./smtp-session-limiter');

const Emails = require('#models/emails');
const env = require('#config/env');
const config = require('#config');

//
// RFC 5321 Section 2.3.5: The domain part of a mailbox MUST be
// representable as an A-label (ACE/Punycode) for interoperability
// with servers that do not support SMTPUTF8 (RFC 6531).
// This function converts the domain part of an email address to
// ACE form while preserving the local part unchanged.
//
function punycodeEnvelopeAddress(address) {
  if (!address || typeof address !== 'string') return address;
  const atIndex = address.lastIndexOf('@');
  if (atIndex === -1) return address;
  const localPart = address.slice(0, atIndex);
  const domainPart = address.slice(atIndex + 1);
  try {
    return `${localPart}@${punycode.toASCII(domainPart)}`;
  } catch {
    return address;
  }
}

const UTF8_DECODER = new TextDecoder('utf8', { fatal: true });

//
// RFC 6531 Section 3.2: a message with UTF-8 in its header section (e.g. a
// From address written as "info@bücher.example", or a subject that is not an
// encoded word) is an internationalized message, and is announced as one
// with the SMTPUTF8 parameter of MAIL FROM to a server that offers it.
// (the envelope stays ASCII either way, see `punycodeEnvelopeAddress`)
//
function hasUtf8Headers(raw) {
  if (!Buffer.isBuffer(raw)) return false;
  let hasNonAscii = false;
  let end = raw.length;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] > 0x7f) hasNonAscii = true;
    // (the header section ends at the first empty line)
    else if (
      raw[i] === 0x0a &&
      (raw[i + 1] === 0x0a || (raw[i + 1] === 0x0d && raw[i + 2] === 0x0a))
    ) {
      end = i;
      break;
    }
  }

  if (!hasNonAscii) return false;

  // (bytes of another charset, e.g. Latin-1, are not UTF-8 headers, and a
  // server may refuse them in a message that says it is internationalized)
  try {
    UTF8_DECODER.decode(raw.subarray(0, end));
    return true;
  } catch {
    return false;
  }
}

async function getPGPResults({
  session,
  envelope,
  raw,
  publicKey,
  smimeCertificate,
  hasWkdDisabled,
  resolver,
  client,
  email,
  domain
}) {
  // check if the message was encrypted already
  let isEncrypted = false;
  try {
    isEncrypted = isMessageEncrypted(raw);
  } catch (err) {
    err.isCodeBug = true;
    logger.fatal(err, { session, resolver });
  }

  //
  // NOTE: This is basically a fallback in case the message was not encrypted already to the recipient(s))
  //       (e.g. when it arrives at the destination mail server, it is already encrypted)
  //
  let finalRaw;
  let pgp = false;
  let smime = false;

  if (
    !isEncrypted &&
    (email || (!email && session?.dmarc?.policy !== 'reject'))
  ) {
    // Try S/MIME encryption first if certificate is available
    if (smimeCertificate) {
      try {
        const encryptedUnsignedMessage = await encryptMessageSMIME(
          smimeCertificate,
          raw
        );

        finalRaw = await signMessage(
          stuffBareCrDots(encryptedUnsignedMessage),
          domain
        );
        smime = true;
      } catch (err) {
        logger.fatal(
          err,
          email
            ? {
                user: email.user,
                email: email._id,
                domains: [email.domain],
                session: createSession(email)
              }
            : { session }
        );
      }
    }

    // Fall back to PGP if S/MIME not used
    if (!smime) {
      try {
        if (!publicKey && !hasWkdDisabled) {
          const wkd = new WKD(resolver, client);

          // TODO: pending PR in wkd-client package
          // <https://github.com/openpgpjs/wkd-client/issues/3>
          // <https://github.com/openpgpjs/wkd-client/pull/4>
          const binaryKey = await wkd.lookup({
            email: envelope.to
          });

          // (not at the info level: a key is up to 1 MB from the
          // recipient's server, and the logger would clone every byte of it)
          logger.debug('binaryKey', { binaryKey });

          publicKey = await readKey({
            binaryKey
          });

          //
          // validate that the key has encryption-capable subkeys
          // (some domains like kernel.org publish sign-only keys via WKD
          //  for git commit/tag verification, not for email encryption)
          //
          try {
            await publicKey.getEncryptionKey();
          } catch {
            logger.debug(
              'WKD key is sign-only (no encryption-capable subkey)',
              { email: envelope.to }
            );
            publicKey = undefined;
          }
        }

        if (publicKey) {
          try {
            const encryptedUnsignedMessage = await encryptMessage(
              publicKey,
              raw,
              false
            );

            finalRaw = await signMessage(
              stuffBareCrDots(encryptedUnsignedMessage),
              domain
            );
            pgp = true;
          } catch (err) {
            logger.fatal(
              err,
              email
                ? {
                    user: email.user,
                    email: email._id,
                    domains: [email.domain],
                    session: createSession(email)
                  }
                : { session }
            );
          }
        }
      } catch (err) {
        logger.debug(
          err,
          email
            ? {
                user: email.user,
                email: email._id,
                domains: [email.domain],
                session: createSession(email)
              }
            : undefined
        );
      }
    }
  }

  // if no encryption then we need to still sign with DKIM
  // (as it is sent, see `stuffBareCrDots`)
  if (!pgp && !smime)
    finalRaw = await signMessage(stuffBareCrDots(raw), domain);

  return { finalRaw, pgp, smime };
}

// eslint-disable-next-line max-params
async function sendSuccessDSN(
  email,
  domain,
  info,
  raw,
  envelope,
  session,
  client
) {
  // (bounces to a return address outside the domain are capped, and only
  // include the original message's headers)
  const bounceTo = await canSendBounceTo({ client, email, domain });
  if (!bounceTo) return;

  // TODO: improve the accuracy of this date
  const deliveryTime = new Date();

  const dsnStream = await createDSNSuccess(
    {
      ...(typeof email.toObject === 'function' ? email.toObject() : email),
      ...(bounceTo === 'external'
        ? { dsn: { ...email.dsn, return: 'headers', minimal: true } }
        : {}),
      envelope: {
        from: punycode.toASCII(`mailer-daemon@${domain.name}`),
        to: email.envelope.from
      },
      raw
    },
    envelope.to,
    deliveryTime,
    { info, session }
  );

  //
  // Queue the DSN success notification
  //
  // RFC 3464 compliance: The DSN MUST be addressed (in both the message
  // header and the transport envelope) to the return address from the
  // transport envelope which accompanied the original message.
  // <https://tools.ietf.org/html/rfc3464>
  //
  // Use email.envelope.from (the original sender's return address) for the
  // transport envelope recipient to ensure it matches the To header in the
  // DSN message (which is also set to email.envelope.from in createDSNSuccess).
  //
  await Emails.queue({
    message: {
      envelope: {
        from: punycode.toASCII(`mailer-daemon@${domain.name}`),
        to: [checkSRS(email.envelope.from)]
      },
      raw: dsnStream
    },
    alias: email.alias,
    domain: email.domain,
    user: email.user,
    is_bounce: true,
    is_dsn: true,
    date: deliveryTime
  });

  logger.debug('DSN success notification queued', {
    email,
    info,
    envelope,
    session
  });
}

async function sendEmail(
  {
    session,
    cache,
    target,
    port = 25,
    envelope,
    raw,
    resolver,
    client,
    publicKey,
    smimeCertificate,
    hasWkdDisabled,
    // the alias a forwarded message was sent for (MX), so its delivery log
    // can be shown only to those who may see that alias
    forwardedFor
  },
  email,
  domain
) {
  if (
    !_.isObject(envelope) ||
    typeof envelope.to !== 'string' ||
    !isEmail(envelope.to)
  )
    throw new TypeError('Envelope to missing or not a single email');

  //
  // RFC 6531/6532 downgrade: always encode envelope addresses to ACE/Punycode
  // so that servers not advertising SMTPUTF8 can accept the message.
  // This is safe for all servers since A-labels are valid per RFC 5321.
  //
  envelope = {
    ...envelope,
    to: punycodeEnvelopeAddress(envelope.to),
    ...(envelope.from ? { from: punycodeEnvelopeAddress(envelope.from) } : {}),
    //
    // a server without SMTPUTF8 gets the message as it always did (most
    // accept UTF-8 headers regardless, and refusing to send it would bounce
    // mail that is delivered today)
    //
    ...(hasUtf8Headers(raw) ? { smtpUtf8: true } : {})
  };

  // check against denylist
  try {
    await isDenylisted(envelope.to, client, resolver);
  } catch (err) {
    // store a counter
    if (err instanceof DenylistError && client)
      client
        //
        // TODO: improve this date's accuracy later via `email` perhaps
        // (but we didn't for now since most likely switching off redis for these counters in future)
        //
        .incr(
          `denylist_prevented:${
            session.arrivalDateFormatted ||
            new Date().toISOString().split('T')[0]
          }`
        )
        .then()
        .catch((err) => logger.fatal(err));
    throw err;
  }

  // TODO: check against silent ban via `checkSilentBan` option (?)

  //
  // if we're in development mode then use preview-email to render queue processing
  //
  if (config.env === 'development') {
    if (env.SEND_EMAIL)
      logger.fatal(new Error('Email is strictly disabled in development mode'));
    await previewEmail(raw, {
      ...config.previewEmailOptions,
      returnHTML: false
    });
    // return early with consistent `info` object (mirrored from FE)
    return {
      accepted: envelope.to,
      rejected: [],
      rejectedErrors: []
    };
  }

  //
  // wait for a free session if the receiving provider limits how many one IP
  // may have open (e.g. Comcast replies "421 Too many sessions opened")
  //
  let release;
  try {
    release = await acquireSmtpSession({ client, resolver, target });
  } catch (err) {
    err.port = port;
    err.envelope = envelope;
    throw err;
  }

  try {
    const options = {
      session,
      cache,
      target,
      port,
      envelope,
      raw,
      resolver,
      client,
      publicKey,
      smimeCertificate,
      hasWkdDisabled,
      forwardedFor
    };
    try {
      return await deliver(options, email, domain);
    } catch (err) {
      //
      // a server that offers SMTPUTF8 and still refuses the sender of a
      // message announced with it is sent the message once more as it was
      // before we announced it (whatever that answers is the result)
      //
      if (
        !envelope.smtpUtf8 ||
        err.command !== 'MAIL FROM' ||
        err.isSessionLimit
      )
        throw err;
      logger.warn(err, { session, resolver });
      return await deliver(
        { ...options, envelope: _.omit(envelope, ['smtpUtf8']) },
        email,
        domain
      );
    }
  } finally {
    release();
  }
}

async function deliver(
  {
    session,
    cache,
    target,
    port,
    envelope,
    raw,
    resolver,
    client,
    publicKey,
    smimeCertificate,
    hasWkdDisabled,
    forwardedFor
  },
  email,
  domain
) {
  const [pgpResults, transporterResults] = await Promise.all([
    getPGPResults({
      session,
      envelope,
      raw,
      publicKey,
      smimeCertificate,
      hasWkdDisabled,
      resolver,
      client,
      email,
      domain
    }),
    getTransporter({
      target,
      port,
      resolver,
      logger,
      cache,
      client,
      envelope: {
        requireTLS: Boolean(email?.requireTLS || session.envelope.requireTLS)
      }
    })
  ]);

  const {
    truthSource,
    mx,
    requireTLS,
    ignoreTLS,
    opportunisticTLS,
    tls,
    transporter
  } = transporterResults;

  //
  // NOTE: Proton Mail rewrites messages, so we shouldn't use PGP for them
  //       and should email the users separately regarding this
  //
  // https://github.com/ProtonMail/proton-bridge/issues/26
  // https://github.com/ProtonMail/proton-bridge/issues/216
  // https://proton.me/support/email-has-failed-its-domains-authentication-requirements-warning
  // https://news.ycombinator.com/item?id=36639530
  // https://proton.me/support/what-is-difference-between-proton-domains
  // - proton.me
  // - protonmail.ch
  // - protonmail.com
  // - pm.me
  // - + supports custom domains since we use truthSource (resolved MX server)
  //
  if (pgpResults.pgp && truthSource === 'protonmail.ch') {
    pgpResults.finalRaw = await signMessage(stuffBareCrDots(raw), domain);
    pgpResults.pgp = false;
    // TODO: email users one-time per month regarding this issue
  }

  const ignoreMXHosts = [];
  let mxLastError;

  session.truthSource = truthSource;
  session.mx = _.omit(mx, ['socket']);
  session.requireTLS = requireTLS;
  session.ignoreTLS = ignoreTLS;
  session.opportunisticTLS = opportunisticTLS;
  session.tls = tls;

  try {
    const info = await transporter.sendMail({
      // if auto response then MAIL FROM should be <> (empty)
      envelope:
        email && email.is_bounce
          ? {
              ...envelope,
              from: '',
              // <https://github.com/nodemailer/nodemailer/blob/8033604aed6d107dd9d44f6ede4508de3393e504/lib/smtp-connection/index.js#L1107C1-L1119>
              dsn: {
                notify: 'never'
              },
              requireTLS: email.requireTLS
            }
          : {
              ...envelope,
              // <https://github.com/nodemailer/nodemailer/blob/8033604aed6d107dd9d44f6ede4508de3393e504/lib/smtp-connection/index.js#L1107C1-L1119>
              dsn: {
                notify: 'never'
              },
              requireTLS: email?.requireTLS
            },
      raw: pgpResults.finalRaw,
      //
      //       > It is RECOMMENDED that the NOTIFY=NEVER
      //         parameter of the RCPT command be specified if the SMTP server
      //         supports the DSN option
      //
      //       <https://www.nodemailer.com/smtp/dsn/>
      //       <https://github.com/nodemailer/nodemailer/issues/1708>
      //
      dsn: {
        notify: 'never'
      },
      // RFC 8689: Only send REQUIRETLS parameter when sender explicitly requested it
      ...(session.envelope.requireTLS
        ? { requireTLSExtensionEnabled: true }
        : {})
    });
    info.pgp = pgpResults.pgp;
    info.smime = pgpResults.smime;
    info.session = session;
    if (forwardedFor) info.forwardedFor = forwardedFor;
    logger.info('delivered', {
      info,
      ignore_hook: false,
      resolver,
      ...(email
        ? {
            user: email.user,
            email: email._id,
            domains: [email.domain],
            session: createSession(email)
          }
        : {
            session
          })
    });
    if (
      email &&
      !email.is_bounce &&
      shouldSendDSN(email, envelope.to, 'SUCCESS')
    )
      sendSuccessDSN(
        email,
        domain,
        info,
        pgpResults.finalRaw,
        envelope,
        session,
        client
      )
        .then()
        .catch((err) => logger.fatal(err, { session, resolver }));
    return info;
  } catch (err) {
    // delete `err.cert` for security
    err.isTLSError = isTLSError(err);
    delete err.cert;

    // NOTE: this is important to keep here
    mxLastError = err;

    err.target = target;
    err.port = port;
    err.envelope = envelope;
    err.truthSource = session.truthSource; // necessary for bounce parsing

    // TODO: clean this up (shouldn't be mirrored to `err` probably?)
    err.mx = session.mx;
    err.requireTLS = session.requireTLS;
    err.ignoreTLS = session.ignoreTLS;
    err.opportunisticTLS = session.opportunisticTLS;
    err.tls = session.tls;

    //
    // DANE verification failures should be treated as temporary (421) so that
    // the message is retried later. This handles transient issues such as
    // certificate rotation races or stale TLSA cache entries. The check MUST
    // run before shouldThrow, which would otherwise throw with a 550 because
    // getErrorCode returns 550 for DANE errors and isRetryableError returns
    // false (per RFC 7672 Section 2.2).
    //
    if (isDaneError(err)) {
      err.responseCode = 421;
      throw err;
    }

    //
    // The provider limits sessions from this IP (or throttled it), so defer
    // instead of opening another session to its next MX host right away
    // (which counts against the same limit), and allow fewer sessions to it
    // for a while.
    //
    if (isSessionLimitError(err)) {
      err.isSessionLimit = true;
      err.isCodeBug = false;
      err.responseCode = 421;
      await backOffSmtpSessions({ client, resolver, target, err });
      logger.warn(err, { session, resolver });
      throw err;
    }

    await shouldThrow(err, session, resolver);

    //
    // NOTE: this is handled because `MAIL_RETRY_ERROR_CODES` has `ECONNRESET`
    //       https://github.com/zone-eu/zone-mta/blob/5daa48eea4aa05e724eb2ab80fd3a957e6cc8c6c/lib/sender.js#L1140
    //
    if (isRetryableError(err) && isSANB(session?.mx?.host)) {
      ignoreMXHosts.push(session.mx.host);
    } else if (
      session.envelope.requireTLS &&
      isRequireTLSError(err) &&
      isSANB(session?.mx?.host)
    ) {
      //
      // RFC 8689 Section 4.2.1: REQUIRETLS not supported - try next MX host
      //
      logger.warn('REQUIRETLS not supported by server, trying next MX', {
        host: session.mx.host,
        error: err.message
      });
      ignoreMXHosts.push(session.mx.host);
    } else if (
      session.envelope.requireTLS &&
      isTLSError(err) &&
      isSANB(session?.mx?.host)
    ) {
      //
      // RFC 8689: TLS establishment failed with REQUIRETLS - try next MX host
      //
      logger.warn('TLS failed with REQUIRETLS, trying next MX', {
        host: session.mx.host,
        error: err.message
      });
      ignoreMXHosts.push(session.mx.host);
    } else if (
      !isRetryableError(err) &&
      session.requireTLS &&
      isTLSError(err)
    ) {
      //
      // NOTE: if MTA-STS was enforced and it was TLS error then throw if not a retry code
      // (safeguard is here for keeping retry codes in conditional in case this moves around)
      //
      err.message = `421 TLS is required due to MTA-STS policy${
        isSANB(err.reason) ? ` (${err.reason})` : ''
      }`;
      err.responseCode = 421;
      throw err;
    }

    // this error will indicate it is a TLS issue, so we should retry as plain
    // if it doesn't have all these properties per this link then its not TLS
    //
    // ✖  error     Error [ERR_TLS_CERT_ALTNAME_INVALID]: Hostname/IP does not match certificate's altnames: Host: mx.example.com. is not in the cert's altnames: DNS:test1.example.com, DNS:test2.example.com
    //     at Object.checkServerIdentity (tls.js:288:12)
    //     at TLSSocket.onConnectSecure (_tls_wrap.js:1483:27)
    //     at TLSSocket.emit (events.js:311:20)
    //     at TLSSocket._finishInit (_tls_wrap.js:916:8)
    //     at TLSWrap.ssl.onhandshakedone (_tls_wrap.js:686:12)
    //   reason: "Host: mx.example.com. is not in the cert's altnames: DNS:test1.example.com, DNS:test2.example.com",
    //   host: 'mx.example.com',
    //   cert: ...,
    //   ...
    //
    // <https://github.com/nodejs/node/blob/1f9761f4cc027315376cd669ceed2eeaca865d76/lib/tls.js#L287>
    //
    //
    //
    // RFC 7672 Section 2.2: DANE errors MUST NOT enter the retry path.
    // isDaneError(err) above already throws with 421, but as a
    // belt-and-suspenders defence we also exclude DANE errors here.
    // Without this guard, a DANE error whose `category` property was
    // somehow lost (e.g. through error wrapping) could fall through
    // to the retry path and be retried without DANE enforcement.
    //
    if (
      !isDaneError(err) &&
      (isSSLError(err) || isTLSError(err) || isRetryableError(err))
    ) {
      const {
        truthSource,
        mx,
        requireTLS,
        ignoreTLS,
        opportunisticTLS,
        tls,
        transporter
      } = await getTransporter(
        {
          ignoreMXHosts,
          mxLastError,
          target,
          port,
          resolver,
          logger,
          cache,
          client,
          // (a message that requires TLS requires it of the next MX host
          //  too: it is not sent there in plaintext after a TLS error)
          envelope: {
            requireTLS: Boolean(
              email?.requireTLS || session.envelope.requireTLS
            )
          }
        },
        err
      );

      session.truthSource = truthSource;
      session.mx = _.omit(mx, ['socket']);
      session.requireTLS = requireTLS;
      session.ignoreTLS = ignoreTLS;
      session.opportunisticTLS = opportunisticTLS;
      session.tls = tls;

      try {
        const info = await transporter.sendMail({
          // if auto response then MAIL FROM should be <> (empty)
          envelope:
            email && email.is_bounce
              ? {
                  ...envelope,
                  from: '',
                  // <https://github.com/nodemailer/nodemailer/blob/8033604aed6d107dd9d44f6ede4508de3393e504/lib/smtp-connection/index.js#L1107C1-L1119>
                  dsn: {
                    notify: 'never'
                  }
                }
              : {
                  ...envelope,
                  // <https://github.com/nodemailer/nodemailer/blob/8033604aed6d107dd9d44f6ede4508de3393e504/lib/smtp-connection/index.js#L1107C1-L1119>
                  dsn: {
                    notify: 'never'
                  }
                },
          raw: pgpResults.finalRaw,
          //
          //       > It is RECOMMENDED that the NOTIFY=NEVER
          //         parameter of the RCPT command be specified if the SMTP server
          //         supports the DSN option
          //
          //       <https://www.nodemailer.com/smtp/dsn/>
          //       <https://github.com/nodemailer/nodemailer/issues/1708>
          //
          dsn: {
            notify: 'never'
          },
          // (the next MX host has to support it as well)
          ...(session.envelope.requireTLS
            ? { requireTLSExtensionEnabled: true }
            : {})
        });
        info.pgp = pgpResults.pgp;
        info.smime = pgpResults.smime;
        info.session = session;
        if (forwardedFor) info.forwardedFor = forwardedFor;
        logger.info('delivered', {
          info,
          ignore_hook: false,
          resolver,
          ...(email
            ? {
                user: email.user,
                email: email._id,
                domains: [email.domain],
                session: createSession(email)
              }
            : {
                session
              })
        });

        if (
          email &&
          !email.is_bounce &&
          shouldSendDSN(email, envelope.to, 'SUCCESS')
        )
          sendSuccessDSN(
            email,
            domain,
            info,
            pgpResults.finalRaw,
            envelope,
            session,
            client
          )
            .then()
            .catch((err) => logger.fatal(err, { session, resolver }));

        return info;
      } catch (err) {
        // delete `err.cert` for security
        err.isTLSError = isTLSError(err);
        delete err.cert;

        err.target = target;
        err.port = port;
        err.envelope = envelope;

        // TODO: clean this up (shouldn't be mirrored to `err` probably?)
        err.truthSource = session.truthSource;
        err.mx = session.mx;
        err.requireTLS = session.requireTLS;
        err.ignoreTLS = session.ignoreTLS;
        err.opportunisticTLS = session.opportunisticTLS;
        err.tls = session.tls;

        err.mxLastError = mxLastError;
        err.ignoreMXHosts = ignoreMXHosts;

        //
        // RFC 7672 Section 2.2: DANE verification failures in the retry
        // path are also permanent. Set 421 and throw immediately so the
        // error is not misclassified as a retryable TLS/SSL error below.
        //
        if (isDaneError(err)) {
          err.responseCode = 421;
          throw err;
        }

        if (isSessionLimitError(err)) {
          err.isSessionLimit = true;
          err.isCodeBug = false;
          err.responseCode = 421;
          await backOffSmtpSessions({ client, resolver, target, err });
          logger.warn(err, { session, resolver });
          throw err;
        }

        await shouldThrow(err, session, resolver);

        //
        // retry if code, tls, or ssl error
        //
        if (
          !isDaneError(err) &&
          (isTLSError(err) || isSSLError(err) || isRetryableError(err))
        )
          err.responseCode = 421;

        throw err;
      }
    }

    throw err;
  }
}

module.exports = sendEmail;
module.exports.punycodeEnvelopeAddress = punycodeEnvelopeAddress;
