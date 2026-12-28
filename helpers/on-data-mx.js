/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const crypto = require('node:crypto');
const os = require('node:os');
const punycode = require('node:punycode');
const { isIP } = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const { Buffer } = require('node:buffer');

// TODO: SMTP needs resolver option
//       https://github.com/nodemailer/smtp-server/issues/177

// TODO: integrate ASN check and reputation check into spam scanner

// TODO: mullvad dns blocklist (Extended)
// <https://github.com/mullvad/dns-blocklists/blob/main/inventory/group_vars/all.yml>

const MimeNode = require('nodemailer/lib/mime-node');
const RE2 = require('re2');
const URLParse = require('url-parse');
const arrayJoinConjunction = require('array-join-conjunction');
const bytes = require('@forwardemail/bytes');
const escapeStringRegexp = require('escape-string-regexp');
const ip = require('ip');
const isFQDN = require('is-fqdn');
const isSANB = require('is-string-and-not-blank');
const ms = require('ms');
const pMap = require('p-map');
const pMapSeries = require('p-map-series');
const parseErr = require('parse-err');
const qs = require('qs');
const revHash = require('rev-hash');
const safeStringify = require('fast-safe-stringify');
const status = require('statuses');
const { Headers } = require('mailsplit');
const { Iconv } = require('iconv');
const { SRS } = require('sender-rewriting-scheme');
const { boolean } = require('boolean');
const { sealMessage } = require('mailauth');
const { simpleParser } = require('mailparser');
const _ = require('#helpers/lodash');

const getReceivedHeader = require('#helpers/get-received-header');

const Domains = require('#models/domains');
const DenylistError = require('#helpers/denylist-error');
const { isPrivateHostResolved } = require('#helpers/is-private-host');
const ServerShutdownError = require('#helpers/server-shutdown-error');
const SMTPError = require('#helpers/smtp-error');
const checkSRS = require('#helpers/check-srs');
const combineErrors = require('#helpers/combine-errors');
const config = require('#config');
const createSession = require('#helpers/create-session');
const emailHelper = require('#helpers/email');
const env = require('#config/env');
const getAttributes = require('#helpers/get-attributes');
const getBounceInfo = require('#helpers/get-bounce-info');
const getErrorCode = require('#helpers/get-error-code');
const getFingerprintKey = require('#helpers/get-fingerprint-key');
const getGreylistKey = require('#helpers/get-greylist-key');
const getHeaders = require('#helpers/get-headers');
const getRecipients = require('#helpers/get-recipients');
const handleArfReport = require('#helpers/arf-report');
const arfRecipientBlock = require('#helpers/arf-recipient-block');
const arfSenderBlock = require('#helpers/arf-sender-block');
const {
  grantSrsReverseOnce,
  hasSrsReverse,
  spendSrsReverse
} = require('#helpers/srs-reverse');
const readLimitedBody = require('#helpers/read-limited-body');
const refuseGoogleReplay = require('#helpers/refuse-google-replay');
const hasFingerprintExpired = require('#helpers/has-fingerprint-expired');
const i18n = require('#helpers/i18n');
const isAllowlisted = require('#helpers/is-allowlisted');
const isArbitrary = require('#helpers/is-arbitrary');
const isAuthenticatedMessage = require('#helpers/is-authenticated-message');
const isAutoReplyOrMailingList = require('#helpers/is-auto-reply-or-mailing-list');
const isBackscatterer = require('#helpers/is-backscatterer');
const isCodeBug = require('#helpers/is-code-bug');
const isDenylisted = require('#helpers/is-denylisted');
const isMongoError = require('#helpers/is-mongo-error');
const isRedisError = require('#helpers/is-redis-error');
const isRetryableError = require('#helpers/is-retryable-error');
const isEmail = require('#helpers/is-email');
const isGoogleMX = require('#helpers/is-google-mx');
const isGreylisted = require('#helpers/is-greylisted');
const isHighConfidenceGenericRdnsSpam = require('#helpers/is-high-confidence-generic-rdns-spam');
const isHighConfidenceUnconfirmedRdnsSpam = require('#helpers/is-high-confidence-unconfirmed-rdns-spam');
const isHighConfidenceRootScriptSpam = require('#helpers/is-high-confidence-root-script-spam');
const isHighConfidencePhpHostingSpam = require('#helpers/is-high-confidence-php-hosting-spam');
const {
  checkMicrosoftOutboundSpamExemptLimit
} = require('#helpers/is-microsoft-outbound-spam-exempt');
const isSilentBanned = require('#helpers/is-silent-banned');
const logger = require('#helpers/logger');
const reserveAutoReply = require('#helpers/reserve-auto-reply');

const {
  isAddressedToDomain,
  isAuthenticatedSender,
  isSpfAlignedSender,
  reserveAutoReplyFor
} = reserveAutoReply;
const parseError = require('#helpers/parse-error');
const parseHostFromDomainOrAddress = require('#helpers/parse-host-from-domain-or-address');
const parseRootDomain = require('#helpers/parse-root-domain');
const parseTLSRequiredHeader = require('#helpers/parse-tls-required-header');
const parseUsername = require('#helpers/parse-username');
const retryRequest = require('#helpers/retry-request');
const sendEmail = require('#helpers/send-email');
const sendForwardingIssueEmails = require('#helpers/send-forwarding-issue-emails');
const signMessage = require('#helpers/sign-message');
const { stuffBareCrDots } = require('#helpers/sign-message');
const spamScanner = require('#helpers/spam-scanner');
const withDeadline = require('#helpers/with-deadline');
const tunnel = require('#helpers/tunnel');
const updateHeaders = require('#helpers/update-headers');
const { Emails, Users, SelfTests } = require('#models');
const { encrypt, decrypt } = require('#helpers/encrypt-decrypt');
const { encoder } = require('#helpers/encoder-decoder');
const {
  processDmarcReport,
  hasDmarcReportRecipient
} = require('#helpers/process-dmarc-report');

const USER_AGENT = `${config.pkg.name}/${config.pkg.version}`;
const HOSTNAME = os.hostname();
const IP_ADDRESS = ip.address();

// address headers whose IDN domains are converted to ACE for delivery
const IDN_DOWNGRADE_HEADERS = new Set([
  'from',
  'to',
  'cc',
  'reply-to',
  'sender'
]);

const srs = new SRS(config.srs);

//
// other forwarders sign SRS1 addresses with their own hash format
// (e.g. IONOS uses "SRS1=vL/M=..." instead of 4 hex characters), which
// `sender-rewriting-scheme` rejects with "Invalid SRS1 address" even though
// `srs.forward` replaces that hash with our own (so we normalize it first)
//
const REGEX_SRS1_HASH = new RE2(/^SRS1[+=-][^=]*=/);

//
// NOTE: Outlook appears to have a major bug in their system
//       and they go against the protocol by rejecting for p=quarantine as well
//       (this thread has extensive comments about this)
//       <https://techcommunity.microsoft.com/blog/exchange/announcing-new-dmarc-policy-handling-defaults-for-enhanced-email-security/3878883/replies/3942410>>
//
// TODO: if `err.truthSource` is `outlook.com` then link to this article
//
/*
async function sendSysAdminEmail(template, err, session, headers) {
  // safeguard in case we add more of these kinds of alerts
  if (template !== 'dmarc-issue') throw new TypeError('Invalid template');

  // TODO: if it was due to domain vs subdomain mismatch (specific note for admins)
  // TODO: ensure `err` is passed in all invocations

  //
  // NOTE: to prevent spammers from abusing this automation
  //       we only permit allowlisted senders
  //       or senders that have same root domain connecting as in From header
  //       to receive this developer-friendly system admin alerts
  //
  if (
    !session.isAllowlisted &&
    (!session.resolvedRootClientHostname ||
      session.resolvedRootClientHostname !==
        session.originalFromAddressRootDomain)
  ) {
    return;
  }

  const key = `${_.snakeCase(template)}_check:${
    session.originalFromAddressRootDomain
  }`;
  const cache = await this.client.get(key);
  if (boolean(cache)) return;
  await this.client.set(key, true, 'PX', ms('30d'));
  await emailHelper({
    template,
    message: {
      to: session.originalFromAddress,
      cc: ['info', 'help', 'support', 'admin', 'security'].map(
        (str) => `${str}@${session.originalFromAddressRootDomain}`
      )
      // bcc: config.alertsEmail
    },
    locals: {
      domain: session.originalFromAddressDomain,
      truthSource: err.truthSource,
      mailFrom: session?.envelope?.mailFrom?.address
        ? checkSRS(session?.envelope?.mailFrom?.address)
        : '',
      rcptTo: session.envelope.rcptTo.map((to) => to.address).join(', '),
      messageId: getHeaders(headers, 'message-id'),
      fromAddress: session.originalFromAddress,
      subject: getHeaders(headers, 'subject'),
      date: getHeaders(headers, 'date'),
      response: err.response || err.message,
      dmarc: session.dmarc
    }
  });
}
*/

//
// TODO: digest email with parsed FQDN's or IP's parsed from rejected emails
//
//
// Whether our SMTP servers sent a message (or it is our own): it came from
// one of our hosts, by its forward-confirmed name, with the
// X-Forward-Email-ID they set, which is removed from any other mail (see
// `updateMXHeaders`).  Not mail of someone else's that our MX servers
// forwarded to another address of ours, which comes from our hosts too.
//
function isFromOurSmtp(session, headers) {
  return (
    session.resolvedRootClientHostname === env.WEB_HOST &&
    (headers.get('x-forward-email-id').length === 1 ||
      session.originalFromAddressRootDomain === env.WEB_HOST)
  );
}

async function addToDenylist(attr, headers, bounce, session) {
  // Check if the value is allowlisted before adding to denylist
  // This prevents allowlisted IPs/domains from being incorrectly denylisted
  if (await isAllowlisted(attr, this.client, this.resolver)) {
    logger.debug('skipping denylist for allowlisted value', { attr });
    return;
  }

  //
  // if the attr is the session's IP and the session already resolved
  // a client hostname, check if that hostname (or its root) is allowlisted.
  // this prevents denylisting IPs from allowlisted infrastructure (e.g.
  // googleusercontent.com, linodeusercontent.com) when the PTR lookup in
  // isAllowlisted() above fails transiently due to DNS timeouts.
  //
  if (
    attr === session.remoteAddress &&
    session.resolvedClientHostname &&
    isFQDN(session.resolvedClientHostname)
  ) {
    const hostnameResult = await isAllowlisted(
      session.resolvedClientHostname,
      this.client,
      this.resolver
    );
    if (hostnameResult) {
      logger.debug('skipping denylist for IP with allowlisted hostname', {
        attr,
        hostname: session.resolvedClientHostname,
        reason: hostnameResult
      });
      return;
    }
  }

  await this.client.set(`denylist:${attr}`, true, 'PX', ms('30d'));
  //
  // we don't need to do a caching check here for sending the email
  // because adding to the denylist sort of acts like a cache by itself
  //
  // (e.g. sometimes a service like example.com might have dmarc with p=none)
  // (and bad actors could be impersonating them, which causes them to get marked as spam)
  // (so we notify the admins, if any, on our side if they are a paying customer)
  //
  if (!isEmail(attr) && !isFQDN(attr)) return;

  const host = parseHostFromDomainOrAddress(attr);
  const root = parseRootDomain(host);

  // lookup the main host, if not found, and if root differs, then lookup the root
  // (the domain whose verification record the name's DNS holds now: not
  //  one of the same name in another account, whose admins it is not for)
  let found = await arfRecipientBlock.findForwardingDomain(this.resolver, host);
  if (!found && host !== root)
    found = await arfRecipientBlock.findForwardingDomain(this.resolver, root);
  if (!found) return;
  const domain = await Domains.findById(found._id).lean().exec();
  if (!domain) return;

  const { to, locale } = await Domains.getToAndMajorityLocaleByDomain(domain);

  emailHelper({
    template: 'alert',
    message: {
      to,
      bcc: config.alertsEmail,
      subject: i18n.translate(
        'DENYLIST_SUBJECT',
        locale,
        domain.name,
        bounce.err.bounceInfo.category
      )
    },
    locals: {
      message: i18n.translate(
        'DENYLIST_MESSAGE',
        locale,
        attr,
        bounce.err.bounceInfo.category
      ),
      locale
    }
  })
    .then()
    .catch((err) => logger.fatal(err));
}

//
// NOTE: we check against both MAIL FROM and From header for some arbitrary checks
//       <https://github.com/zone-eu/zone-mta/issues/432>
//
function isMailerDaemonEmail(address) {
  const username = parseUsername(address); // portion before "+" symbol
  const fullUsername = parseUsername(address, true);
  // TODO: owner-*", "*-request
  // <https://www.rfc-editor.org/rfc/rfc3834#:~:text=Responders%20MUST%20NOT,to%20be%20useful.>
  return (
    config.POSTMASTER_USERNAMES.has(username) ||
    // google groups
    fullUsername.endsWith('+donotreply') ||
    fullUsername.endsWith('-donotreply') ||
    // mssecurity-noreply@microsoft.com
    fullUsername.endsWith('+noreply') ||
    fullUsername.endsWith('-noreply')
  );
}

// this logic determines if we should we send a vacation responder or bounce
function shouldSendVacationOrBounce(headers, session) {
  // NOTE: we return the inverse here so the code is more readable
  return !(
    //
    // prevent sending a bounce message if missing MAIL FROM or From
    // (if the MAIL FROM wasn't set or blank then it's likely spam or misconfigured message)
    //
    (
      !isSANB(session.envelope.mailFrom.address) ||
      !isSANB(session.originalFromAddress) ||
      // don't send to mailing lists, group messages, or mailer daemons
      isAutoReplyOrMailingList(headers) ||
      isMailerDaemonEmail(checkSRS(session.envelope.mailFrom.address)) ||
      isMailerDaemonEmail(checkSRS(session.originalFromAddress)) ||
      // don't send if it was "MDaemon" with "X-MDDSN-Message" header
      (headers.hasHeader('x-mddsn-message') &&
        parseUsername(checkSRS(session.originalFromAddress)) === 'mdaemon') ||
      // don't send vacation/bounce for ARF abuse feedback reports (RFC 5965)
      // e.g. feedback@arf.mail.yahoo.com, scomp-feedback@arf.mail.yahoo.com
      /^[^@]*feedback[^@]*@arf\./i.test(
        checkSRS(session.envelope.mailFrom.address)
      ) ||
      // nor for mail to our abuse address (and abuse+...@): reports, e.g.
      // from Report spam in our webmail or a feedback loop whatever its
      // layout, are answered by no auto-reply of its mailbox's
      session.envelope.rcptTo.some((rcpt) =>
        spamScanner.isAbuseAddress(rcpt?.address)
      )
    )
  );
}

async function sendVacationResponder(vacationResponder, headers, session) {
  // only to authentic senders (so a forged sender cannot turn auto-replies
  // into backscatter to a victim), and only for mail with an address on the
  // alias's domain as a recipient in its headers (RFC 3834, so e.g. mail to a
  // hidden list does not get one, while mail to another alias on the domain
  // that forwards to it does)
  if (
    !isAuthenticatedSender(session) ||
    !isAddressedToDomain(
      headers,
      vacationResponder.from.slice(vacationResponder.from.lastIndexOf('@') + 1)
    )
  )
    return;

  // check cache if we've already sent this
  const key = `${config.fingerprintPrefix}:${revHash(
    encoder.pack([
      vacationResponder.alias_id,
      session.isAllowlisted
        ? session.originalFromAddress
        : session.originalFromAddressRootDomain
    ])
  )}`;

  const cache = await this.client.get(key);
  if (cache) return;

  // (auto-replies are capped per user and per recipient per day)
  if (
    !(await reserveAutoReplyFor({
      client: this.client,
      userId: vacationResponder.user,
      to: session.originalFromAddress
    }))
  ) {
    logger.warn('vacation responder daily limit reached', {
      user: { id: vacationResponder.user },
      ignore_hook: true
    });
    return;
  }

  await this.client.set(key, true, 'PX', ms('4d'));

  //
  // TODO: we should use this queue method instead of email helper
  //       and also for bounces in MX codebase
  //
  // queue the email
  let email;
  try {
    email = await Emails.queue({
      info: {
        // message is a stream
        message: createVacationResponder(vacationResponder, headers, session),
        envelope: {
          from: punycode.toASCII(vacationResponder.from),
          to: [session.originalFromAddress]
        }
      },
      user: { id: vacationResponder.user },
      is_bounce: true
    });
  } catch (err) {
    // (nothing was sent: the next message is answered)
    await this.client.del(key);
    throw err;
  }

  logger.debug('email created', {
    session: createSession(email),
    user: email.user,
    email: email._id,
    domains: [email.domain],
    ignore_hook: false
  });
}

function createVacationResponder(vacationResponder, headers, session) {
  // NOTE: "Date" and "Message-ID" header will be automatically set
  const rootNode = new MimeNode('text/plain; charset=utf-8');
  //
  // Vacation auto-replies (RFC 5230) should be addressed to the human
  // sender (From header), not the envelope return-path (MAIL FROM).
  // The envelope MAIL FROM may be a bounce-processing address
  // (e.g. AWS SES uses amazonses.com return-paths), which would cause
  // the vacation reply to be misrouted to a bounce handler instead of
  // the actual sender, resulting in MAILER-DAEMON bounces.
  //
  // Note: RFC 3464 DSN addressing requirements do not apply here
  // because vacation responses are auto-replies, not DSNs.
  //
  rootNode.setHeader('To', session.originalFromAddress);
  rootNode.setHeader('From', vacationResponder.from);
  //
  // Gmail sets Precedence to "bulk" and X-Autoreply to "yes"
  // (though they go against sieve/vacation RFC and don't set In-Reply-To)
  // (and they set "$vacationSubject Re: $originalSubject" as Subject)
  //
  const subject = getHeaders(headers, 'subject');
  rootNode.setHeader(
    'Subject',
    isSANB(subject)
      ? `${vacationResponder.subject} Re: ${subject}`
      : vacationResponder.subject
  );
  rootNode.setHeader('Precedence', 'bulk');
  rootNode.setHeader('X-Autoreply', 'yes');
  rootNode.setHeader('Auto-Submitted', 'auto-replied');

  if (headers.hasHeader('message-id')) {
    rootNode.setHeader('In-Reply-To', headers.getFirst('message-id'));
    rootNode.setHeader('References', headers.getFirst('message-id'));
  }

  rootNode.setHeader('X-Report-Abuse-To', config.abuseEmail);
  rootNode.setHeader('X-Report-Abuse', config.abuseEmail);
  rootNode.setHeader('X-Complaints-To', config.abuseEmail);
  rootNode.setHeader('X-Forward-Email-Website', config.urls.web);
  rootNode.setHeader('X-Forward-Email-Version', config.pkg.version);
  rootNode.setHeader(
    'X-Forward-Email-Sender',
    `rfc822; ${[
      punycode.toASCII(vacationResponder.from),
      HOSTNAME,
      IP_ADDRESS
    ].join(', ')}`
  );

  rootNode.setContent(vacationResponder.message);

  return rootNode.createReadStream();
}

//
// Replace forwarding destinations in an error message with the alias they
// belong to, so a rejection from the destination's server never reveals the
// forwarding configuration to the sender (`replacements` maps alias to
// destination, e.g. `{ 'alias@example.com': 'private@gmail.com' }`).
//
// The destination is only replaced as a whole address or URL (not when it is
// the tail of a longer address, e.g. "est@example.com" inside "test@example.com").
//
// The forms a destination can take in a reply: as configured, with its domain
// in ASCII (punycode) or Unicode, and an IP literal without its brackets
// (e.g. "user@[192.0.2.1]" and "user@192.0.2.1").
function getDestinationForms(destination) {
  const forms = new Set([destination]);
  const at = destination.lastIndexOf('@');
  if (at > 0 && !destination.includes('://')) {
    const local = destination.slice(0, at);
    const domain = destination.slice(at + 1);
    for (const fn of [punycode.toASCII, punycode.toUnicode]) {
      try {
        forms.add(`${local}@${fn(domain)}`);
      } catch {}
    }

    if (domain.startsWith('[') && domain.endsWith(']'))
      forms.add(`${local}@${domain.slice(1, -1)}`);
  }

  // longest first, so a form is never replaced inside a longer one
  return [...forms].sort((a, b) => b.length - a.length);
}

function maskDestinations(message, replacements) {
  if (typeof message !== 'string' || !_.isObject(replacements)) return message;
  for (const alias of Object.keys(replacements)) {
    const destination = replacements[alias];
    if (
      !isSANB(destination) ||
      destination.toLowerCase() === alias.toLowerCase()
    )
      continue;
    for (const form of getDestinationForms(destination)) {
      message = message.replace(
        new RE2(`(^|[^\\w.%+-])${escapeStringRegexp(form)}`, 'gi'),
        (match, prefix) => `${prefix}${alias}`
      );
    }
  }

  return message;
}

//
// Whether a value (e.g. one that was denylisted, lowercase and in ASCII) is
// the forwarding destination, its host or root domain, or a webhook's host
//
function isDestinationValue(value, recipient) {
  if (!isSANB(value)) return false;
  const destination = recipient.webhook || recipient.to?.[0];
  if (!isSANB(destination)) return false;
  const values = new Set();
  if (recipient.webhook) {
    values.add(recipient.webhook.toLowerCase());
    try {
      values.add(new URL(recipient.webhook).hostname.toLowerCase());
    } catch {}
  } else {
    for (const form of getDestinationForms(destination)) {
      values.add(form.toLowerCase());
    }

    const host = parseHostFromDomainOrAddress(destination);
    try {
      values.add(punycode.toASCII(host).toLowerCase());
    } catch {}
  }

  for (const v of values) {
    if (isFQDN(v)) values.add(parseRootDomain(v));
  }

  return values.has(value.toLowerCase());
}

//
// Whether an error written here while reaching a destination names it: its
// address, domain or host, a mail server it resolved to, or an IP address.
//
function namesDestination(message, err, recipient) {
  // (the aliases are named in the message on purpose)
  let value = message.toLowerCase();
  for (const alias of Object.keys(recipient.replacements || {})) {
    value = value.split(alias.toLowerCase()).join(' ');
  }

  const names = [recipient.host, err.target, err.mx?.hostname, err.mx?.host];
  for (const destination of Object.values(recipient.replacements || {})) {
    if (!isSANB(destination)) continue;
    for (const form of getDestinationForms(destination)) {
      names.push(form, form.slice(form.lastIndexOf('@') + 1));
    }
  }

  // (a whole name, e.g. "example.com" is not named by "team.example.com")
  if (
    names.some(
      (name) =>
        isSANB(name) &&
        name.length > 3 &&
        new RE2(
          `(^|[^\\w.-])${escapeStringRegexp(name.toLowerCase())}($|[^\\w-])`
        ).test(value)
    )
  )
    return true;

  return value
    .split(/[^\da-f:.]+/)
    .some((word) => isIP(word.replace(/\.$/, '')));
}

//
// Prepare an error from forwarding to a destination for the reply to the
// sender. A reply from the destination's mail server is passed on with the
// destination replaced by the alias. An error written here while reaching
// the destination (e.g. a DNS, connection or TLS failure) is passed on unless
// it names the destination (its domain, mail servers or IP addresses), and
// then the sender is told only that delivery to the alias failed. The
// original is kept in `err._message` for logs and for the emails to the
// alias owner and domain admins (see `helpers/send-forwarding-issue-emails`).
//
const REGEX_SMTP_REPLY = new RE2(/^[245]\d{2}(?:[\s-]|$)/);
function maskForwardingError(err, recipient) {
  if (typeof err?.message !== 'string') return;
  if (!err._message) err._message = err.message;

  const message = maskDestinations(err.message, recipient.replacements);
  if (
    (err.name === 'SMTPError' && !err.isBoom) ||
    (typeof err.response === 'string' &&
      REGEX_SMTP_REPLY.test(err.response.trim())) ||
    !namesDestination(message, err, recipient)
  ) {
    err.message = message;
    return;
  }

  // (the code and bounce category are decided from the original)
  const code = getErrorCode(err);
  if (typeof err.response !== 'string') err.response = err._message;
  err.responseCode = code;
  err.message =
    code < 500
      ? `Delivery to ${recipient.recipient} failed temporarily, please try again later`
      : `Delivery to ${recipient.recipient} failed`;
}

//
// Each destination of a message (a mailbox, a forwarding address or a
// webhook) is claimed before it is delivered to (see `getFingerprintKey`),
// so that a retry of the message never delivers it twice: the claim is
// "pending" while it is delivered to, and "1" once it was. A transaction
// that finds it pending (e.g. the sender sent the message twice at once, or
// stopped waiting for our reply and retried) waits for it for up to
// `config.fingerprintPendingWait`, and is deferred unless it was delivered by
// then, since that delivery can still fail.
//
// Resolves to "acquired" (deliver it now, then mark it as delivered or
// delete the claim), "delivered", "pending", or the rejection a forwarding
// address or webhook gave on an earlier attempt ("rejected:" and its
// bounces, see `forward`). (If marking it as delivered fails, it is
// delivered again once its pending claim expires: a duplicate rather than a
// lost message.) The pending claim outlasts the longest delivery attempt,
// `ttl`.
//
async function claim(key, session, ttl = config.fingerprintPendingTTL) {
  const acquire = () => this.client.set(key, 'pending', 'PX', ttl, 'NX');
  if (await acquire()) return 'acquired';

  // (one wait for the whole transaction, however many destinations it finds
  // pending, so that it is still answered in time; none once shutting down;
  // `session` is the copy onData makes for each message, so the next
  // message on the connection waits again)
  session.pendingWaitEnd ??= Date.now() + config.fingerprintPendingWait;
  let value = await this.client.get(key);
  while (
    value === 'pending' &&
    !this.isClosing &&
    Date.now() < session.pendingWaitEnd
  ) {
    await delay(500);
    value = await this.client.get(key);
  }

  // (the other attempt released it, e.g. it failed for now, so it is ours)
  if (value === null) {
    if (await acquire()) return 'acquired';
    value = await this.client.get(key);
  }

  const isRejected = typeof value === 'string' && value.startsWith('rejected:');
  // (a claim still held by another attempt is retried by the sender too)
  if (value !== '1' && !isRejected) return 'pending';

  // (it is skipped for as long as the message keeps being retried)
  this.client
    .pexpire(key, config.fingerprintTTL)
    .catch((err) => logger.fatal(err));
  return isRejected ? value : 'delivered';
}

//
// A forwarding address or webhook that rejected the message for good keeps
// its claim with that rejection (see `claim`), so that a retry (e.g. while
// another destination is deferred) neither sends it again nor holds the
// rejection against the sender again. (It replaces the release of the claim,
// which Redis runs first, in order.)
//
function storeRejection(key, accepted, bounces) {
  if (
    accepted.length > 0 ||
    bounces.length === 0 ||
    !bounces.every((bounce) => getErrorCode(bounce.err) >= 500)
  )
    return;

  const [{ address, err }] = bounces;
  const short = (value) =>
    typeof value === 'string' ? value.slice(0, 1000) : undefined;
  this.client
    .set(
      key,
      `rejected:${JSON.stringify({
        address,
        message: short(err.message),
        _message: short(err._message || err.original_message),
        response: short(err.response),
        responseCode: getErrorCode(err),
        bounceCategory: err.bounceCategory
      })}`,
      'PX',
      config.fingerprintTTL
    )
    .catch((err) => logger.fatal(err));
}

// (a webhook key that cannot be read is an error on our side, see `isCodeBug`)
function getWebhookSecret(recipient) {
  try {
    return decrypt(recipient.webhookKey);
  } catch (err) {
    err.isCodeBug = true;
    throw err;
  }
}

function createPendingError(address) {
  return new SMTPError(
    `Delivery to ${address} is still in progress, please try again later`,
    { responseCode: 421, ignore_hook: true }
  );
}

//
// Whether a destination failed because of us and not the destination, so it
// is retried for `config.internalRetryWindow` instead of
// `config.partialDeliveryRetryWindow` (see `getDeliveryOutcome`).
//
// For a mailbox, that is anything but a reason from our mailbox storage (e.g.
// it is full or went over a rate limit, see `mailboxIssue` in
// `helpers/parse-payload.js`) or about the account (e.g. its plan ended, a
// Boom error). For a
// forward or a webhook, it is an error in our code, Redis or MongoDB, and not
// a reply from the destination nor a failure to reach it.
//
function isInternalError(err, isMailbox = false) {
  if (isMailbox) return !err.mailboxIssue && !err.isBoom;
  // (these are retryable errors too)
  if (isRedisError(err) || isMongoError(err)) return true;
  // (a reply from the destination, or a failure to connect to it)
  if (
    err.syscall === 'connect' ||
    (typeof err.response === 'string' &&
      REGEX_SMTP_REPLY.test(err.response.trim()))
  )
    return false;
  //
  // (whether it is retryable is decided without the response code that our
  // own handling may have given it, e.g. `shouldThrow` gives a code bug 421)
  //
  return (
    isCodeBug(err) &&
    !isRetryableError(
      Object.create(err, { responseCode: { value: undefined } })
    )
  );
}

//
// Our ARC seal on a message we send on, made with one signing time, as our
// DKIM signature is (see `helpers/sign-message.js`): without `signTime`
// mailauth reads the clock for the `t=` it signs and again for the `t=` it
// writes in the header, and a seal made as the second changes between the two
// does not verify
//
function seal(unsealed, session) {
  return sealMessage(unsealed, {
    ...config.signatureData,
    signTime: new Date(),
    authResults: session.arc.authResults,
    cv: session.arc.status.result
  });
}

// eslint-disable-next-line max-params
async function imap(alias, headers, session, body, _spamScan) {
  const accepted = [];
  const bounces = [];
  const vacationResponders = [];

  // NOTE: we don't check for denylist in between like forwarding

  //
  // NOTE: we filter out already accepted aliases here
  //
  // aliases = [
  //   {
  //     address: 'test@example.com',
  //     id: '674f6167316b8198f8a09f32'
  //   },
  //   ...
  // ]
  // (see `claim`; storing it takes a few minutes at most, see below)
  const fpKey = getFingerprintKey(session, alias.id);
  const claimed = await claim.call(this, fpKey, session, ms('10m'));
  if (claimed === 'delivered') {
    accepted.push(alias.address);
    if (alias.vacationResponder)
      vacationResponders.push(alias.vacationResponder);
    return {
      accepted,
      bounces,
      vacationResponders
    };
  }

  if (claimed !== 'acquired') {
    bounces.push({
      address: alias.address,
      destination: alias.address,
      isMailbox: true,
      err: createPendingError(alias.address),
      host: HOSTNAME,
      aliasId: alias.id,
      // (an earlier attempt is still storing it)
      isInternal: true
    });
    return { accepted, bounces, vacationResponders };
  }

  try {
    // add "Received" and "X-Original-To" headers to the message
    if (!headers.hasHeader('x-original-to')) {
      headers.remove('x-original-to');
      headers.add('X-Original-To', alias.address);
    }

    headers.add(
      'Received',
      getReceivedHeader({
        origin: session.remoteAddress,
        originhost: session.resolvedClientHostname,
        transhost: session.hostNameAppearsAs,
        user: false,
        transtype: session.transmissionType,
        // id: session.id,
        // seq: 'some-seq-id',
        recipient: alias.address,
        // session.tlsOptions {
        //   name: 'ECDHE-RSA-AES128-GCM-SHA256',
        //   standardName: 'TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256',
        //   version: 'TLSv1.2'
        // }
        tls:
          session.secure &&
          session?.tlsOptions?.name &&
          session?.tlsOptions?.version
            ? {
                name: session.tlsOptions.name,
                version: session.tlsOptions.version
              }
            : false,
        time: new Date(session.arrivalDate)
      })
    );

    //
    // X-Forward-Email-Report, made for this mailbox, so its owner can report
    // the message as spam from it (see `handleUserReport` in
    // `helpers/arf-report.js`); not on a message too large to be reported
    //
    if (config.arf.learn && body.length <= config.arf.maxSize) {
      const field = arfRecipientBlock.createHeader({
        recipient: alias.address,
        destination: alias.address,
        sender: arfRecipientBlock.getAuthenticatedSender(session),
        dkim: arfRecipientBlock.hasAlignedDkim(session),
        messageId: headers.getFirst('message-id'),
        body,
        ours: isFromOurSmtp(session, headers)
      });
      if (field) headers.add(arfRecipientBlock.HEADER, field);
    }

    const unsealed = Buffer.concat([headers.build(), body]);
    const sealHeaders = await seal(unsealed, session);

    // Reject early if server is shutting down — avoids sending a
    // contradictory 421 after the sender has already transmitted the
    // full message body.
    if (this.isClosing) throw new ServerShutdownError();

    // <https://github.com/websockets/ws/issues/1959>
    const startTime = Date.now();
    //
    // (one retry, when the connection dropped before the response, as a
    // delivery skips a message stored already; one that timed out is not sent
    // again, as the SQLite server may still be storing it, and the sender is
    // asked to retry later)
    //
    const response = await this.wsp.request(
      {
        action: 'tmp',
        sent_at: Date.now(),
        aliases: [alias],
        remoteAddress: session.remoteAddress,
        resolvedRootClientHostname: session.resolvedRootClientHostname,
        resolvedClientHostname: session.resolvedClientHostname,
        allowlistValue: session.allowlistValue,
        // (sieve vacation auto-replies follow the same rules as vacation
        // responders, and go to the authenticated From address)
        // (nor to spam, which is filed in the spam folder, see `isSpam` below)
        canAutoReply:
          shouldSendVacationOrBounce(headers, session) &&
          isAuthenticatedSender(session) &&
          !(spamScanner.isEnforcing() && _spamScan?.isSpam === true),
        autoReplyTo: session.originalFromAddress,
        // Pass sender for iMIP REPLY processing (sender/attendee match validation)
        // Use checkSRS to unwrap SRS-rewritten addresses for proper sender/attendee matching
        sender: session.envelope?.mailFrom?.address
          ? checkSRS(session.envelope.mailFrom.address)
          : undefined,
        // the From header address only when it is authenticated (DMARC passed
        // or DKIM aligned with it, and on the domain that was authenticated:
        // not an address unwrapped from an SRS address on another domain), for
        // iMIP organizer and attendee checks
        authenticatedFrom:
          isSANB(session.originalFromAddress) && isAuthenticatedSender(session)
            ? session.originalFromAddress.toLowerCase()
            : undefined,
        // the From header address when SPF passed for an envelope sender on
        // its organizational domain (as DMARC counts SPF, for a domain without
        // DMARC or aligned DKIM), for iMIP attendee replies only
        spfAlignedFrom:
          isSANB(session.originalFromAddress) && isSpfAlignedSender(session)
            ? session.originalFromAddress.toLowerCase()
            : undefined,
        date:
          typeof session.arrivalDate === 'string'
            ? session.arrivalDate
            : session.arrivalDate.toISOString(),
        raw: Buffer.concat([sealHeaders, unsealed]),
        // out of monitor mode, spam is filed in the spam folder (see `isSpam`
        // in the `tmp` action of `helpers/parse-payload.js`), as for any
        // mailbox for our own addresses too, but not for our abuse address,
        // whose reports carry the spam they report (see `isAbuseAddress`)
        ...(spamScanner.isEnforcing() &&
        _spamScan?.isSpam === true &&
        !spamScanner.isAbuseAddress(alias.address)
          ? { isSpam: true }
          : {}),
        timeout: ms('1m')
      },
      1
    );
    const messageTime = Date.now() - startTime;

    if (response[alias.address]) {
      // Nothing was appended (e.g. the mailbox is over quota), so release the
      // claim: otherwise a retry of a deferred message would skip this
      // mailbox as if it had the message, and the message would be lost.
      this.client.del(fpKey).catch((err) => logger.fatal(err));

      // convert response object error into an Error
      const err = parseError(response[alias.address]);
      err.target = env.IMAP_HOST;

      //
      // Only an SMTPError is written for the sender (e.g. mailbox quota, a
      // rate limit, a Sieve rejection). Anything else is written for the
      // account holder or the team (e.g. the plan or payment of the domain's
      // admins, an internal error) and must not reach the sender in the SMTP
      // reply or a bounce; the original is kept for logs and for the emails
      // to the alias owner and domain admins (see send-forwarding-issue-emails).
      // It is temporary whatever its code, as it is not about the message.
      //
      if ((err.name !== 'SMTPError' || err.isBoom) && !err._message) {
        err._message = err.message;
        if (typeof err.response !== 'string') err.response = err._message;
        err.responseCode = 421;
        err.message = `The mailbox for ${alias.address} is temporarily unavailable, please try again later.`;
      }

      bounces.push({
        address: alias.address,
        destination: alias.address,
        isMailbox: true,
        err,
        host: env.SQLITE_HOST,
        aliasId: alias.id,
        isInternal: isInternalError(err, true)
      });
    } else {
      const messageSize = sealHeaders.length + unsealed.length;
      // envelopeTime = total time from arrival to delivery completion
      // messageTime = time spent on the actual IMAP append (wsp.request)
      const envelopeTime = session.arrivalTime
        ? Date.now() - session.arrivalTime - messageTime
        : 0;
      logger.info('delivered', {
        info: {
          response: `Appended to INBOX of ${alias.address}`,
          accepted: [alias.address],
          envelope: {
            from: session.envelope.mailFrom.address,
            to: [alias.address]
          },
          envelopeTime,
          messageTime,
          messageSize
        },
        ignore_hook: false,
        resolver: this.resolver,
        session
      });

      // the message is stored: a retry of it now skips this mailbox
      await this.client
        .set(fpKey, '1', 'PX', config.fingerprintTTL)
        .catch((err) => logger.fatal(err));

      // push to accepted array
      accepted.push(alias.address);
      if (alias.vacationResponder)
        vacationResponders.push(alias.vacationResponder);
    }
  } catch (_err) {
    // an error occurred here with websockets so we bounce all IMAP recipients
    logger.fatal(_err, { session, resolver: this.resolver });

    // Release the fingerprint claim so the sender can retry delivery.
    // Without this, a transient failure (e.g. WebSocket timeout) would
    // permanently block re-delivery for the duration of fingerprintTTL.
    this.client.del(fpKey).catch((err) => logger.fatal(err));

    const err = parseError(_err);
    err.target = env.IMAP_HOST;
    //
    // Sanitize internal infrastructure errors (WebSocket timeouts, worker
    // routing failures, signing the message, etc.) so raw details are never
    // exposed to senders in SMTP responses or bounce notifications. They are
    // temporary whatever their code, as above.
    //
    if ((err.name !== 'SMTPError' || err.isBoom) && !err._message) {
      err._message = err.message;
      if (typeof err.response !== 'string') err.response = err._message;
      err.responseCode = 421;
      err.message =
        'Message delivery was temporarily interrupted, please try again later.';
    }

    bounces.push({
      address: alias.address,
      destination: alias.address,
      isMailbox: true,
      err,
      host: HOSTNAME,
      aliasId: alias.id,
      isInternal: isInternalError(err, true)
    });
  }

  return { accepted, bounces, vacationResponders };
}

//
// Whether a bounce was the destination being out of capacity for now, e.g. a
// full mailbox or system, too many connections, or a recipient receiving mail
// too quickly
//
function isCapacityBounce(bounceInfo) {
  return (
    bounceInfo?.category === 'capacity' ||
    (bounceInfo?.category === 'recipient' &&
      typeof bounceInfo?.message === 'string' &&
      bounceInfo.message.toLowerCase() === 'recipient overloaded')
  );
}

//
// How long a message that bounced is greylisted by its fingerprint (see
// `helpers/is-greylisted.js`): briefly when the destination could not be
// reached (network) or was out of capacity, since a retry soon after can be
// delivered (e.g. once a full mailbox is emptied), and longer otherwise
//
function getBounceGreylistDuration(bounceInfo, isAllowlisted) {
  if (bounceInfo?.category === 'network' || isCapacityBounce(bounceInfo))
    return ms(isAllowlisted ? '1m' : '5m');
  return ms(isAllowlisted ? '10m' : '1h');
}

//
// Whether a message is a mailing list's, delivered by the list's own server
// when that server is allowlisted (e.g. lists.example.org, with example.org
// in `ALLOWLIST`): its List-Id is of the domain of the envelope sender, which
// SPF passed for. A destination's spam verdict on it is on the list's mail,
// so neither the list nor the people who posted to it are denylisted for it.
//
function isAllowlistedListMail(headers, session) {
  if (!session.isAllowlisted || session.spf?.status?.result !== 'pass')
    return false;
  const listId = headers.getFirst('list-id');
  if (!isSANB(listId)) return false;
  const id = (/<([^<>\s]+)>/.exec(listId)?.[1] ?? listId).trim().toLowerCase();
  const sender = session.envelope?.mailFrom?.address;
  if (!isFQDN(id) || !isSANB(sender) || !isEmail(sender)) return false;
  return (
    parseRootDomain(id) ===
    parseRootDomain(parseHostFromDomainOrAddress(sender))
  );
}

async function checkBounceForSpam(bounce, headers, session) {
  //
  // if the bounce error was a code bug then
  // return early since it was on our side
  // (and we don't want any blocking to occur)
  //
  if (bounce?.err?.isCodeBug) return;

  // (nor when a reply to an SRS address was refused for now on our side,
  // so its retry is not greylisted, see `forward`, nor mail refused at a
  // recipient's request, which says nothing about the sender to others)
  if (bounce?.err?.isSrsReverseRetry || bounce?.err?.isRecipientBlock) return;

  //
  // NOTE: we always store the message fingerprint in our greylist database
  //       in order to prevent the sender from retrying and having the same
  //       bounce occur by the recipient's mail server (which could affect our reputation)
  //       since it appears to the recipient's mail server as if we're the spammer
  //       (see `helpers/is-greylisted.js` which checks the PTTL of this at top of the function)
  //
  //       (this also takes into account DNS bounces, which would prevent unnecessary lookups)
  //
  //       bounce.err = Error: Failed to resolve any IP addresses for the Mail Exchange (MX) server associated with "beep.com"
  //           at /path/to/web/node_modules/.pnpm/mx-connect@1.5.5/node_modules/mx-connect/lib/resolve-ip.js:110:33
  //           at process.processTicksAndRejections (node:internal/process/task_queues:95:5) {
  //         code: 'ENOTFOUND',
  //         response: 'DNS Error: Failed to resolve any IP addresses for the Mail Exchange (MX) server associated with "beep.com"',
  //         category: 'dns',
  //         _message: 'Failed to resolve any IP addresses for the Mail Exchange (MX) server associated with "beep.com"',
  //         target: 'beep.com'
  //       },
  //

  // always ensure bounce info object is set
  if (!bounce?.err?.bounceInfo)
    bounce.err.bounceInfo = getBounceInfo(bounce?.err);

  //
  // NOTE: if it was a network (DNS) or capacity error then we greylist
  //       for a much shorter duration as opposed to the blanket rule
  //       (see `getBounceGreylistDuration`)
  //
  await this.client.set(
    getGreylistKey(session.fingerprint),
    true,
    'PX',
    getBounceGreylistDuration(bounce.err.bounceInfo, session.isAllowlisted)
  );

  //
  // NOTE: we prevent actors from maliciously flooding us with DNS requests
  //       (e.g. they configure a server that forwards to a non-routeable destination)
  //       (which results in a lot of DNS lookups/failures, and so we need to alert admins at the least)
  //

  //
  // bounce = {
  //   address: 'foo@example.com',
  //   host: 'example.com',
  //   err: Error,
  //   recipient: {
  //     aliasPublicKey: PublicKey {
  //       keyPacket: PublicKeyPacket {
  //         version: 4,
  //         created: 2024-12-04T21:52:42.000Z,
  //         algorithm: 22,
  //         publicParams: [Object],
  //         expirationTimeV3: 0,
  //         fingerprint: [Uint8Array],
  //         keyID: [KeyID],
  //         packets: PacketList(0) [],
  //         fromStream: false
  //       },
  //       revocationSignatures: [],
  //       directSignatures: [],
  //       users: [ [User] ],
  //       subkeys: [ [Subkey] ]
  //     },
  //     webhookKey: '...',
  //     webhook: 'http://example.com:15836',
  //     to: [ 'http://example.com:15836' ],
  //     recipient: 'test@exmaple.com',
  //     replacements: { 'test@example.com': 'http://example.com:15836' }
  //   }
  // }
  //

  //
  // `getAttributes` function will always return a unique array of lowercase metadata (e.g. hostnames, emails, etc)
  // also note that `true` here indicates it must be SPF or DKIM aligned metadata (since users could otherwise spoof and we could denylist incorrectly)
  //
  const attributes = await getAttributes(headers, session, this.resolver, true);
  const isListMail = isAllowlistedListMail(headers, session);

  //
  // NOTE: we don't denylist attributes that are allowlisted as it would have no impact
  //       instead, for those cases we alert admins of allowlisted values that may need to be denylisted
  //
  await pMap(
    attributes,

    async (attr) => {
      const isAttributeAllowlisted = await isAllowlisted(
        attr,
        this.client,
        this.resolver
      );

      //
      // NOTE: the key needs to have the date in it, otherwise it will keep rolling over
      //       (this is a rudimentary and very simple approach)
      //
      // increase counter for category:attribute:date key
      const key = `counter_${bounce.err.bounceInfo.category}:${attr}:${session.arrivalDateFormatted}`;
      const count = await this.client.incr(key);
      await this.client.pexpire(
        key,
        isAttributeAllowlisted || session.isAllowlisted ? ms('1d') : ms('5d')
      );

      //
      // NOTE: this is an arbitrary counting system that will need refined over time
      //       until we have our spam scanner v7 reputation/tokenization system implemented
      //       (which would come with a bayesian spam filter, phishing/malware token scanning, etc)
      //
      //       if the attribute was a truth source and counter >= 500 in a 24 hour period
      //       or if the attribute was allowlisted and counter is >= 100 in a 24 hour period
      //       or if the attribute was not allowlisted but the session was and counter >= 50 in a 24 hour period
      //       or if the attribute was not allowlisted and nor was the session with >= 10 in a 24 hour period
      //
      //       (this will allow admins to see in real-time which bounce
      //       categories and actions need hard-coded rules implemented)
      //
      let sendCountEmail = false;
      if (config.truthSources.has(attr) && count >= 500) {
        sendCountEmail = 500;
      } else if (isAttributeAllowlisted && count >= 100) {
        sendCountEmail = 100;
      } else if (
        !isAttributeAllowlisted &&
        session.isAllowlisted &&
        count >= 50
      ) {
        sendCountEmail = 50;
      } else if (
        !isAttributeAllowlisted &&
        !session.isAllowlisted &&
        count >= 10
      ) {
        sendCountEmail = 10;
      }

      // NOTE: we may want to trigger alerts for non-allowlisted senders if they exceed a threshold in future
      if (
        session.isAllowlisted &&
        sendCountEmail &&
        ![
          'capacity',
          'other',
          'recipient',
          'block',
          'envelope',
          'network',
          'greylist',
          'blocklist'
        ].includes(bounce.err.bounceInfo.category)
      ) {
        const err = new TypeError(
          `${config.views.locals.emoji(
            isAttributeAllowlisted ? 'rotating_light' : 'warning'
          )} ${attr} sent ${sendCountEmail} ${
            bounce.err.bounceInfo.category
          } bounces in 24 hours`
        );
        err.bounce = bounce;
        err.session = session;
        err.isCodeBug = true;
        logger.fatal(err);
      }

      // return early if the bounce was not from a truth source
      if (!bounce?.err?.truthSource) return;

      // attributes that are email addresses sending viruses get denylisted immediately
      if (
        bounce.err.bounceInfo.category === 'virus' &&
        isEmail(attr) &&
        count >= 3
      ) {
        const err = new TypeError(
          `${config.views.locals.emoji('microbe')} ${config.views.locals.emoji(
            'rotating_light'
          )} ${attr} was denylisted for sending 3+ virus (${
            isAttributeAllowlisted ? 'allowlisted' : 'not allowlisted'
          })`
        );
        err.headers = headers;
        err.bounce = bounce;
        err.session = session;
        err.isCodeBug = true;
        logger.fatal(err, { session });

        // add to the denylist or email the affected customer (e.g. they may need DMARC)
        // Skip denylisting session-level attributes if session is allowlisted
        // (e.g., the IP's reverse DNS resolved to an allowlisted domain)
        if (
          session.isAllowlisted &&
          !isEmail(attr) &&
          (attr === session.remoteAddress ||
            attr === session.resolvedClientHostname ||
            attr === session.resolvedRootClientHostname)
        ) {
          logger.debug('skipping denylist for session-allowlisted attribute', {
            attr
          });
          return;
        }

        try {
          await addToDenylist.call(this, attr, headers, bounce, session);
        } catch (err) {
          logger.fatal(err, { session });
        }

        return;
      }

      //
      // NOTE: this is another arbitrary counter approach here for non-email virus attributes and spam in general
      //       (note that admins will get an email if they see an allowlisted domain or email sending a lot of spam per above counter email)
      //
      //       if the attribute was allowlisted (e.g. truth source) then don't do anything (denylisting would have no effect anyways)
      //       else if the attribute was a non-allowlisted email with >= 5 in a 24 hour period
      //       else if the attribute was non-allowlisted with >= 10 in a 24 hour period
      //

      // return early if it was not a spam bounce
      if (bounce.err.bounceInfo.category !== 'spam') return;

      // if (isAttributeAllowlisted && count >= 10) {
      //   const err = new TypeError(
      //     `${config.views.locals.emoji(
      //       'canned_food'
      //     )} ${config.views.locals.emoji(
      //       'rotating_light'
      //     )} ${attr} was allowlisted and sent 10+ spam`
      //   );
      //   err.bounce = bounce;
      //   err.session = session;
      //   err.isCodeBug = true;
      //   err.headers = headers;
      //   logger.fatal(err);
      // } else if (!isAttributeAllowlisted) {
      if (!isAttributeAllowlisted && !isListMail) {
        let shouldDenylist = false;
        if (isEmail(attr) && count >= 5) {
          shouldDenylist = true;
        } else if (count >= 10) {
          shouldDenylist = true;
        }

        //
        // NOTE: if the session was allowlisted (e.g. the connecting IP's reverse DNS
        //       resolved to an allowlisted domain like amazonaws.com or googleusercontent.com)
        //       then we should NOT denylist IP addresses, hostnames, or root domains
        //       that are part of the session metadata (remoteAddress, resolvedClientHostname, etc.)
        //       However, we SHOULD still allow specific email addresses to be denylisted
        //       (e.g. foo@gmail.com can be denylisted even if gmail.com is allowlisted via google.com)
        //
        if (shouldDenylist && session.isAllowlisted && !isEmail(attr)) {
          shouldDenylist = false;
        }

        if (shouldDenylist) {
          if (session.isAllowlisted) {
            const err = new TypeError(
              `${config.views.locals.emoji(
                'canned_food'
              )} ${config.views.locals.emoji(
                'warning'
              )} ${attr} was denylisted for spam`
            );
            err.bounce = bounce;
            err.session = session;
            err.isCodeBug = true;
            err.headers = headers;
            logger.fatal(err, { session });
          }

          // add to the denylist or email the affected customer (e.g. they may need DMARC)
          try {
            await addToDenylist.call(this, attr, headers, bounce, session);
          } catch (err) {
            logger.fatal(err, { session });
          }
        }
      }
    },
    { concurrency: config.concurrency }
  );
}

//
// TODO: since we rewrote most of this and sendEmail only accepts one email at a time
//       we can probably rewrite most of the `recipient.replacements` stuff below to clean it up
//

//
// rewrite the From header to our own address (keeping the original sender in
// the display name, X-Original-From, and Reply-To unless one was set) so the
// forwarded message passes DMARC at the destination
//
function rewriteFriendlyFrom(headers, session) {
  session.rewriteFriendlyFrom = true;
  headers.update(
    'From',
    `"${session.originalFromAddress}" <${config.friendlyFromEmail}>`
  );
  headers.add('X-Original-From', session.originalFromAddress);
  //
  // if there was an original reply-to on the email
  // then we don't want to modify it of course
  //
  // <https://github.com/andris9/mailsplit/issues/21>
  if (!getHeaders(headers, 'reply-to'))
    headers.update('Reply-To', session.originalFromAddress);
}

//
// a message that failed DMARC is only accepted when a trusted intermediary
// sealed it with ARC (e.g. an Outlook/Hotmail inbox rule redirect that
// re-encoded the body and broke the original DKIM signature), so forwarding
// it with the original From will always fail DMARC at the next hop
//
function isTrustedArcDmarcFailure(session) {
  return Boolean(
    session.dmarc?.status?.result === 'fail' &&
      session.isTrustedArc &&
      (session.isAllowlisted || session.hasSameHostnameAsFrom)
  );
}

async function forward(recipient, headers, session, body) {
  // prevent sending to the same webhook or email twice
  const key = getFingerprintKey(session, recipient.webhook || recipient.to[0]);

  //
  // NOTE: we send emails in series therefore we can check
  //       if the sender was denylisted since sending started
  //       so that we can stop the spam right away rather
  //       then wait until we're done iterating over RCPT TO values
  //       (before the destination is claimed, so nothing is held if it throws)
  //
  try {
    await isDenylisted(
      [recipient.webhook || recipient.to[0], ...session.attributes],
      this.client,
      this.resolver
    );
  } catch (err) {
    // store a counter
    if (err instanceof DenylistError) {
      this.client
        .incr(`denylist_prevented:${session.arrivalDateFormatted}`)
        .then()
        .catch((err) => logger.fatal(err));

      // name the alias instead of a destination that was denylisted
      // (as `helpers/get-recipients` does)
      if (isDestinationValue(err.denylistValue, recipient))
        err.message = `The address ${recipient.recipient} is denylisted by ${
          config.urls.web
        } ; To request removal, you must visit ${
          config.urls.web
        }/denylist?q=${encrypt(err.denylistValue)} ;`;
    }

    throw err;
  }

  // add "Received" and "X-Original-To" headers to the message
  if (!headers.hasHeader('x-original-to')) {
    headers.remove('x-original-to');
    headers.add('X-Original-To', recipient.recipient);
  }

  headers.add(
    'Received',
    getReceivedHeader({
      origin: session.remoteAddress,
      originhost: session.resolvedClientHostname,
      transhost: session.hostNameAppearsAs,
      user: false,
      transtype: session.transmissionType,
      // id: session.id,
      // seq: 'some-seq-id',
      recipient: recipient.recipient,
      // session.tlsOptions {
      //   name: 'ECDHE-RSA-AES128-GCM-SHA256',
      //   standardName: 'TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256',
      //   version: 'TLSv1.2'
      // }
      tls:
        session.secure &&
        session?.tlsOptions?.name &&
        session?.tlsOptions?.version
          ? {
              name: session.tlsOptions.name,
              version: session.tlsOptions.version
            }
          : false,
      time: new Date(session.arrivalDate)
    })
  );

  // (see `claim`)
  const claimed = await claim.call(this, key, session);
  const accepted = [];
  const bounces = [];
  if (claimed === 'delivered') {
    // NOTE: we group together recipients based off endpoint
    for (const replacement of Object.keys(recipient.replacements)) {
      if (!accepted.includes(replacement)) accepted.push(replacement);
    }

    return {
      accepted,
      bounces,
      vacationResponder:
        accepted.length > 0 ? recipient.vacationResponder : false
    };
  }

  //
  // it rejected the message for good on an earlier attempt (e.g. while
  // another destination was deferred, or for another alias that forwards to
  // it): it is not sent it again, nor held against the sender again (see
  // `checkBounceForSpam`), and is reported as it was then
  //
  if (claimed.startsWith('rejected:')) {
    let rejection;
    try {
      rejection = JSON.parse(claimed.slice('rejected:'.length));
    } catch (err) {
      // (it is sent again on the next retry)
      logger.fatal(err, { session, resolver: this.resolver });
      this.client.del(key).catch((err) => logger.fatal(err));
    }

    if (rejection) {
      const addresses = recipient.webhook
        ? Object.keys(recipient.replacements)
        : [recipient.recipient];
      for (const address of addresses) {
        const err = new SMTPError(
          String(rejection.message).split(rejection.address).join(address),
          { responseCode: rejection.responseCode }
        );
        if (rejection._message) err._message = rejection._message;
        if (rejection.response) err.response = rejection.response;
        if (rejection.bounceCategory)
          err.bounceCategory = rejection.bounceCategory;
        bounces.push({
          address,
          destination: recipient.webhook || recipient.to[0],
          host: recipient.host,
          err,
          recipient
        });
      }

      return { accepted, bounces, vacationResponder: false };
    }
  }

  if (claimed !== 'acquired') {
    // (an earlier attempt is still delivering to it, for each alias it serves)
    const addresses = recipient.webhook
      ? Object.keys(recipient.replacements)
      : [recipient.recipient];
    for (const address of addresses) {
      bounces.push({
        address,
        destination: recipient.webhook || recipient.to[0],
        host: recipient.host,
        err: createPendingError(address),
        recipient,
        isInternal: true
      });
    }

    return { accepted, bounces, vacationResponder: false };
  }

  //
  // Mail Server Tunnel: the domain's own mail server is behind CGNAT (e.g.
  // Starlink), so the message is handed to the tunnel app its owner runs
  // beside it, which delivers it locally and answers with that server's
  // response (see `helpers/tunnel.js`)
  //
  if (recipient.tunnel) {
    try {
      // (as it is sent, see `stuffBareCrDots`)
      const unsealed = stuffBareCrDots(Buffer.concat([headers.build(), body]));
      const sealHeaders = await seal(unsealed, session);
      const raw = Buffer.concat([sealHeaders, unsealed]);

      const startTime = Date.now();
      const info = await tunnel.deliver(this.client, {
        id: recipient.tunnelId,
        domain: recipient.tunnel,
        from: session.envelope.mailFrom.address,
        to: recipient.to,
        raw,
        // (the same for a retry of the message, so that the app does not
        // deliver it twice when only its answer was lost)
        fingerprint: revHash(key),
        session: {
          remote_address: session.remoteAddress,
          client_hostname:
            session.resolvedClientHostname || session.clientHostname,
          helo: session.hostNameAppearsAs,
          secure: Boolean(session.secure),
          arrival_date: session.arrivalDate
        }
      });
      const messageTime = Date.now() - startTime;

      logger.info('delivered', {
        info: {
          response: info.response,
          accepted: [recipient.recipient],
          envelope: {
            from: session.envelope.mailFrom.address,
            to: [recipient.recipient]
          },
          envelopeTime: session.arrivalTime
            ? Date.now() - session.arrivalTime - messageTime
            : 0,
          messageTime,
          messageSize: raw.length
        },
        is_tunnel: true,
        ignore_hook: false,
        resolver: this.resolver,
        session
      });

      // (a retry of the message skips this destination from now on)
      await this.client
        .set(key, '1', 'PX', config.fingerprintTTL)
        .catch((err) => logger.fatal(err));

      for (const replacement of Object.keys(recipient.replacements)) {
        if (!accepted.includes(replacement)) accepted.push(replacement);
      }

      this.client
        .incr(`mail_accepted:${session.arrivalDateFormatted}`)
        .then()
        .catch((err) => logger.fatal(err));

      return {
        accepted,
        bounces,
        vacationResponder:
          accepted.length > 0 ? recipient.vacationResponder : false
      };
    } catch (err) {
      // nothing was delivered, so release the claim (see the webhook above)
      this.client.del(key).catch((err) => logger.fatal(err));

      // (an error of ours, e.g. sealing the message, see `isInternalError`)
      const isInternal = !err.isTunnel && isInternalError(err);
      if (isInternal) {
        err.isCodeBug = true;
        logger.fatal(err, { session, resolver: this.resolver });
        if (!err._message) {
          err._message = err.message;
          err.message =
            'An internal server error has occurred, please try again later.';
        }
      } else {
        // (shown to the domain's admins in their logs)
        err.forwardedFor = [recipient.recipient];
        logger.warn(err, { session, resolver: this.resolver });
      }

      if (!err.isTunnel) err.responseCode = getErrorCode(err);
      if (!err.target) err.target = recipient.host;

      bounces.push({
        address: recipient.recipient,
        destination: recipient.to[0],
        host: recipient.host,
        err,
        recipient,
        isInternal
      });

      this.client
        .incr(`mail_rejected:${session.arrivalDateFormatted}`)
        .then()
        .catch((err) => logger.fatal(err));

      //
      // the domain's own mail server refused the message for good, which is
      // treated as any destination doing so; a tunnel that is not connected
      // (or a local server that is down) is never held against the sender
      //
      if (err.isTunnel && err.responseCode >= 500) {
        storeRejection.call(this, key, accepted, bounces);
        await checkBounceForSpam.call(this, bounces[0], headers, session);
      }

      return { accepted, bounces, vacationResponder: false };
    }
  }

  // NOTE: we don't add to mail_accepted nor mail_rejected counters for webhooks
  if (recipient.webhook) {
    try {
      // dkim sign the message
      const unsealed = await signMessage(
        Buffer.concat([headers.build(), body])
      );

      const sealHeaders = await seal(unsealed, session);

      const raw = Buffer.concat([sealHeaders, unsealed]);

      const mail = await simpleParser(raw, {
        Iconv,
        skipHtmlToText: true,
        skipTextLinks: true,
        skipTextToHtml: true,
        skipImageLinks: true,
        maxHtmlLengthToParse: bytes(env.SMTP_MESSAGE_MAX_SIZE)
      });

      //
      // delete `mail.attachments` and `mail.raw` if we detect the
      // user did not want attachments or raw in JSON payload
      // <https://github.com/forwardemail/forwardemail.net/issues/322#issuecomment-2752210518>
      //
      const url = new URLParse(recipient.webhook, (query) =>
        qs.parse(query, { ignoreQueryPrefix: true })
      );

      if (url?.query?.attachments === 'false') delete mail.attachments;
      if (!url?.query?.raw || url?.query?.raw !== 'false')
        mail.raw = raw.toString();

      const webhookBody = JSON.stringify({
        ...mail,
        dkim: session.dkim,
        spf: session.spf,
        arc: session.arc,
        dmarc: session.dmarc,
        bimi: session.bimi,
        // NOTE: we don't add the following (yet)
        // - `session.receivedChain`
        // - `session.spfFromHeader`
        // - `session.signingDomains` (Set)
        // - `session.alignedDKIMResults`
        // - `session.hadAlignedAndPassingDKIM`
        headers: session.headers,
        recipients: Object.keys(recipient.replacements),
        session: {
          recipient: recipient.recipient,
          remoteAddress: session.remoteAddress,
          remotePort: session.remotePort,
          clientHostname:
            session.resolvedClientHostname || session.clientHostname,
          hostNameAppearsAs: session.hostNameAppearsAs,
          sender: session.envelope.mailFrom.address,
          mta: HOSTNAME,
          arrivalDate: session.arrivalDate,
          arrivalTime: session.arrivalTime
        }
      });

      // Block requests to private/internal hosts (SSRF prevention)
      // Uses async DNS resolution to prevent DNS rebinding attacks
      // (bypassed in test mode so tests can use local webhook endpoints)
      {
        const webhookUrl = new URL(
          recipient.webhook
            .replace('HTTP://', 'http://')
            .replace('HTTPS://', 'https://')
        );
        if (
          env.NODE_ENV !== 'test' &&
          (await isPrivateHostResolved(webhookUrl.hostname, this.resolver))
        )
          throw new SMTPError(
            i18n.translateError('INVALID_LOCALHOST_URL', 'en'),
            { ignore_hook: true }
          );
      }

      const startTime = Date.now();
      const response = await retryRequest(
        // dummyproofing
        recipient.webhook
          .replace('HTTP://', 'http://')
          .replace('HTTPS://', 'https://'),
        {
          method: 'POST',
          headers: {
            'User-Agent': USER_AGENT,
            'Content-Type': 'application/json',
            //
            // NOTE: per discussion at <https://github.com/forwardemail/free-email-forwarding/issues/235>
            //       it was requested that we sign webhooks with a signature for payload verification
            //       <https://stackoverflow.com/a/68885281>
            //
            ...(recipient.webhookKey
              ? {
                  'X-Webhook-Signature': crypto
                    .createHmac('sha256', getWebhookSecret(recipient))
                    .update(webhookBody)
                    .digest('hex')
                }
              : {})
          },
          body: webhookBody,
          resolver: this.resolver
        }
      );
      const messageTime = Date.now() - startTime;

      let text = 'OK';
      if (response.statusCode === 200) {
        // (only the start is logged, and the webhook host is not ours)
        text = await readLimitedBody(response.body);
      } else if (
        !response?.signal?.aborted &&
        typeof response?.body?.dump === 'function'
      )
        await response.body.dump();

      //
      // Log webhook delivery with request/response details
      // for debugging and verification purposes
      //
      const messageSize = raw.length;
      // envelopeTime = total time from arrival to delivery completion
      // messageTime = time spent on the actual webhook HTTP request
      const envelopeTime = session.arrivalTime
        ? Date.now() - session.arrivalTime - messageTime
        : 0;
      logger.info('delivered', {
        info: {
          response: text,
          accepted: Object.keys(recipient.replacements),
          // (so the log is only shown to those who may see these aliases)
          forwardedFor: Object.keys(recipient.replacements),
          envelope: {
            from: session.envelope.mailFrom.address,
            to: Object.keys(recipient.replacements)
          },
          envelopeTime,
          messageTime,
          messageSize
        },
        is_webhook: true,
        // Webhook logging details for debugging
        webhook_log: {
          endpoint: retryRequest.hideCredentials(recipient.webhook), // hide credentials if present
          method: 'POST',
          status_code: response.statusCode,
          response_text:
            text.length > 1024 ? text.slice(0, 1024) + '...' : text,
          timestamp: new Date().toISOString()
        },
        ignore_hook: false,
        resolver: this.resolver,
        session
      });

      // (a retry of the message skips this webhook from now on)
      await this.client
        .set(key, '1', 'PX', config.fingerprintTTL)
        .catch((err) => logger.fatal(err));

      // NOTE: we group together recipients based off endpoint
      for (const replacement of Object.keys(recipient.replacements)) {
        if (!accepted.includes(replacement)) accepted.push(replacement);
      }

      return {
        accepted,
        bounces,
        vacationResponder:
          accepted.length > 0 ? recipient.vacationResponder : false
      };
    } catch (err_) {
      // nothing was delivered, so release the claim (otherwise a retry would
      // skip this webhook as if it had already received the message)
      this.client.del(key).catch((err) => logger.fatal(err));

      // delete undici's `body` prop in err object
      // in order to prevent huge payloads in-memory
      delete err_.body;

      // preserve webhook for admins to inspect if user needs help (with any
      // password in it hidden, as `retryRequest` hides it where it keeps it)
      const endpoint = retryRequest.hideCredentials(recipient.webhook);
      err_.webhook = endpoint;
      // (so the log is only shown to those who may see these aliases)
      err_.forwardedFor = Object.keys(recipient.replacements);
      //
      // Add webhook error logging details for debugging
      //
      err_.webhook_log = {
        endpoint, // hide credentials if present
        method: 'POST',
        status_code: err_.statusCode || err_.status || null,
        error_code: err_.code || null,
        error_message: err_.message,
        timestamp: new Date().toISOString()
      };
      logger.error(err_, { session, resolver: this.resolver });

      // (decided before it is given a response code, see `isInternalError`)
      const isInternal = isInternalError(err_);

      // determine if code or status is retryable here and set it as `err._responseCode`
      // TODO: rewrite `err.response` and `err.message` if either/both start with diagnostic code
      err_.responseCode = getErrorCode(err_);

      // preserve original message
      err_.original_message = err_.message;

      // hide the webhook endpoint
      try {
        err_.message = err_.message.replace(
          new RE2(new RegExp(escapeStringRegexp(recipient.webhook), 'gi')),
          'a webhook endpoint'
        );
        // TODO: may need to replace by `value` property (e.g. HTTP -> http)
      } catch (err) {
        // catch in case undici error
        // (e.g. Cannot set property which only has a getter)
        // TODO: we shouldn't call `.replace` on an instance of a ResponseStatusCodeError (?)
        // new undici.errors.ResponseStatusCodeError(...)
        err.orig_error = err_;
        err.isCodeBug = true;
        logger.fatal(err);
      }

      // in case the response had sensitive email user information hide it too
      try {
        err_.message = maskDestinations(err_.message, recipient.replacements);
      } catch (err) {
        // catch in case undici error
        // (e.g. Cannot set property which only has a getter)
        // TODO: we shouldn't call `.replace` on an instance of a ResponseStatusCodeError (?)
        // new undici.errors.ResponseStatusCodeError(...)
        err.orig_error = err_;
        err.isCodeBug = true;
        logger.fatal(err);
      }

      const obj = parseErr(err_);
      // webhook response is helpful for users to debug
      if (obj.response) {
        if (obj.response.text) {
          // ensure the response is not more than 1 KB
          const responseSize = Buffer.byteLength(obj.response.text, 'utf8');
          obj.response =
            responseSize > bytes('1KB')
              ? 'Response byte size exceeds 1 KB'
              : obj.response.text;
        } else delete obj.response;
      }

      for (const address of Object.keys(recipient.replacements)) {
        const err = new Error(err_.message);
        for (const k of Object.keys(obj)) {
          if (k === 'message') continue;
          err[k] = obj[k];
        }

        const statusCode = err_.status || err_.statusCode;
        if (statusCode) {
          //
          // (`status()` throws for a status without a registered name, e.g.
          // 522 from a proxy in front of a webhook that is down, and that
          // error rejected the message for good instead of a retry)
          //
          const name = status.message[statusCode];
          const text =
            name && statusCode !== 500 ? `${name} Error` : name || 'Error';
          err.message = `${statusCode} ${text} for ${address}`;
        } else if (err_.code) {
          // use user-friendly error messages instead of internal error codes
          // (e.g. UND_ERR_CONNECT_TIMEOUT -> Connection Timeout)
          let friendlyMessage;
          switch (err_.code) {
            case 'UND_ERR_CONNECT_TIMEOUT': {
              friendlyMessage = 'Connection Timeout';
              break;
            }

            case 'UND_ERR_HEADERS_TIMEOUT': {
              friendlyMessage = 'Headers Timeout';
              break;
            }

            case 'UND_ERR_BODY_TIMEOUT': {
              friendlyMessage = 'Body Timeout';
              break;
            }

            case 'UND_ERR_SOCKET': {
              friendlyMessage = 'Socket Error';
              break;
            }

            case 'UND_ERR_ABORTED': {
              friendlyMessage = 'Request Aborted';
              break;
            }

            case 'UND_ERR_DESTROYED': {
              friendlyMessage = 'Connection Destroyed';
              break;
            }

            case 'UND_ERR_CLOSED': {
              friendlyMessage = 'Connection Closed';
              break;
            }

            case 'ETIMEDOUT': {
              friendlyMessage = 'Connection Timed Out';
              break;
            }

            case 'ECONNRESET': {
              friendlyMessage = 'Connection Reset';
              break;
            }

            case 'ECONNREFUSED': {
              friendlyMessage = 'Connection Refused';
              break;
            }

            case 'ENOTFOUND': {
              friendlyMessage = 'Host Not Found';
              break;
            }

            case 'ENETUNREACH': {
              friendlyMessage = 'Network Unreachable';
              break;
            }

            case 'EHOSTUNREACH': {
              friendlyMessage = 'Host Unreachable';
              break;
            }

            default: {
              // for other codes, use a generic message
              friendlyMessage = 'Network Error';
            }
          }

          err.message = `${friendlyMessage} for ${address}`;
        } else if (err_.name !== 'SMTPError') {
          // (e.g. an invalid URL, which could name the endpoint)
          err.message = `Webhook Error for ${address}`;
        }

        //
        // The code and bounce category are decided from the webhook's own
        // failure and kept (see `bounceCategory` in `getErrorCode`): the
        // message written here is ours, and read as a reply from a mail
        // server, its HTTP status (e.g. 403 or 404, which reject the message
        // for good) was taken for a temporary 4xx and the sender retried
        //
        err.responseCode = getErrorCode(err_);
        err.bounceCategory = err_.bounceInfo.category;

        err.target = parseHostFromDomainOrAddress(recipient.webhook);

        bounces.push({
          address,
          destination: recipient.webhook,
          err,
          recipient,
          isInternal
        });
      }

      storeRejection.call(this, key, accepted, bounces);
    }

    return {
      accepted,
      bounces,
      vacationResponder:
        accepted.length > 0 ? recipient.vacationResponder : false
    };
  }

  //
  // TODO: check DSN issues (e.g. specify `recipient` field)
  //       <https://www.nodemailer.com/smtp/dsn/>
  //
  // > The DSN MUST be addressed (in both the message header and the
  //   transport envelope) to the return address from the transport envelope
  //   which accompanied the original message for which the DSN was
  //   generated.  (For a message that arrived via SMTP, the envelope return
  //   address appears in the MAIL FROM command.)
  //
  // <https://datatracker.ietf.org/doc/html/rfc3464#:~:text=The%20DSN%20MUST%20be,the%20MAIL%20FROM%20command.)>
  //
  // (from here on, a failure deletes the claim unless it was delivered, see
  // the catch below)
  let isDelivered = false;
  try {
    let from;
    let isSrsFrom = false;
    if (isSANB(session.envelope.mailFrom.address)) {
      if (
        session.envelope.mailFrom.address
          .toLowerCase()
          .endsWith(`@${env.WEB_HOST}`)
      ) {
        from = session.envelope.mailFrom.address;
      } else {
        from = srs.forward(
          checkSRS(session.envelope.mailFrom.address).replace(
            REGEX_SRS1_HASH,
            'SRS1=0000='
          ),
          env.WEB_HOST
        );
        isSrsFrom = true;
      }
    }

    // NOTE: only webhooks use array for `to`, send email uses a string (we convert it)
    if (!_.isArray(recipient.to) || recipient.to.length > 1)
      throw new TypeError('Invalid array of recipients');

    //
    // RFC 6531/6532 downgrade (RFC 5504): convert internationalized domain
    // names in address headers to ACE/Punycode so that receiving MTAs which
    // do not advertise SMTPUTF8 can process the message.  A-labels are
    // always valid per RFC 5321, so this is safe for all servers.
    //
    // The raw line is rewritten, not its decoded value: decoding turned an
    // encoded-word display name into header syntax, so a From of
    // "=?utf-8?B?...?= <attacker@évil.example>" whose display name decodes to
    // "CEO <ceo@bank.example>" became "CEO <ceo@bank.example> <attacker@...>"
    // after we had checked its DMARC (and it was sealed as checked). An
    // encoded word is ASCII already and holds no address to convert.
    //
    for (const line of headers.getList()) {
      if (!IDN_DOWNGRADE_HEADERS.has(line.key)) continue;
      // (the line holds the raw bytes, a non-ASCII domain is raw UTF-8)
      const raw = Buffer.from(line.line, 'binary').toString('utf8');
      // only rewrite if the header contains non-ASCII characters
      if (!/[\u0080-\uFFFF]/.test(raw)) continue;
      // replace domain parts of email addresses with their ACE equivalents
      // (only characters a domain can have: punycode keeps the ASCII ones of
      // what it converts, so a match that ran into a quote, backslash or
      // parenthesis could move where a quoted name or comment ends, and with
      // it which address the header holds)
      const downgraded = raw.replace(
        /(@)([^\s"\\()<>[\],;:@]+)/g,
        (match, at, domain) => {
          try {
            return `${at}${punycode.toASCII(domain)}`;
          } catch {
            return match;
          }
        }
      );
      if (downgraded !== raw) {
        line.line = Buffer.from(downgraded, 'utf8').toString('binary');
        headers.changed = true;
      }
    }

    //
    // X-Forward-Email-Report, so a feedback loop's report of this copy can
    // block its sender for this destination alone (see
    // `helpers/arf-recipient-block.js`), or be learned from (see
    // `helpers/arf-report.js`)
    //
    const reportSender =
      config.arf.recipientBlock || config.arf.learn || config.arf.senderBlock
        ? arfRecipientBlock.getAuthenticatedSender(session)
        : null;
    const report = {
      recipient: recipient.recipient,
      destination: recipient.to[0],
      sender: reportSender,
      dkim: arfRecipientBlock.hasAlignedDkim(session),
      messageId: headers.getFirst('message-id'),
      // (a report of it then counts against no sender for everyone, see
      //  `recordReport` in `helpers/arf-sender-block.js`)
      ours: isFromOurSmtp(session, headers)
    };
    // (a sender its recipient reported is refused below, before the copy is
    //  sealed)
    const isReportBlocked =
      config.arf.recipientBlock &&
      reportSender !== null &&
      // (none when Redis or its checks are slow: the mail is not held up)
      (await withDeadline(
        arfRecipientBlock.isBlocked(this.client, report, this.resolver),
        config.spamScanner.networkTimeout,
        false
      ));
    if (reportSender && !isReportBlocked) {
      const field = arfRecipientBlock.createHeader(report);
      if (field) {
        headers.add(arfRecipientBlock.HEADER, field);
        // (and asks mailbox providers for those reports, RFC 9477)
        handleArfReport.addForwardedFeedbackFields(headers, field);
      }
    }

    //
    // Gmail rejects a message that fails DMARC on its From header, so rewrite it
    // up front instead of sending one that we know will be rejected
    // (other destinations get the rewrite if they reject it for DMARC below)
    //
    let hasFriendlyFrom = false;
    if (
      !isReportBlocked &&
      isTrustedArcDmarcFailure(session) &&
      session.dmarc.policy === 'reject' &&
      (await isGoogleMX(this.resolver, recipient.host))
    ) {
      rewriteFriendlyFrom(headers, session);
      hasFriendlyFrom = true;
    }

    // (as it is sent, see `stuffBareCrDots`)
    const unsealed = isReportBlocked
      ? null
      : stuffBareCrDots(Buffer.concat([headers.build(), body]));
    const sealHeaders = isReportBlocked ? null : await seal(unsealed, session);

    //
    // a sender this alias's forwarding address reported (see
    // `helpers/arf-recipient-block.js`) gets a temporary error for it alone
    //
    if (isReportBlocked)
      throw new SMTPError('Try again later', {
        responseCode: 421,
        // (logged as the block it is, not as a network error for its 421)
        bounceCategory: 'block',
        // (refused here at the recipient's request, see `checkBounceForSpam`,
        //  `getDeliveryOutcome` and `isDestinationIssue`)
        isRecipientBlock: true
      });

    //
    // a reply to an SRS address is only relayed with the reverse delivery it
    // used (e.g. not a retry resolved as already relayed, see `wasRelayed` in
    // `helpers/get-recipients`, whose earlier attempt has since given up its
    // claim on this destination), so it is refused for now and retried
    //
    if (recipient.srs && !hasSrsReverse(session, recipient.srsAddress))
      throw new SMTPError('Try again later', {
        responseCode: 421,
        ignore_hook: true,
        // (refused here, not by the destination, see `checkBounceForSpam`)
        isSrsReverseRetry: true
      });

    let info;
    try {
      // check for abuse (e.g. massive amount of domains forwarding to single email addresses)
      const key = `abuse_check:${revHash(recipient.to[0].toLowerCase())}`;
      const cache = await this.client.get(key);
      let json;
      if (cache) {
        try {
          json = JSON.parse(cache);
          if (
            typeof json !== 'object' ||
            typeof json.domains !== 'object' ||
            !Array.isArray(json.domains) ||
            typeof json.sent !== 'boolean'
          )
            throw new TypeError('JSON invalid');
        } catch (err) {
          logger.fatal(err);
          json = null;
        }
      }

      if (!json) json = { domains: [], sent: false };
      const rootDomain = parseRootDomain(
        parseHostFromDomainOrAddress(recipient.recipient)
      );
      // (the list is only needed until the alert below is sent: it is not
      //  added to after that, so what is read and written here for every
      //  message stays small however many domains forward to the address)
      if (json.sent) json.domains = json.domains.slice(0, 20);
      else if (!json.domains.includes(rootDomain))
        json.domains.push(rootDomain);
      json.email = recipient.to[0].toLowerCase();
      // rudimentary email alert to admins if we detect the count was >= 20
      if (!json.sent && json.domains.length >= 20) {
        json.sent = true;

        // log fatal error email alert to admins
        const err = new TypeError(
          `${recipient.to[0].toLowerCase()} forwarded to from ${
            json.domains.length
          } domains`
        );
        err.isCodeBug = true;
        err.domains = json.domains;
        err.recipient = recipient;
        err.session = session;
        logger.fatal(err);
      }

      await this.client.set(key, safeStringify(json), 'PX', ms('30d'));

      info = await sendEmail({
        session,
        cache: this.cache,
        target: recipient.host,
        port: recipient.port,
        envelope: {
          from,
          to: recipient.to[0],
          requireTLS: session.envelope.requireTLS
        },
        raw: Buffer.concat([sealHeaders, unsealed]),
        resolver: this.resolver,
        client: this.client,
        publicKey: recipient.aliasPublicKey,
        smimeCertificate: recipient.aliasSmimeCertificate,
        hasWkdDisabled: recipient.aliasHasWkdDisabled,
        forwardedFor: recipient.recipient
      });
    } catch (err) {
      //
      // TODO: until we figure out how best to resolve this issue
      //       we've implemented this logic which will retry sending
      //       with a friendly-from rewrite as per our FAQ
      //       <https://github.com/postalsys/mailauth/issues/74>
      //
      // NOTE: this would need rewritten if we keep this and
      //       if we change the `recipient.to[0]` stuff above
      //       because we'd have to support `rejectedErrors` with this
      //
      err.bounceInfo = getBounceInfo(err);

      //
      // if user mailbox is full or if they are receiving mail too quickly
      // then we should back off from retrying by greylisting the session fingerprint
      // (this prevents repeated delivery attempts to the same recipient from the same sender
      // without blocking other senders from delivering to that recipient)
      //
      if (
        err.truthSource &&
        isEmail(recipient.to[0]) &&
        ((err.bounceInfo.action === 'reject' &&
          err.bounceInfo.category === 'capacity' &&
          err.bounceInfo.message &&
          err.bounceInfo.message.toLowerCase() === 'mailbox is full') ||
          (err.bounceInfo.action === 'defer' &&
            err.bounceInfo.category === 'recipient' &&
            err.bounceInfo.message &&
            err.bounceInfo.message.toLowerCase() === 'recipient overloaded'))
      ) {
        this.client
          .set(
            getGreylistKey(session.fingerprint),
            true,
            'PX',
            getBounceGreylistDuration(err.bounceInfo, session.isAllowlisted)
          )
          .then()
          .catch((err) => logger.fatal(err));
        throw err;
      }

      if (
        !hasFriendlyFrom &&
        err.bounceInfo.category === 'dmarc' &&
        ((session.dmarc?.status?.result === 'pass' &&
          (session.isAllowlisted || session.hasSameHostnameAsFrom)) ||
          isTrustedArcDmarcFailure(session))
      ) {
        // TODO: disabled until we use MongoDB for this
        // notify common system administrator usernames of this issue
        // sendSysAdminEmail
        //   .call(this, 'dmarc-issue', err, session, headers)
        //   .then()
        //   .catch((err) => logger.fatal(err));

        rewriteFriendlyFrom(headers, session);

        const unsealed = stuffBareCrDots(
          Buffer.concat([headers.build(), body])
        );
        const sealHeaders = await seal(unsealed, session);

        // retry sending the email
        try {
          info = await sendEmail({
            session,
            cache: this.cache,
            target: recipient.host,
            port: recipient.port,
            envelope: {
              from,
              to: recipient.to[0],
              requireTLS: session.envelope.requireTLS
            },
            raw: Buffer.concat([sealHeaders, unsealed]),
            resolver: this.resolver,
            client: this.client,
            publicKey: recipient.aliasPublicKey,
            smimeCertificate: recipient.aliasSmimeCertificate,
            hasWkdDisabled: recipient.aliasHasWkdDisabled,
            forwardedFor: recipient.recipient
          });
        } catch (err) {
          err.bounceInfo = getBounceInfo(err);
          // alert admins of the issue
          if (err.bounceInfo.category === 'dmarc') {
            if (!session.isAllowlisted && !session.hasSameHostnameAsFrom)
              err.message = `No Friendly-From Rewrite: ${err.message}`;
            err.isCodeBug = true;
            err.session = session;
            logger.fatal(err);
          }

          // throw original error
          throw err;
        }
      } else {
        // alert admins if the up-front friendly-from rewrite was not enough
        if (hasFriendlyFrom && err.bounceInfo.category === 'dmarc') {
          err.isCodeBug = true;
          err.session = session;
          logger.fatal(err);
        }

        throw err;
      }
    }

    logger.info('sent email', {
      info,
      session
    });

    if (info.accepted && info.accepted.length > 0) {
      // (a retry of the message skips this destination from now on)
      isDelivered = true;
      await this.client
        .set(key, '1', 'PX', config.fingerprintTTL)
        .catch((err) => logger.fatal(err));

      // (a reply relayed to an SRS address spends its reverse delivery)
      if (recipient.srs) spendSrsReverse(session, recipient.srsAddress);

      // allow a few replies (e.g. a delay notice, a bounce, or an auto-reply)
      // to the SRS address from a destination that accepted the message,
      // once however often the message is retried (one that refused it was
      // answered here, see `helpers/srs-reverse`)
      if (isSrsFrom)
        await grantSrsReverseOnce(
          this.client,
          from,
          key,
          config.srsReverseRepliesPerDestination
        );

      // add the masked recipient to the final accepted array
      // (we don't want to reveal forwarding config to client SMTP servers)
      for (const replacement of Object.keys(recipient.replacements)) {
        if (!accepted.includes(replacement)) accepted.push(replacement);
      }

      for (const a of info.accepted) {
        //
        // check to see if we sent an email to the same address it was coming from
        // (and if so, then send a self test email to notify sender it won't show up twice)
        //

        //
        // get normalized form without `+` symbol (in case someone tries test+something@gmail.com)
        //
        const domainName = parseHostFromDomainOrAddress(a);
        const rootDomain = parseRootDomain(domainName);
        const normal = `${parseUsername(a)}@${domainName}`;
        const isRestricted = config.restrictedDomains.some(
          (ext) =>
            rootDomain === ext ||
            rootDomain.endsWith(`.${ext}`) ||
            rootDomain === `nic.${ext}`
        );
        // TODO: other enterprise customers, e.g. linux foundation
        if (
          !isRestricted &&
          !Object.keys(config.ubuntuTeamMapping).includes(rootDomain) &&
          !config.ignoredSelfTestDomains.has(rootDomain) &&
          isSANB(session.envelope.mailFrom.address) &&
          normal === checkSRS(session.envelope.mailFrom.address).toLowerCase()
        ) {
          // NOTE: instead of using /v1/self-test endpoint we do this in real-time
          SelfTests.exists({
            email: normal
          })
            .then(async (exists) => {
              if (exists) return;
              try {
                await SelfTests.create({ email: normal });
                const user = await Users.findOne({ email: normal })
                  .lean()
                  .exec();
                const locale = user
                  ? user[config.lastLocaleField]
                  : i18n.config.defaultLocale;
                const locals = { locale };
                if (user) locals.user = user;

                // TODO: use Emails.queue
                await emailHelper({
                  template: 'self-test',
                  message: { to: normal },
                  locals
                });
              } catch (err) {
                logger.fatal(err);
              }
            })
            .catch((err) => logger.fatal(err));
        }
      }

      // accepted counter
      this.client
        .incrby(
          `mail_accepted:${session.arrivalDateFormatted}`,
          info.accepted.length
        )
        .then()
        .catch((err) => logger.fatal(err));
    }

    // nothing was accepted, so release the claim (otherwise a retry would
    // skip this destination as if it had already received the message)
    if (!info.accepted || info.accepted.length === 0)
      this.client.del(key).catch((err) => logger.fatal(err));

    if (info.rejectedErrors && info.rejectedErrors.length > 0) {
      for (const err of info.rejectedErrors) {
        logger.warn(err, {
          session
        });

        // mask the destination in the message sent to the sender
        maskForwardingError(err, recipient);

        if (!err.target) err.target = recipient.host;

        bounces.push({
          address: recipient.recipient,
          destination: recipient.to[0],
          host: recipient.host,
          err,
          recipient
        });
      }

      // rejected counter
      this.client
        .incrby(
          `mail_rejected:${session.arrivalDateFormatted}`,
          info.rejectedErrors.length
        )
        .then()
        .catch((err) => logger.fatal(err));
    }
  } catch (err) {
    // Release the fingerprint claim so the sender can retry delivery.
    // Without this, a transient failure would permanently block
    // re-delivery for the duration of fingerprintTTL.
    if (!isDelivered) this.client.del(key).catch((err) => logger.fatal(err));

    //
    // an error on our side (e.g. signing the message) is temporary (see
    // `getErrorCode`), retried for longer than other failures (see
    // `isInternalError`), and its details are for us and not the sender (as
    // in `refineAndLogError`)
    //
    const isInternal = isInternalError(err);
    if (isInternal) {
      // (and it is not held against the sender, see `checkBounceForSpam`)
      err.isCodeBug = true;
      logger.fatal(err, { session, resolver: this.resolver });
    }

    if (isInternal && !err._message) {
      err._message = err.message;
      err.message =
        'An internal server error has occurred, please try again later.';
    }

    // mask the destination in the message sent to the sender
    maskForwardingError(err, recipient);

    if (!err.target) err.target = recipient.host;

    bounces.push({
      address: recipient.recipient,
      destination: recipient.webhook || recipient.to[0],
      host: recipient.host,
      err,
      recipient,
      isInternal
    });

    // rejected counter
    this.client
      .incr(`mail_rejected:${session.arrivalDateFormatted}`)
      .then()
      .catch((err) => logger.fatal(err));
  }

  if (!isDelivered) storeRejection.call(this, key, accepted, bounces);

  //
  // NOTE: here is where we denylist and greylist in real-time
  //       in order to prevent spammers from sending to bulk RCPT TO
  //       (this is the reason why we use pMapSeries instead of pMap)
  //
  await pMap(
    bounces,
    (bounce) => checkBounceForSpam.call(this, bounce, headers, session),
    {
      concurrency: config.concurrency
    }
  );

  return {
    accepted,
    bounces,
    vacationResponder: accepted.length > 0 ? recipient.vacationResponder : false
  };
}

//
// TODO: all counters should be reflected in new deliverability dashboard for users
//

function updateMXHeaders(headers, session) {
  // (only our MX servers add it, to each copy they forward, see `forward`)
  headers.remove('x-forward-email-report');
  //
  // X-Forward-Email-ID names a message our SMTP servers sent (see
  // `helpers/process-email.js`), which an abuse report about it counts
  // against (see `helpers/arf-report.js`): only kept on mail from our own
  // servers (by forward-confirmed reverse DNS), so a sender cannot name a
  // message someone else sent
  //
  const removed = new Set(['x-forward-email-report', 'x-forward-email-sender']);
  if (session.resolvedRootClientHostname !== env.WEB_HOST) {
    headers.remove('x-forward-email-id');
    removed.add('x-forward-email-id');
  }

  // (and from the header objects webhooks and logs get, by name as mailsplit
  //  reads it, without white space around it)
  for (const object of [session.headers, session.repeatedHeaders])
    if (object && typeof object === 'object')
      for (const key of Object.keys(object))
        if (removed.has(key.trim().toLowerCase())) delete object[key];
  headers.remove('x-forward-email-sender');
  const senderHeader = [];
  if (
    isSANB(session.envelope.mailFrom.address) &&
    isEmail(session.envelope.mailFrom.address)
  )
    senderHeader.push(
      punycode.toASCII(checkSRS(session.envelope.mailFrom.address))
    );
  if (session.resolvedClientHostname)
    senderHeader.push(session.resolvedClientHostname);
  senderHeader.push(session.remoteAddress);
  headers.add(
    'X-Forward-Email-Sender',
    `rfc822; ${senderHeader.join(', ')}`
    // headers.lines.length
  );
  if (config.env !== 'production') {
    headers.remove('x-forward-email-session-id');
    headers.add('X-Forward-Email-Session-ID', session.id); // , headers.lines.length);
  }

  //
  // NOTE: as a test of ARC with truth sources we're disabling this as we have a catch in sendEmail forn ow
  //
  /*
  //
  // perform a friendly-from rewrite if necessary using mailauth data
  // (basically if no aligned DKIM and if strict DMARC we can assume it's relying on SPF)
  // <https://github.com/postalsys/mailauth/issues/74>
  //
  if (
    session.dmarc?.status?.result === 'pass' &&
    !session.hadAlignedAndPassingDKIM &&
    (session.isAllowlisted || session.hasSameHostnameAsFrom)
  ) {
    session.rewriteFriendlyFrom = true;
    // TODO: disabled until we use MongoDB for this
    // const err = new TypeError(
    //   `DMARC passing only via SPF and therefore will break when forwarded since DKIM signature is not aligned with "From" header domain of ${
    //     session.dmarc?.status?.header?.d || session.originalFromAddressDomain
    //   }.`
    // );
    // err.truthSource = env.WEB_HOST;
    // notify common system administrator usernames of this issue
    // sendSysAdminEmail
    //   .call(this, 'dmarc-issue', err, session, headers)
    //   .then()
    //   .catch((err) => logger.fatal(err));

    headers.update(
      'From',
      `"${session.originalFromAddress}" <${config.friendlyFromEmail}>`
    );
    headers.add('X-Original-From', session.originalFromAddress);
    //
    // if there was an original reply-to on the email
    // then we don't want to modify it of course
    //
    // <https://github.com/andris9/mailsplit/issues/21>
    if (!getHeaders(headers, 'reply-to'))
      headers.update('Reply-To', session.originalFromAddress);
  }
  */
}

//
// The instances ("i=") of the newest ARC sets of a message whose seals name
// our signing domain, with no set of another domain after them: ours, if the
// chain passes (see `isOwnArcChain`).  None when a seal cannot be read in one
// way only (no instance, two with the same, or more than one "d=" tag, of
// which mailauth reads the last).
//
function getOwnArcInstances(headers) {
  const ours = new Set();
  const domain = config.signatureData.signingDomain?.toLowerCase();
  const seals = headers.getDecoded('arc-seal').map((hdr) => ({
    instance: Number(/^\s*i\s*=\s*(\d+)\s*;/i.exec(hdr.value)?.[1]),
    domains: [...hdr.value.matchAll(/(?:^|;)\s*d\s*=\s*([^;\s]*)/gi)].map(
      (match) => match[1].toLowerCase()
    ),
    // (anything quoted could hold what reads as a tag)
    quoted: hdr.value.includes('"')
  }));
  if (
    !domain ||
    seals.length === 0 ||
    seals.some(
      (seal) => !seal.instance || seal.domains.length !== 1 || seal.quoted
    ) ||
    new Set(seals.map((seal) => seal.instance)).size !== seals.length
  )
    return ours;
  for (const seal of seals.sort((a, b) => b.instance - a.instance)) {
    if (seal.domains[0] !== domain) break;
    ours.add(seal.instance);
  }

  return ours;
}

//
// Whether the ARC chain mailauth verified passed, with the seals of
// `instances` (see `getOwnArcInstances`) of our signing domain as mailauth
// read them: every seal of a chain that passes was made with the key of the
// domain it names, and the newest set's signature is of this message
//
function isOwnArcChain(arc, instances) {
  if (arc?.status?.result !== 'pass' || !Array.isArray(arc.chain)) return false;
  const domain = config.signatureData.signingDomain?.toLowerCase();
  const found = new Set();
  for (const link of arc.chain) {
    const instance = Number(link?.i);
    if (!instances.has(instance)) continue;
    if (
      String(link?.['arc-seal']?.parsed?.d?.value || '').toLowerCase() !==
      domain
    )
      return false;
    found.add(instance);
  }

  return found.size === instances.size;
}

//
// Removes the Authentication-Results and ARC-Authentication-Results headers
// that carry our own authserv-id (see `onDataMX`), but for the
// ARC-Authentication-Results of the instances `keepArcInstances`
//
function stripOwnResults(headers, keepArcInstances) {
  const dominated = `.${env.WEB_HOST}`; // e.g. ".forwardemail.net"
  for (const name of ['authentication-results', 'arc-authentication-results']) {
    const existing = headers.getDecoded(name);
    if (existing.length === 0) continue;
    // Collect values that do NOT belong to us (to re-add after removal)
    const keep = [];
    for (const hdr of existing) {
      // ARC-Authentication-Results: "i=N; authserv-id; ..."
      // Authentication-Results: "authserv-id; ..."
      const value = hdr.value.trim();
      // Extract the authserv-id token (after optional "i=N;" prefix)
      const m = value.match(/^(?:i\s*=\s*(\d+)\s*;\s*)?([^;\s]+)/i);
      if (!m) {
        keep.push(hdr);
        continue;
      }

      const authservId = m[2].toLowerCase();
      // Match exact HOSTNAME, WEB_HOST itself, or any subdomain of WEB_HOST
      // (clients such as the webmail trust "forwardemail.net" as ours, so a
      // sender must not be able to write one either)
      if (
        (authservId === HOSTNAME.toLowerCase() ||
          authservId === env.WEB_HOST.toLowerCase() ||
          authservId.endsWith(dominated)) &&
        !(
          name === 'arc-authentication-results' &&
          keepArcInstances.has(Number(m[1])) &&
          // (with no second instance tag, of which mailauth reads the last:
          //  "i=1; ...; i=0" is no part of the chain it verified)
          value.split(';').filter((tag) => /^\s*i\s*=/i.test(tag)).length === 1
        )
      ) {
        // Forged header — strip it
        continue;
      }

      keep.push(hdr);
    }

    // Only mutate if we actually stripped something
    if (keep.length < existing.length) {
      headers.remove(name);
      for (const hdr of keep) {
        headers.add(hdr.key, hdr.value);
      }
    }
  }
}

//
// How long each stage of a message took, logged for a message that took
// `config.mxSlowMessage` or longer from its data to its answer (see
// `onDataMX`): which stage held it up is then read from the log, e.g. the
// lookups of its sender or recipients (DNS, MongoDB, Redis), the wait for
// its scan, or its delivery.
//
function mark(session, stage) {
  const timing = session.mxTiming;
  if (!timing) return;
  const now = Date.now();
  timing.stages[stage] = (timing.stages[stage] || 0) + now - timing.last;
  timing.last = now;
}

async function onDataMX(session, headers, body) {
  const started = Date.now();
  session.mxTiming = { last: started, stages: {} };
  try {
    return await handleData.call(this, session, headers, body);
  } finally {
    const total = Date.now() - started;
    if (total >= config.mxSlowMessage) {
      mark(session, 'rest');
      logger.warn('[MX_TIMING] slow message', {
        total_ms: total,
        stages: session.mxTiming.stages,
        size: body.length,
        recipients: session.envelope?.rcptTo?.length,
        client: session.resolvedClientHostname || session.remoteAddress,
        ignore_hook: true
      });
    }
  }
}

async function handleData(session, headers, body) {
  //
  // RFC 8601 Section 5: Strip forged Authentication-Results and
  // ARC-Authentication-Results headers carrying our own authserv-id.
  // A border MTA MUST delete any discovered instance of these headers
  // that bears its own authserv-id before adding its own, to prevent
  // an unauthenticated sender from injecting a spoofed verdict.
  //
  // (but for the results of the newest ARC sets when their seals name our
  //  signing domain: a message our servers sent on to an address of ours
  //  has our own sets, and without their results the chain failed, was
  //  sealed once more as "i=1; cv=fail" and counted against the message.
  //  They are kept only once the chain has passed, see below: then our key
  //  made those seals, and the newest set's signature is of this message)
  //
  const ownArcInstances = getOwnArcInstances(headers);
  stripOwnResults(headers, ownArcInstances);

  //
  // RFC 8689 Section 5: Parse TLS-Required header
  //
  const raw = Buffer.concat([headers.build(), body]);
  const { tlsOptional } = parseTLSRequiredHeader(raw);
  if (tlsOptional) {
    session.tlsOptional = true;
  }

  // TODO: possibly store a counter here too for arbitrary blocks by day
  // arbitrary spam checks
  // (this throws an error if any arbitrary checks were detected)
  // (this relies on `isAuthenticatedMessage` to populate `session.spf` etc)
  let shouldRejectUnauthenticatedGmail = false;
  const [silentBanned] = await Promise.all([
    (async () => {
      //
      // check message against DKIM, SPF, DMARC
      // (this populates `session.spf`, `session.dmarc`, etc)
      // (it returns the Gmail-specific local-policy result after standard
      //  sender-published authentication policy checks have completed)
      //
      shouldRejectUnauthenticatedGmail = await isAuthenticatedMessage(
        headers,
        body,
        session,
        this.resolver
      );

      // (results under our name in an ARC chain that did not pass are not
      //  ours for sure: the chain has failed, with or without them; nor are
      //  they unless the seals mailauth verified, as it read them, are the
      //  ones found above)
      if (
        ownArcInstances.size > 0 &&
        !isOwnArcChain(session.arc, ownArcInstances)
      )
        stripOwnResults(headers, new Set());

      isArbitrary(session, headers); // , body.toString());

      // if there were DKIM signing domains then check them
      // against the silent ban and denylists
      let silentBanned = false;
      if (session.signingDomains.size > 0) {
        for (const signingDomain of session.signingDomains) {
          silentBanned = await isSilentBanned(
            signingDomain,
            this.client,
            this.resolver
          );
          if (silentBanned) break; // break early
          try {
            await isDenylisted(signingDomain, this.client, this.resolver);
          } catch (err) {
            // store a counter
            if (err instanceof DenylistError)
              this.client
                .incr(`denylist_prevented:${session.arrivalDateFormatted}`)
                .then()
                .catch((err) => logger.fatal(err));
            throw err;
          }
        }
      }

      return silentBanned;
    })(),
    //
    // determine if we should check against backscatterer list
    // (only if blank, mailer-daemon@, postmaster@, or another standard)
    // (and if not allowlisted)
    // <https://unix.stackexchange.com/q/65013>
    // <http://www.backscatterer.org/?target=usage>
    //
    (async () => {
      if (!session.isAllowlisted) {
        let checkBackscatterer = false;
        // check against MAIL FROM
        if (
          isSANB(session.envelope.mailFrom.address) &&
          isEmail(session.envelope.mailFrom.address)
        ) {
          const username = parseUsername(
            checkSRS(session.envelope.mailFrom.address)
          );
          if (config.POSTMASTER_USERNAMES.has(username))
            checkBackscatterer = true;
        } else {
          // MAIL FROM was <> (empty)
          checkBackscatterer = true;
        }

        // check against From header
        if (!checkBackscatterer) {
          const username = parseUsername(checkSRS(session.originalFromAddress));
          if (config.POSTMASTER_USERNAMES.has(username))
            checkBackscatterer = true;
        }

        // check against backscatterer list
        // (it will throw a DenylistError if so)
        if (checkBackscatterer) {
          try {
            await isBackscatterer(
              session.remoteAddress,
              this.client,
              this.resolver
            );
          } catch (err) {
            // store a counter
            if (err instanceof DenylistError)
              this.client
                .incr(`backscatter_prevented:${session.arrivalDateFormatted}`)
                .then()
                .catch((err) => logger.fatal(err));
            throw err;
          }
        }
      }
    })(),
    //
    // NOTE: here is where we check against denylist
    //       (we simply check if any of the `session.attributes` were denylisted)
    //       (this includes added RCPT TO values as parsed in `helpers/on-data.js`)
    //       (it will throw a DenylistError if so)
    //
    (async () => {
      try {
        await isDenylisted(session.attributes, this.client, this.resolver);
      } catch (err) {
        // store a counter
        if (err instanceof DenylistError)
          this.client
            .incr(`denylist_prevented:${session.arrivalDateFormatted}`)
            .then()
            .catch((err) => logger.fatal(err));
        throw err;
      }
    })(),
    // only let this message retry for up to 5 days
    // (this throws an error if it exceeds duration)
    hasFingerprintExpired(session, this.client),
    // TODO: possibly store a counter here too for greylisting by day
    // check if the message needs to be greylisted
    // (this throws an error if so)
    isGreylisted(session, this.client)
  ]);

  // return early if it was silent banned
  if (silentBanned) return;

  //
  // an abuse report (ARF) from a mailbox provider's feedback loop to our
  // abuse address alone is read and acted on here, and not delivered (any
  // other mail to it, and a report that cannot be read, is delivered)
  //
  mark(session, 'authentication');
  if (await handleArfReport.call(this, session, headers, raw)) return;
  mark(session, 'report');

  //
  // the recipients of a sender one of our accounts reported are counted: a
  // sender several accounts report, of those their mail reaches, is put on
  // the denylist for a while (see `helpers/arf-sender-block.js`; not waited
  // for when Redis is slow)
  //
  await withDeadline(
    arfSenderBlock.countRecipients(this.client, session),
    config.spamScanner.networkTimeout,
    null
  );
  mark(session, 'sender_count');

  //
  // A fully authenticated custom domain message that Microsoft's outbound
  // filter flagged with only a generic spam verdict was exempted in
  // `isArbitrary`; cap how many distinct recipients a sender can reach per
  // day through this exemption (since a compromised mailbox typically fans
  // out to many recipients), which throws a 421 error if exceeded
  //
  if (session.isMicrosoftOutboundSpamExempt) {
    try {
      await checkMicrosoftOutboundSpamExemptLimit(session, this.client);
    } catch (err) {
      if (err.responseCode === 421)
        this.client
          .incr(
            `microsoft_outbound_spam_exempt_limited:${session.arrivalDateFormatted}`
          )
          .then()
          .catch((err) => logger.fatal(err));
      throw err;
    }

    this.client
      .incr(`microsoft_outbound_spam_exempted:${session.arrivalDateFormatted}`)
      .then()
      .catch((err) => logger.fatal(err));

    logger.warn(
      'Microsoft outbound spam verdict exempted for fully authenticated custom domain sender',
      { session }
    );
  }

  // The individual traits below occur in legitimate messages. Reject only
  // unauthenticated blind PHP-origin mail after mailauth has populated trusted
  // authentication results, and never apply it to allowlisted senders.
  if (isHighConfidencePhpHostingSpam(headers, session)) {
    this.client
      .incr(`php_hosting_spam_prevented:${session.arrivalDateFormatted}`)
      .then()
      .catch((err) => logger.fatal(err));

    throw new SMTPError(
      'The email sent matches a high-confidence spam pattern',
      {
        responseCode: 550
      }
    );
  }

  //
  // Reject unauthenticated mail injected with a legacy HELO greeting straight
  // from a cloud/hosting address that still has the provider's generated
  // reverse DNS (e.g. *.bc.googleusercontent.com) while impersonating an
  // unrelated From domain. The provider's root domain is typically on the
  // popularity-based allowlist, which is why this must run regardless of
  // `session.isAllowlisted`.
  //
  if (isHighConfidenceGenericRdnsSpam(session)) {
    //
    // The allowlist match recorded by `on-connect` for such a host is the
    // provider's shared root domain, which shadows an explicit Redis allowlist
    // entry (e.g. added by an admin) for the address itself or for its exact
    // hostname, so honor those here before rejecting.
    //
    const keys = [`allowlist:${session.remoteAddress}`];
    if (isFQDN(session.resolvedClientHostname))
      keys.push(`allowlist:${session.resolvedClientHostname}`);
    const results = await this.client.mget(keys);

    if (!results.some((result) => boolean(result))) {
      // NOTE: a temporary rejection is used (rather than 550) so that a
      //       legitimate sender's MTA keeps retrying and is delivered
      //       normally if this rule ever has to be rolled back
      const err = new SMTPError(
        'The email sent has no passing authentication aligned with the From address (SPF, DKIM, or DMARC) and was sent using a legacy HELO greeting from a host with a generic (provider-generated) reverse DNS hostname; configure SPF or DKIM for your sending domain and a custom PTR record for your mail server',
        {
          responseCode: 421,
          bounceCategory: 'spam'
        }
      );

      //
      // in monitor-only mode (`GENERIC_RDNS_SPAM_MONITOR_ONLY=true`) the match
      // is logged with the full session and counted, but the message continues
      // through the normal path
      //
      if (config.genericRdnsSpamMonitorOnly) {
        this.client
          .incr(`generic_rdns_spam_monitored:${session.arrivalDateFormatted}`)
          .then()
          .catch((err) => logger.fatal(err));

        logger.warn(err, { session });
      } else {
        this.client
          .incr(`generic_rdns_spam_prevented:${session.arrivalDateFormatted}`)
          .then()
          .catch((err) => logger.fatal(err));

        throw err;
      }
    }
  }

  //
  // Reject unauthenticated mail from an address without forward-confirmed
  // reverse DNS when the sending domain's own SPF does not authorize it and the
  // HELO name cannot be checked either.
  //
  const isUnconfirmedRdnsSpam = await isHighConfidenceUnconfirmedRdnsSpam(
    session,
    this.resolver
  );
  if (isUnconfirmedRdnsSpam) {
    // NOTE: a temporary rejection (rather than 550) so that a legitimate
    //       sender's MTA keeps retrying if this rule ever has to be rolled back
    const err = new SMTPError(
      'The email sent has no passing authentication aligned with the From address (DKIM or DMARC), the SPF record of the sending domain does not authorize this server, and this server has neither a reverse DNS (PTR) record nor a HELO hostname that resolves back to its address; configure SPF or DKIM for your sending domain and a matching PTR record for your mail server',
      { responseCode: 421, bounceCategory: 'spam' }
    );

    if (config.unconfirmedRdnsSpamMonitorOnly) {
      this.client
        .incr(`unconfirmed_rdns_spam_monitored:${session.arrivalDateFormatted}`)
        .then()
        .catch((err) => logger.fatal(err));

      logger.warn(err, { session });
    } else {
      this.client
        .incr(`unconfirmed_rdns_spam_prevented:${session.arrivalDateFormatted}`)
        .then()
        .catch((err) => logger.fatal(err));

      throw err;
    }
  }

  //
  // Defer mail from an address without forward-confirmed reverse DNS,
  // whatever its authentication (in monitor-only mode unless
  // `MISSING_RDNS_MONITOR_ONLY=false`; not what the rule above matched in
  // its monitor mode, which it logged and counted).
  //
  if (
    !isUnconfirmedRdnsSpam &&
    isHighConfidenceUnconfirmedRdnsSpam.isMissingRdnsMail(session)
  ) {
    // NOTE: a temporary rejection (rather than 550) so that a legitimate
    //       sender's MTA keeps retrying once its reverse DNS is set up
    const err = new SMTPError(
      'The server that sent this email has no reverse DNS (PTR) record that resolves back to its address; configure a PTR record for your mail server whose hostname resolves to the same address',
      { responseCode: 421, bounceCategory: 'spam' }
    );

    if (config.missingRdnsMonitorOnly) {
      this.client
        .incr(`missing_rdns_monitored:${session.arrivalDateFormatted}`)
        .then()
        .catch((err) => logger.fatal(err));

      logger.warn(err, { session });
    } else {
      this.client
        .incr(`missing_rdns_prevented:${session.arrivalDateFormatted}`)
        .then()
        .catch((err) => logger.fatal(err));

      throw err;
    }
  }

  //
  // Reject unauthenticated mail that the root user of a server submitted on
  // that server, delivered straight to us under an unrelated From domain
  // that publishes no SPF record.
  //
  if (isHighConfidenceRootScriptSpam(headers, session)) {
    // NOTE: a temporary rejection (rather than 550) so that a legitimate
    //       sender's MTA keeps retrying if this rule ever has to be rolled back
    const err = new SMTPError(
      'The email sent has no passing SPF or DKIM authentication, was submitted by the root user of the sending server, and its From domain is unrelated to that server and publishes no SPF record; send it as the server itself, or configure SPF or DKIM for the From domain',
      { responseCode: 421, bounceCategory: 'spam' }
    );

    if (config.rootScriptSpamMonitorOnly) {
      this.client
        .incr(`root_script_spam_monitored:${session.arrivalDateFormatted}`)
        .then()
        .catch((err) => logger.fatal(err));

      logger.warn(err, { session });
    } else {
      this.client
        .incr(`root_script_spam_prevented:${session.arrivalDateFormatted}`)
        .then()
        .catch((err) => logger.fatal(err));

      throw err;
    }
  }

  //
  // NOTE: the per-domain Spam Scanner settings (adult content, phishing,
  //       executables and viruses, see `helpers/get-settings.js`) are not
  //       applied yet (see the TODO below)
  //

  // add X-* headers (e.g. version + report-to)
  updateHeaders(headers, session);

  // additional headers to add specifically for MX
  // (this also does a friendly-from rewrite if necessary)
  updateMXHeaders(headers, session);

  //
  // Process DMARC reports if this email is sent to a DMARC report address
  // (e.g., dmarc-{domainId}@forwardemail.net)
  //
  if (hasDmarcReportRecipient(session)) {
    try {
      // Pass Redis client for rate limiting
      const dmarcReport = await processDmarcReport(
        session,
        raw,
        this.resolver,
        this.client
      );
      if (dmarcReport) {
        if (dmarcReport.rejected) {
          logger.warn('DMARC report rejected during content validation', {
            reason: dmarcReport.reason,
            session,
            resolver: this.resolver
          });
        } else {
          logger.debug('DMARC report processed successfully', {
            domainId: dmarcReport.domain_id,
            domainName: dmarcReport.domain_name,
            reportId: dmarcReport.report_metadata?.report_id,
            session,
            resolver: this.resolver
          });
        }

        // The DMARC recipient is reserved for aggregate reports. Whether it
        // was persisted or rejected as unsafe, never forward it as regular
        // user mail.
        return;
      }
    } catch (err) {
      logger.error('Failed to process DMARC report', {
        err,
        session,
        resolver: this.resolver
      });
      // Continue with normal processing if DMARC report parsing fails
    }
  }

  //
  // Spam Scanner (see `helpers/spam-scanner.js`): it adds X-Spam-Scanner-*
  // headers, and in monitor mode only logs what it would mark as spam; out of
  // it, spam is filed in the spam folder of IMAP mailboxes, and a message at
  // the reject threshold is deferred (421, see below), never rejected.  It
  // runs while the recipients are looked up, scans the message as it was
  // received, and an error or a timeout resolves to null (delivered as is).
  //
  // (stopped when the message is rejected, or goes nowhere, before then)
  // (not mail only to our abuse address, or our own signed mail to our own
  //  addresses, see `shouldScanInbound`, nor a message already to be
  //  rejected for Gmail's authentication policy below; and only
  //  SPAM_SCANNER_MX_PERCENT of the rest, picked at random, see
  //  `isSampledInbound`)
  const spamScanAbort = new AbortController();
  const spamScanning =
    !shouldRejectUnauthenticatedGmail &&
    spamScanner.shouldScanInbound(session) &&
    spamScanner.isSampledInbound();
  //
  // (out of monitor mode, link hosts are also looked up for adult content
  //  when the domain of a recipient blocks it, see `isBlockedInbound`
  //  below: by its settings as `getRecipients` caches them, so the scan
  //  starts at once, without waiting for DNS or the database; a domain
  //  not cached yet has them looked up too, and each recipient is blocked
  //  only by its own domain's settings all the same)
  //
  const settings =
    spamScanning && spamScanner.isEnforcing()
      ? await Promise.all(
          _.uniq(
            session.envelope.rcptTo.map((rcpt) =>
              parseHostFromDomainOrAddress(rcpt.address)
            )
          ).map((domain) =>
            this.client
              .get(`v1_settings:${domain}`)
              .then((value) => (value ? JSON.parse(value) : null))
              .catch(() => null)
          )
        )
      : [];
  const adult = settings.some(
    (body) => !body || getRecipients.protectionOfSettings(body).adult
  );
  const spamScanPromise = spamScanning
    ? spamScanner.scan(raw, {
        session,
        direction: 'inbound',
        // (where it was scanned, as `submitted` and `sending` are for
        //  outbound mail)
        stage: 'received',
        client: this.client,
        resolver: this.resolver,
        signal: spamScanAbort.signal,
        ...(adult ? { protection: { adult: true } } : {})
      })
    : Promise.resolve(null);

  // this is the core logic that determines where to forward and deliver emails to
  // (each recipient domain's Spam Scanner settings are applied to the scan
  //  once it is awaited below, see `isBlockedInbound`)
  mark(session, 'checks');
  const data = await getRecipients.call(this, session).catch((err) => {
    spamScanAbort.abort();
    throw err;
  });
  mark(session, 'recipients');

  // Recipient resolution stores domain-custom policy failures as bounces so a
  // multi-recipient message can still reach non-blocked destinations.  When an
  // SMTP rejection is required, however, an explicit domain denylist must take
  // precedence over Gmail's authentication-specific local policy; otherwise a
  // domain admin loses the intended denylist reason and observability.
  // (otherwise the bounce is that recipient's alone, see `getDeliveryOutcome`)
  const denylistBounce =
    shouldRejectUnauthenticatedGmail &&
    data?.bounces?.find(({ err }) => err instanceof DenylistError);
  if (denylistBounce) {
    spamScanAbort.abort();
    throw denylistBounce.err;
  }

  // Do not preempt recipient policy evaluation with the Gmail-only local
  // policy.  It is enforced only after no explicit domain denylist rejected
  // the transaction and before any message delivery occurs.
  if (shouldRejectUnauthenticatedGmail) {
    spamScanAbort.abort();
    throw new SMTPError(
      'The email sent has no passing authentication aligned with the From address (SPF, DKIM, or DMARC). Please configure email authentication for your sending domain.',
      {
        responseCode:
          session.spf.status.result === 'temperror' ||
          session.spfFromHeader.status.result === 'temperror'
            ? 421
            : 550
      }
    );
  }

  // refuse forwarding of replayed Google mail (see `helpers/refuse-google-replay`)
  // (an error of ours here, e.g. Redis or MongoDB, never holds up mail)
  try {
    await refuseGoogleReplay.call(this, session, headers, data);
  } catch (err) {
    logger.fatal(err, { session });
  }

  // return early if necessary (e.g. all recipients were silent banned)
  if (
    !data ||
    (data.bounces.length === 0 &&
      data.normalized.length === 0 &&
      data.imap.length === 0)
  ) {
    logger.debug('returning early', { session, resolver: this.resolver });
    spamScanAbort.abort();
    return;
  }

  //
  // a sender that writes to many addresses no one has, which a catch-all
  // sends on, is put on the denylist for a while (see `countTraps` in
  // `helpers/arf-sender-block.js`; not waited for when Redis is slow)
  //
  await withDeadline(
    arfSenderBlock.countTraps(
      this.client,
      this.resolver,
      session,
      data.catchAll
    ),
    config.spamScanner.networkTimeout,
    null
  );
  mark(session, 'replay_and_traps');

  //
  // the Spam Scanner result goes into X-Spam-Scanner-* headers on every copy
  // (any such headers a sender added are removed, with or without a result)
  //
  // (not for a message that only bounces, which is rejected)
  const delivered = data.normalized.length > 0 || data.imap.length > 0;
  if (!delivered) spamScanAbort.abort();
  // (in monitor mode, where it only adds headers, it is waited for at most
  //  SPAM_SCANNER_MX_WAIT more: a message it has not finished with by then is
  //  delivered without them, and the scan goes on and is logged; out of
  //  monitor mode for its whole time limit)
  // (one not done by then is counted, see `flushStats` in
  //  `helpers/spam-scanner.js`)
  const NOT_DONE = Symbol('not done');
  let spamScan = delivered
    ? await (config.spamScanner.monitorOnly
        ? withDeadline(spamScanPromise, config.spamScanner.mxWait, NOT_DONE)
        : spamScanPromise)
    : null;
  if (spamScan === NOT_DONE) {
    if (spamScanning) spamScanner.countSkipped('received', 'over_mx_wait');
    spamScan = null;
  }

  mark(session, 'scan_wait');

  //
  // out of monitor mode, a message at Spam Scanner's reject threshold (15 by
  // default) is not forwarded: it is deferred with a temporary error (421),
  // so a legitimate sender retries and a wrong decision can be undone (it is
  // scanned again then); it is never rejected outright, and the response has
  // no score, which would help tune spam to pass
  // (an IMAP mailbox still gets it, in its spam folder, see `imap()`, as it
  //  does spam below it, which is also forwarded with the X-Spam-* headers so
  //  the destination can file it as spam; with forwarding recipients too, the
  //  sender is deferred for those only, see `getDeliveryOutcome`, until it
  //  has retried as long as one waits for a partly delivered message: then
  //  they get it too, marked as spam, rather than the message being accepted
  //  without them, as a mailbox has it)
  // (nor is a message to our abuse address, whose reports must arrive, see
  //  `isAbuseAddress`; its other recipients' copies are filed as spam)
  // (stored in the logs as spam, see `bounceCategory`, as the domain's
  //  admins and Admin > Spam see it; before the headers below are added, so
  //  its log does not show its score either)
  //
  const spamError = () =>
    new SMTPError(
      'The message was detected as spam by Spam Scanner, please try again later; for more information visit https://spamscanner.net',
      { responseCode: 421, bounceCategory: 'spam' }
    );
  const isRejectedSpam =
    delivered &&
    spamScanner.isRejectedInbound(spamScan) &&
    !session.envelope.rcptTo.some((rcpt) =>
      spamScanner.isAbuseAddress(rcpt?.address)
    );
  //
  // out of monitor mode, what a recipient's domain blocks (a virus, a
  // program attachment unless turned off, a link to an adult site when
  // turned on, see `getInboundBlockingMessages`) is not delivered to it,
  // nor forwarded: it is deferred (421), as spam at the reject threshold is,
  // also for a mailbox, which never gets it, in its spam folder or not
  // (not to our abuse address, whose reports carry what they report)
  //
  const isBlockedInbound = (address, protection) =>
    spamScan &&
    spamScanner.isEnforcing() &&
    !spamScanner.isAbuseAddress(address)
      ? spamScanner.getInboundBlockingMessages(spamScan, protection)
      : [];
  const blockedError = (messages) =>
    new SMTPError(
      `${spamScanner.getBlockedResponse(
        messages
      )}; for more information visit https://spamscanner.net`,
      { responseCode: 421, bounceCategory: 'virus' }
    );
  const isAnyBlocked =
    data.imap.some(
      (alias) => isBlockedInbound(alias.address, alias.protection).length > 0
    ) ||
    data.normalized.some(
      (recipient) =>
        isBlockedInbound(recipient.recipient, recipient.protection).length > 0
    );
  if (isRejectedSpam && data.imap.length === 0 && !isAnyBlocked)
    throw spamError();
  const isDeferredSpam = isRejectedSpam && !isPastRetryWindow(session);

  // (a forwarding recipient deferred: with a bounce for each alias it is
  //  for, as `forward()` names them, e.g. each a webhook serves)
  const deferForward = (recipient, err) => ({
    accepted: [],
    bounces: (recipient.webhook
      ? Object.keys(recipient.replacements)
      : [recipient.recipient]
    ).map((address) => ({
      address,
      destination: recipient.webhook || recipient.to[0],
      host: recipient.host,
      err,
      recipient
    })),
    vacationResponder: false
  });

  // (a report to our abuse address alone, which carries the spam it reports,
  //  gets only the X-Spam-Scanner-* headers, which say what was found in it
  //  and the messages attached to it: not the standard ones, which would
  //  have the abuse team's mailbox file it as spam)
  if (
    spamScan &&
    session.envelope.rcptTo.every((rcpt) =>
      spamScanner.isAbuseAddress(rcpt?.address)
    )
  )
    spamScan = { ...spamScan, standardHeaders: [] };

  spamScanner.addHeaders(headers, spamScan);
  // (as do the headers webhooks and logs get)
  spamScanner.updateHeaderObject(
    session.headers,
    spamScan,
    session.repeatedHeaders
  );

  //
  // a mailbox that more than one recipient reaches (e.g. an address and its
  // plus-addressed form, or an alias forwarding into it) is stored to by one
  // of them at a time, so the next one finds it delivered (see `claim`)
  // instead of in progress (and once storing it failed, the others are
  // retried with it rather than stored to again now, which could outlast
  // the sender's timeout)
  //
  const mailboxes = new Map();
  for (const alias of data.imap) {
    const key = String(alias.id);
    if (mailboxes.has(key)) mailboxes.get(key).push(alias);
    else mailboxes.set(key, [alias]);
  }

  // deliver to IMAP and forward messages in parallel
  const [imapResults, forwardResults] = await Promise.all([
    // imap
    data.imap.length === 0
      ? Promise.resolve()
      : pMap(
          [...mailboxes.values()],
          async (aliases) => {
            const results = [];
            for (const alias of aliases) {
              // (a Sieve script can reject one address of a mailbox only, as
              //  can the Spam Scanner settings of its domain)
              const failed = results.find((r) =>
                r.bounces.some(
                  (bounce) =>
                    bounce.err.mailboxIssue !== 'sieve' && !bounce.isBlocked
                )
              );
              if (failed) {
                results.push({
                  accepted: [],
                  bounces: failed.bounces.map((bounce) => ({
                    ...bounce,
                    address: alias.address,
                    destination: alias.address,
                    // (the same error, naming this address)
                    err: Object.assign(Object.create(bounce.err), {
                      message: String(bounce.err.message)
                        .split(bounce.address)
                        .join(alias.address)
                    })
                  })),
                  vacationResponders: []
                });
                continue;
              }

              const blocked = isBlockedInbound(alias.address, alias.protection);
              if (blocked.length > 0) {
                results.push({
                  accepted: [],
                  bounces: [
                    {
                      address: alias.address,
                      destination: alias.address,
                      isMailbox: true,
                      isBlocked: true,
                      err: blockedError(blocked),
                      aliasId: alias.id
                    }
                  ],
                  vacationResponders: []
                });
                continue;
              }

              results.push(
                await imap.call(
                  this,
                  alias,
                  // clone headers to prevent mutations
                  new Headers(headers.build(), { Iconv }),
                  session,
                  body,
                  spamScan
                )
              );
            }

            return results;
          },
          { concurrency: config.concurrency }
        ).then((results) => results.flat()),
    // forwarding
    data.normalized.length === 0
      ? Promise.resolve()
      : pMapSeries(data.normalized, (recipient) => {
          const blocked = isBlockedInbound(
            recipient.recipient,
            recipient.protection
          );
          if (blocked.length > 0)
            return deferForward(recipient, blockedError(blocked));
          if (isDeferredSpam) return deferForward(recipient, spamError());
          return forward.call(
            this,
            recipient,
            // clone headers to prevent mutations
            new Headers(headers.build(), { Iconv }),
            session,
            body
          );
        })
  ]);

  const accepted = [];
  // (a lookup that failed on our side is not given up on either)
  const bounces = data.bounces.map((bounce) => ({
    ...bounce,
    isInternal: isInternalError(bounce.err)
  }));
  const vacationResponders = [];

  // NOTE: we don't add to mail_accepted nor mail_rejected counters for IMAP
  mark(session, 'delivery');
  if (imapResults) {
    for (const result of imapResults) {
      if (result.accepted.length > 0) {
        for (const a of result.accepted) {
          if (!accepted.includes(a)) accepted.push(a);
        }
      }

      if (result.bounces.length > 0) bounces.push(...result.bounces);

      if (result.vacationResponders.length > 0)
        vacationResponders.push(...result.vacationResponders);
    }
  }

  if (forwardResults) {
    for (const result of forwardResults) {
      if (result.accepted.length > 0) {
        for (const a of result.accepted) {
          if (!accepted.includes(a)) accepted.push(a);
        }
      }

      if (result.bounces.length > 0) bounces.push(...result.bounces);

      if (result.vacationResponder)
        vacationResponders.push(result.vacationResponder);
    }
  }

  //
  // send vacation responders if necessary in series
  // (not to spam, filed in the spam folder of a mailbox or forwarded marked
  //  as spam: a reply to it would go to whom a spammer named)
  //
  if (
    shouldSendVacationOrBounce(headers, session) &&
    !(spamScanner.isEnforcing() && spamScan?.isSpam === true) &&
    vacationResponders.length > 0
  ) {
    pMapSeries(
      // ensure they are unique by alias_id otherwise we'd do unnecessary calls
      _.uniqBy(vacationResponders, (obj) => obj.alias_id),
      async (vacationResponder) => {
        try {
          await sendVacationResponder.call(
            this,
            vacationResponder,
            headers,
            session
          );
        } catch (err) {
          logger.fatal(err);
        }
      }
    )
      .then()
      .catch((err) => logger.fatal(err));
  }

  // if at least one was accepted and potential phishing
  // was detected from `helpers/is-arbitrary.js` then
  // send a one-time email to each of the accepted recipients
  if (accepted.length > 0 && session.isPotentialPhishing) {
    pMapSeries(accepted, async (to) => {
      try {
        const key = `phishing_check:${
          session.originalFromAddressRootDomain
        }:${to.toLowerCase()}`;
        const cache = await this.client.get(key);
        if (cache) return;
        await this.client.set(key, true, 'PX', ms('30d'));
        await emailHelper({
          template: 'phishing-alert',
          message: { to },
          locals: {
            from: session.originalFromAddress,
            domain: session.originalFromAddressRootDomain,
            subject: getHeaders(headers, 'subject'),
            date: getHeaders(headers, 'date'),
            messageId: getHeaders(headers, 'message-id'),
            remoteAddress: session.remoteAddress
          }
        });
      } catch (err) {
        logger.fatal(err);
      }
    })
      .then()
      .catch((err) => logger.fatal(err));
  }

  // return early if no bounces (complete successful delivery)
  if (bounces.length === 0) return;

  //
  // SMTP allows a single reply after DATA for every recipient in the
  // transaction, so when some recipients received the message and others did
  // not, one reply has to cover both. Rejecting would make the sender treat
  // the recipients that already have the message as failed (and mailing
  // lists would count bounces against, and unsubscribe, members who received
  // it), so:
  //
  //   - nothing delivered: reply with the lowest error code (as before)
  //   - partially delivered, and a destination failed temporarily (4xx):
  //     defer so the sender retries (destinations that already have the
  //     message are skipped on retry, see `getFingerprintKey`), for at most
  //     `config.partialDeliveryRetryWindow` since the first attempt (or
  //     `config.internalRetryWindow`, see `isInternalError`)
  //   - partially delivered, and every failure was permanent (5xx), or the
  //     retry window closed: accept, and email the alias owner and domain
  //     admins about broken forwarding destinations
  //
  const outcome = getDeliveryOutcome(session, accepted, bounces);

  //
  // email about broken destinations once the outcome is final
  // (not while the sender is still going to retry)
  //
  if (
    outcome.action === 'accept' ||
    (outcome.action === 'reject' && outcome.err.responseCode >= 500)
  ) {
    const message = {
      from: session.originalFromAddress,
      subject: getHeaders(headers, 'subject'),
      messageId: getHeaders(headers, 'message-id'),
      date: getHeaders(headers, 'date')
    };
    sendForwardingIssueEmails({
      client: this.client,
      resolver: this.resolver,
      session,
      message,
      accepted,
      bounces,
      outcome: outcome.action === 'accept' ? 'accepted' : 'rejected'
    })
      .then()
      .catch((err) => logger.fatal(err, { session }));
  }

  if (outcome.action === 'accept') {
    logger.warn('message partially delivered', {
      session,
      accepted,
      failed: _.uniq(bounces.map((bounce) => bounce.address)),
      codes: bounces.map((bounce) => getErrorCode(bounce.err))
    });

    //
    // log the recipients that did not receive it, as for a message that
    // nobody received (errors on our side are logged for us, and their
    // details are not for the domain's logs)
    // <https://github.com/forwardemail/forwardemail.net/issues/620>
    //
    const failed = bounces.filter(
      (bounce) => !bounce.isInternal && !isCodeBug(bounce.err)
    );
    if (failed.length > 0)
      logger.error(combineBounceErrors(failed), {
        // (one log for each message, as for one delivered)
        ignore_hook: false,
        session,
        resolver: this.resolver
      });

    return;
  }

  throw outcome.err;
}

//
// Decide the reply for a message that had at least one failed delivery (see
// the notes in `onDataMX` above). Returns `{ action, err }` where action is
// "accept", "defer" (4xx), or "reject" (nothing was delivered).
//
// How long the sender has been retrying a message (since its first attempt)
function getRetryAge(session) {
  const firstArrivalTime = Number.isFinite(session.fingerprintFirstArrivalTime)
    ? session.fingerprintFirstArrivalTime
    : session.arrivalTime;
  return session.arrivalTime - firstArrivalTime;
}

// Whether the sender retried a partly delivered message long enough: the
// recipients that do not have it yet are no longer waited for
function isPastRetryWindow(session) {
  return (
    getRetryAge(session) >=
    Math.min(config.partialDeliveryRetryWindow, config.fingerprintTTL / 2)
  );
}

function getDeliveryOutcome(session, accepted, bounces) {
  if (accepted.length === 0) {
    // (a recipient's block, a temporary error for months, does not hold up
    //  a permanent error for the rest: the sender is told at once, of the
    //  rest; its bounce is kept, so the log shows it to the alias's owner)
    const others = bounces.filter((bounce) => !bounce.err?.isRecipientBlock);
    const err = combineBounceErrors(others.length > 0 ? others : bounces);
    err.bounces = bounces;
    return { action: 'reject', err };
  }

  const age = getRetryAge(session);
  const isRetryWindowExceeded = isPastRetryWindow(session);
  //
  // A failure on our side is retried past that window (see
  // `isInternalError`), but given up on before most senders stop retrying
  // (see `config.internalRetryWindow`), so the recipients that have the
  // message are not reported to the sender as bounced
  //
  const isInternalRetryWindowExceeded = age >= config.internalRetryWindow;

  const deferred = [];
  for (const bounce of bounces) {
    if (getErrorCode(bounce.err) >= 500) continue;
    // (a recipient's block lasts for months: the rest is not held up for it)
    if (bounce.err?.isRecipientBlock) continue;
    if (
      bounce.isInternal ? isInternalRetryWindowExceeded : isRetryWindowExceeded
    ) {
      bounce.isRetryWindowExceeded = true;
      if (bounce.isInternal) logger.fatal(bounce.err, { session });
    } else deferred.push(bounce);
  }

  if (deferred.length === 0) return { action: 'accept' };

  //
  // An alias can be both: one of its destinations (e.g. a forwarding address)
  // received the message while another (e.g. its mailbox) was deferred.
  //
  const deferredAddresses = _.uniq(
    deferred.map((bounce) => bounce.address.toLowerCase())
  );
  const acceptedAddresses = _.uniq(accepted.map((a) => a.toLowerCase()));
  const partial = deferredAddresses.filter((a) =>
    acceptedAddresses.includes(a)
  );
  const delivered = acceptedAddresses.filter(
    (a) => !deferredAddresses.includes(a)
  );
  const notes = [];
  if (partial.length > 0)
    notes.push(
      `${listAddresses(partial)} ${
        partial.length === 1
          ? 'was delivered to some of its destinations'
          : 'were delivered to some of their destinations'
      }, which will not receive it twice`
    );
  if (delivered.length > 0)
    notes.push(
      `${listAddresses(
        delivered
      )} already received it and will not receive it twice`
    );

  return {
    action: 'defer',
    err: combineBounceErrors(
      deferred,
      `Delivery to ${listAddresses(
        deferredAddresses
      )} was deferred and will complete when the message is retried (${notes.join(
        '; '
      )})`
    )
  };
}

//
// A short list of addresses for an SMTP reply, e.g. "a@x, b@x, c@x and 47 more"
// (a mailing list can send dozens of recipients in one transaction, and SMTP
// reply lines should stay under 512 characters)
//
const MAX_LISTED_ADDRESSES = 3;
function listAddresses(addresses) {
  const unique = _.uniq(addresses.map((a) => a.toLowerCase())).sort();
  if (unique.length <= MAX_LISTED_ADDRESSES)
    return arrayJoinConjunction(unique);
  return `${unique.slice(0, MAX_LISTED_ADDRESSES).join(', ')} and ${
    unique.length - MAX_LISTED_ADDRESSES
  } more`;
}

function combineBounceErrors(bounces, summary) {
  const errors = [];
  const codes = [];
  let isDenylistError = false;
  let hasCodeBug = false;

  if (summary) errors.push(new Error(summary));

  for (const bounce of bounces) {
    errors.push(bounce.err);
    codes.push(getErrorCode(bounce.err));
    if (bounce.err instanceof DenylistError) isDenylistError = true;
    if (isCodeBug(bounce.err)) hasCodeBug = true;
  }

  const err = combineErrors(errors);
  if (isDenylistError) err.name = 'DenylistError';
  if (hasCodeBug) err.isCodeBug = true;

  // set SMTP response code equal to lowest error code
  err.responseCode = codes.sort((a, b) => a - b)[0];

  // (with their category when they share one, e.g. spam, see
  //  `bounceCategory` in `helpers/get-bounce-info.js`)
  const categories = new Set(
    bounces.map((bounce) => bounce.err.bounceCategory)
  );
  if (
    categories.size === 1 &&
    typeof bounces[0].err.bounceCategory === 'string'
  )
    err.bounceCategory = bounces[0].err.bounceCategory;

  // preserve original bounce array
  err.bounces = bounces;

  // (the reply to the message is logged for its domains, also when its one
  //  refusal was not to be logged on its own, e.g. a mailbox being rekeyed)
  err.ignoreHook = false;

  return err;
}

module.exports = onDataMX;
module.exports.updateMXHeaders = updateMXHeaders;
module.exports.getDeliveryOutcome = getDeliveryOutcome;
module.exports.checkBounceForSpam = checkBounceForSpam;
module.exports.addToDenylist = addToDenylist;
