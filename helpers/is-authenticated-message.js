/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const os = require('node:os');
const { Buffer } = require('node:buffer');

const isSANB = require('is-string-and-not-blank');
const { spf } = require('mailauth/lib/spf');
const { authenticate } = require('mailauth');
const parseDkimHeaders = require('mailauth/lib/parse-dkim-headers');
const isEmail = require('#helpers/is-email');
const { createBoundedResolver } = require('#helpers/authentication-limits');
const {
  checkFromLimits,
  countFields,
  headerFields
} = require('#helpers/header-limits');
const _ = require('#helpers/lodash');

const SMTPError = require('#helpers/smtp-error');
const config = require('#config');
// const logger = require('#helpers/logger');
const parseRootDomain = require('#helpers/parse-root-domain');
const isTruthSourceArc = require('#helpers/is-truth-source-arc');
const {
  shouldRejectDmarcReject,
  shouldRejectDmarcQuarantine,
  shouldRejectUnauthenticatedGmail
} = require('#helpers/should-reject-unauthenticated-message');

const HOSTNAME = os.hostname();

const UBUNTU_DOMAINS = Object.keys(config.ubuntuTeamMapping);

//
// mailauth feeds every body chunk to one hasher per distinct DKIM-Signature
// (canonicalization, algorithm and the signer's own `l=` length) before any
// signature or DNS record is checked, so N signatures with distinct `l=`
// values hash the whole body N times: one ~1 MB message with 1000 bogus
// signatures pinned an MX process for over 20 seconds.  Legitimate mail
// is hashed a few ways at most, however many signatures it has: a sender
// signing once for each domain of its group (16 of them, relayed through an
// email security gateway) hashes the body once for all of them.
//
const MAX_DKIM_BODY_HASHES = 10;

//
// Each signature also has the header canonicalized, and its key looked up
// and its signature checked where its body hash matches (the lookups are
// limited for the message, see `helpers/authentication-limits`): 50 of them
// on the longest header we read take less than the body hashes above.
//
const MAX_DKIM_SIGNATURES = 50;

//
// mailauth reads a DKIM-Signature field and each field of an ARC set one
// character at a time, as `countDkimSignatures` reads the former: about a
// second of CPU for each megabyte of them, on the main thread (50
// DKIM-Signature fields of 128 KB each took 2.6 seconds here and 3 more in
// mailauth, and ARC fields are not limited in number).  A signature is about
// 1 KB and an ARC set about 3 KB, so 50 of each are within this.
//
const MAX_SIGNATURE_BYTES = 262_144;
const SIGNATURE_FIELDS = new Set([
  'dkim-signature',
  'arc-seal',
  'arc-message-signature',
  'arc-authentication-results'
]);

//
// DNS errors fetching a DKIM key that may clear on a retry
//
// (mailauth reports any other lookup error as temperror too, including a name
//  a sender can make invalid on purpose, e.g. a selector with a comma, which
//  must not turn a DMARC rejection into a temporary one)
//
const TRANSIENT_DNS_ERRORS = new Set([
  'ETIMEOUT',
  'ETIMEDOUT',
  'ESERVFAIL',
  'ECONNREFUSED',
  'ECONNRESET',
  'EAI_AGAIN',
  'ECANCELLED'
]);

// mailauth sets the comment of a DKIM temperror to "DNS failure: <code>"
function isTransientDKIMError(status) {
  if (status.result !== 'temperror' || typeof status.comment !== 'string')
    return false;
  const match = /^DNS failure: (\S+)$/.exec(status.comment);
  return Boolean(match) && TRANSIENT_DNS_ERRORS.has(match[1]);
}

// Header fields with the given name (lowercase), as mailauth reads them (see
// `helpers/header-limits`): folded lines can contain arbitrary text and must
// not count as fields, and a field mailauth reads as one must ("From\xa0:")
function countHeaderFields(headers, name) {
  if (!headers?.headers) return 0;
  return countFields(headers.headers, name);
}

//
// How many DKIM-Signature fields a header has, and how many body hashes
// mailauth computes for them (see `messageHeaders` in
// mailauth/lib/dkim/dkim-verifier, read here as it reads them: one for each
// body canonicalization, hash algorithm and `l=` length among them)
//
function countDkimSignatures(headers) {
  const bodyHashes = new Set();
  let signatures = 0;
  // (of its DKIM-Signature and ARC fields, see `MAX_SIGNATURE_BYTES`)
  let bytes = 0;
  if (!headers?.headers) return { signatures, bodyHashes: 0, bytes };
  for (const field of headerFields(headers.headers)) {
    if (!SIGNATURE_FIELDS.has(field.name)) continue;
    for (const line of field.lines) bytes += line.length + 2;
    // (no need to read more of them than may be)
    if (bytes > MAX_SIGNATURE_BYTES) break;
    if (field.name !== 'dkim-signature') continue;
    signatures++;
    if (signatures > MAX_DKIM_SIGNATURES) break;
    const { parsed } = parseDkimHeaders(
      Buffer.from(field.lines.join('\r\n'), 'latin1')
    );
    const algorithm = parsed?.a?.value || '';
    const canonicalization = parsed?.c?.value || '';
    const length = parsed?.l?.value;
    bodyHashes.add(
      [
        (canonicalization.split('/')[1] || 'simple').toLowerCase().trim(),
        algorithm.split('-').pop().toLowerCase().trim(),
        length && !Number.isNaN(Number(length)) ? length : ''
      ].join(':')
    );
  }

  return { signatures, bodyHashes: bodyHashes.size, bytes };
}

function hasMultipleFromHeaders(headers) {
  return countHeaderFields(headers, 'from') > 1;
}

//
// Whether a truth source's mail server (by its forward-confirmed hostname)
// relayed the message for domains whose inbound mail it relays to us with the
// original envelope sender (`config.inboundRelayDomains`, e.g. a Google
// Workspace routing rule for some of a domain's users): SPF here is then
// checked against the relay, which checked the sender itself. So do
// Canonical's mail servers for the Ubuntu domains (`config.ubuntuTeamMapping`),
// whose mail they relay to us: a Launchpad notice from an ubuntu.com address
// failed SPF here, against the relay
//
const UBUNTU_RELAY = 'canonical.com';

function isInboundRelay(session) {
  const client = session.resolvedRootClientHostname;
  if (!isSANB(client)) return false;
  const relay = client.toLowerCase();
  const domains =
    relay === UBUNTU_RELAY
      ? UBUNTU_DOMAINS
      : config.truthSources.has(relay)
      ? [...config.inboundRelayDomains]
      : [];
  if (domains.length === 0) return false;
  const rcptTo = session.envelope?.rcptTo;
  return (
    Array.isArray(rcptTo) &&
    rcptTo.length > 0 &&
    rcptTo.every((rcpt) => {
      if (!isSANB(rcpt?.address) || !rcpt.address.includes('@')) return false;
      const host = rcpt.address
        .slice(rcpt.address.lastIndexOf('@') + 1)
        .toLowerCase();
      return domains.some(
        (domain) => host === domain || host.endsWith(`.${domain}`)
      );
    })
  );
}

async function isAuthenticatedMessage(headers, body, session, resolver) {
  // RFC 5322 permits exactly one From field. Reject before authentication so a
  // malformed message cannot produce mailauth's boolean false DMARC result and
  // fall through the normal p=none processing path.
  if (hasMultipleFromHeaders(headers))
    throw new SMTPError('The email sent contains multiple From headers', {
      responseCode: 550,
      ignore_hook: true
    });

  const dkim = countDkimSignatures(headers);
  if (
    dkim.signatures > MAX_DKIM_SIGNATURES ||
    dkim.bytes > MAX_SIGNATURE_BYTES ||
    dkim.bodyHashes > MAX_DKIM_BODY_HASHES
  )
    throw new SMTPError(
      dkim.signatures > MAX_DKIM_SIGNATURES
        ? `The email sent has more than ${MAX_DKIM_SIGNATURES} DKIM-Signature headers`
        : dkim.bytes > MAX_SIGNATURE_BYTES
        ? `The email sent has DKIM-Signature and ARC headers of more than ${MAX_SIGNATURE_BYTES} bytes in all`
        : `The email sent has DKIM-Signature headers with more than ${MAX_DKIM_BODY_HASHES} different body hashes`,
      {
        // temporary on purpose, so this can be relaxed without bouncing mail
        responseCode: 421,
        bounceCategory: 'message'
      }
    );

  // (mailauth reads the From field in time in the square of its groups, see
  //  `helpers/header-limits`; it names one address)
  const fromTooComplex = checkFromLimits(headers.headers);
  if (fromTooComplex)
    throw new SMTPError(fromTooComplex, {
      responseCode: 421,
      bounceCategory: 'message'
    });

  const options = {
    ip: session.remoteAddress,
    helo: session.hostNameAppearsAs,
    mta: HOSTNAME,
    // (at most so many DNS queries, for so long, for the message: both SPF
    //  checks, its DKIM signatures, ARC sets, DMARC and BIMI; mailauth sets
    //  no limit of its own on them, see `helpers/authentication-limits`)
    resolver: createBoundedResolver(resolver.resolve)
  };

  // (SPF is checked once when the envelope sender is the From address: the
  //  second check made the same DNS lookups for the same result)
  const isSameSender =
    session.envelope.mailFrom.address === session.originalFromAddress;

  const [results, spfFromHeader] = await Promise.all([
    // (the message is sealed once it is rewritten, see `sealMessage` in
    //  on-data-mx: a seal asked for here cost two RSA signatures a message,
    //  was not used, and wrote each message's body hash to the shared options)
    authenticate(Buffer.concat([headers.build(), body]), {
      ...options,
      sender: session.envelope.mailFrom.address
    }),
    isSameSender
      ? undefined
      : spf({
          ...options,
          sender: session.originalFromAddress
        })
  ]);

  session.dkim = results.dkim;
  session.spf = results.spf;

  //
  // safeguard in case mailauth is not accurate or breaks
  //
  if (
    !_.isObject(session.spf) ||
    !_.isObject(session.spf.status) ||
    !isSANB(session.spf.status.result)
  ) {
    session.spf = {
      status: {
        // <https://github.com/postalsys/mailauth/blob/f43e6668008eaddd7b7a7b0fcb83e78c7435e9a5/lib/spf/index.js#L247>
        result: 'temperror'
      }
    };
  }

  session.arc = results.arc;
  session.dmarc = results.dmarc;
  session.bimi = results.bimi;

  // mailauth returns boolean false for structurally invalid DMARC input (for
  // example duplicate From fields). Treat that value as authentication failure
  // rather than as an absent p=none policy; otherwise malformed spoofed mail
  // would evade the policy branches below.
  if (session.dmarc === false)
    throw new SMTPError('The email sent has invalid DMARC headers', {
      responseCode: 550,
      ignore_hook: true
    });
  session.receivedChain = results.receivedChain;

  // we check that if SPF was aligned with "From" header
  // (this is similar to DKIM alignment, but an extra step we take to prevent spam and spoofing)
  // <https://github.com/postalsys/mailauth/blob/41b8e03207fa175d3bc8998ed13e2ca40ac793f2/lib/spf/index.js#L113-L119>
  session.spfFromHeader = isSameSender ? results.spf : spfFromHeader;

  //
  // safeguard in case mailauth is not accurate or breaks
  //
  if (
    !_.isObject(session.spfFromHeader) ||
    !_.isObject(session.spfFromHeader.status) ||
    !isSANB(session.spfFromHeader.status.result)
  ) {
    session.spfFromHeader = {
      status: {
        // <https://github.com/postalsys/mailauth/blob/f43e6668008eaddd7b7a7b0fcb83e78c7435e9a5/lib/spf/index.js#L247>
        result: 'temperror'
      }
    };
  }

  session.signingDomains = new Set();
  session.alignedDKIMResults = [];

  if (
    _.isObject(session.dkim) &&
    _.isArray(session.dkim.results) &&
    !_.isEmpty(session.dkim.results)
  ) {
    for (const result of session.dkim.results) {
      if (
        _.isObject(result) &&
        _.isObject(result.status) &&
        result.status.result === 'pass'
      ) {
        //
        // NOTE: we may want to do this:
        //       `result.status.aligned === session.originalFromAddressDomain`
        //        <https://github.com/postalsys/mailauth/issues/74>
        if (isSANB(result.status.aligned))
          session.alignedDKIMResults.push(result);

        //
        // check DKIM signature domain against denylist and silent ban
        //

        if (isSANB(result.signingDomain)) {
          const rootSigningDomain = parseRootDomain(result.signingDomain);
          session.signingDomains.add(result.signingDomain);
          session.signingDomains.add(rootSigningDomain);
        }
      }
    }
  }

  session.hadAlignedAndPassingDKIM = session.alignedDKIMResults.length > 0;

  //
  // a transient DNS failure fetching the key of an aligned DKIM signature
  // leaves it at temperror and DMARC at fail, though the signature may well be valid
  // (RFC 7489 Section 6.6.2), so a DMARC rejection is then temporary
  // (e.g. a message from Amazon SES has an unaligned SPF pass, and only its
  //  DKIM signature for the From domain can pass DMARC)
  //
  session.hadAlignedTemporaryDKIMError =
    !session.hadAlignedAndPassingDKIM &&
    _.isObject(session.dkim) &&
    _.isArray(session.dkim.results) &&
    session.dkim.results.some(
      (result) =>
        _.isObject(result) &&
        _.isObject(result.status) &&
        isSANB(result.status.aligned) &&
        isTransientDKIMError(result.status)
    );

  // a DMARC failure is only permanent when no part of it was a DNS failure
  const dmarcResponseCode =
    session.spf.status.result === 'temperror' ||
    session.hadAlignedTemporaryDKIMError
      ? 421
      : 550;

  //
  // NOTE: since our SPF check does not have PTR support
  //       we need to conditionally set SPF passing to true
  //       in order to override DMARC and strict SPF checks
  //

  //
  // check if the ARC chain was sealed by a truth source
  // by examining the ARC-Message-Signature signing domain
  // <https://datatracker.ietf.org/doc/html/rfc8617>
  // <https://learn.microsoft.com/en-us/defender-office-365/email-authentication-arc-configure>
  //
  // session.arc.signature contains the latest ARC-Message-Signature result
  // with signingDomain being the d= value from the ARC-Message-Signature header
  //
  // Trust only a passing ARC chain whose sealer root is explicitly configured
  // through TRUTH_SOURCES.
  const isTruthSource = isTruthSourceArc(session.arc, config.truthSources);
  session.isTrustedArc = isTruthSource;

  //
  // only reject if ARC was not passing from a truth source
  // and DMARC fail with p=reject policy
  //
  // Exempt legitimate DSN/bounce messages from DMARC and SPF hard-fail
  // rejection. When MAIL FROM is <> (null reverse-path per RFC 5321
  // Section 4.5.5), the message is a DSN. For these messages:
  //
  // - SPF evaluates postmaster@HELO-domain (RFC 7208 Section 2.4), which
  //   typically does not align with the RFC5322.From domain in the DSN
  // - Many legitimate servers do not DKIM-sign DSNs, so DKIM alignment
  //   also fails
  // - Rejecting DSNs prevents users from receiving bounce notifications
  //   for their own outbound mail
  //
  // To prevent abuse (an attacker sending MAIL FROM:<> with a spoofed
  // From header), we only exempt messages that are both null-sender AND
  // exhibit at least one structural indicator of a legitimate DSN:
  //   1. Content-Type: multipart/report (RFC 3464)
  //   2. Auto-Submitted header present and not "no" (RFC 3834)
  //   3. From header uses a mailer-daemon/postmaster-style address
  //
  // This matches Gmail and Microsoft behavior (RFC 9989 Section 5.5
  // permits local policy override of DMARC enforcement).
  //
  const isNullSender =
    !session.envelope.mailFrom.address ||
    !isSANB(session.envelope.mailFrom.address) ||
    !isEmail(session.envelope.mailFrom.address);

  let isLegitDSN = false;
  if (isNullSender) {
    // Check for RFC 3464 DSN content type (multipart/report)
    const contentType = headers.hasHeader('content-type')
      ? headers.getFirst('content-type')
      : '';
    const isDSNContentType = /^multipart\/report\b/i.test(contentType);

    // Check for Auto-Submitted header (RFC 3834) - indicates automated message
    const hasAutoSubmitted =
      headers.hasHeader('auto-submitted') &&
      headers.getFirst('auto-submitted').toLowerCase().trim() !== 'no';

    // Check if the From header uses a true bounce-system address
    // NOTE: only actual bounce/DSN usernames qualify here, NOT generic
    // no-reply addresses (e.g. "noreply", "donotreply") which are commonly
    // spoofed in phishing attacks. The full POSTMASTER_USERNAMES set is too
    // broad because it includes the no-reply-list which contains "noreply",
    // "no-reply", etc. that attackers abuse.
    const DSN_USERNAMES = new Set([
      'mailer-daemon',
      'mailer.daemon',
      'maildaemon',
      'mailerdaemon',
      'mail-daemon',
      'mail.daemon',
      'postmaster',
      'hostmaster',
      'bounce',
      'bounces',
      'bounce-notification',
      'bounce-notifications'
    ]);
    const fromUser = session.originalFromAddress
      ? session.originalFromAddress.split('@')[0].toLowerCase()
      : '';
    const isMailerDaemonFrom = DSN_USERNAMES.has(fromUser);

    // Check if the sending server is allowlisted (trusted sender)
    const isSenderAllowlisted = Boolean(session.isAllowlisted);

    //
    // To qualify as a legitimate DSN, we require:
    // - The sender must be allowlisted (trusted infrastructure), AND
    // - At least TWO of the three structural indicators must be present:
    //   1. multipart/report content type (RFC 3464)
    //   2. Auto-Submitted header (RFC 3834)
    //   3. From header uses a true mailer-daemon/postmaster address
    //
    // Previously a single indicator (e.g. just isMailerDaemonFrom) was
    // sufficient, which allowed attackers to spoof From: noreply@victim.be
    // from an allowlisted IP and bypass DMARC p=reject.
    //
    const dsnIndicatorCount =
      (isDSNContentType ? 1 : 0) +
      (hasAutoSubmitted ? 1 : 0) +
      (isMailerDaemonFrom ? 1 : 0);

    isLegitDSN = dsnIndicatorCount >= 2 && isSenderAllowlisted;

    //
    // Safeguard: the allowlisted sending infrastructure must match the
    // From header domain. A legitimate DSN from Google would have
    // From: mailer-daemon@google.com (or a subdomain), NOT
    // From: mailer-daemon@victim.be sent through Google's servers.
    // Without this check, any attacker using allowlisted shared hosting
    // (AWS, GCP, etc.) could forge a DSN-like message with any From domain.
    //
    if (isLegitDSN) {
      const fromDomain = session.originalFromAddress
        ? session.originalFromAddress.split('@')[1]?.toLowerCase()
        : '';
      if (fromDomain) {
        const fromRoot = parseRootDomain(fromDomain);
        // The allowlistValue is the hostname/domain/IP that matched the
        // global allowlist. The sending server's root hostname must match
        // the From header's root domain for the DSN to be legitimate.
        const senderRoot = session.resolvedRootClientHostname
          ? session.resolvedRootClientHostname.toLowerCase()
          : '';
        const allowlistDomain = session.allowlistValue
          ? parseRootDomain(session.allowlistValue.toLowerCase())
          : '';
        const senderMatchesFrom =
          (senderRoot && senderRoot === fromRoot) ||
          (allowlistDomain && allowlistDomain === fromRoot);
        if (!senderMatchesFrom) isLegitDSN = false;
      }
    }

    //
    // Additional safeguard: never exempt a message where the From domain
    // matches a recipient domain (self-spoofing). A legitimate DSN from
    // an external server would never use the recipient's own domain in From.
    //
    if (
      isLegitDSN &&
      session.envelope.rcptTo &&
      session.envelope.rcptTo.length > 0
    ) {
      const fromDomain = session.originalFromAddress
        ? session.originalFromAddress.split('@')[1]?.toLowerCase()
        : '';
      if (fromDomain) {
        const isSelfSpoof = session.envelope.rcptTo.some((rcpt) => {
          if (!rcpt.address) return false;
          const rcptDomain = rcpt.address.split('@')[1]?.toLowerCase();
          return rcptDomain === fromDomain;
        });
        if (isSelfSpoof) isLegitDSN = false;
      }
    }
  }

  //
  // trust ARC chain from truth source senders (RFC 8617 Section 7.2.1)
  // this allows DMARC local policy override when the ARC chain passes
  // and was sealed by a trusted intermediary (e.g., Google, Microsoft)
  //
  if (shouldRejectDmarcReject(session, isTruthSource, isLegitDSN)) {
    throw new SMTPError(
      "The email sent has failed DMARC validation and is rejected due to the domain's DMARC policy",
      {
        // if spf or an aligned dkim signature had a temperror then retry
        responseCode: dmarcResponseCode
      }
    );
  }

  // DMARC p=quarantine rejection. A connection allowlist describes the
  // transport, not the claimed sender, and must not override DMARC failure.
  if (shouldRejectDmarcQuarantine(session, isTruthSource, isLegitDSN)) {
    // console.error('DMARC p=quarantine would reject', {
    //   remoteAddress: session.remoteAddress,
    //   hostNameAppearsAs: session.hostNameAppearsAs,
    //   resolvedClientHostname: session.resolvedClientHostname,
    //   resolvedRootClientHostname: session.resolvedRootClientHostname,
    //   envelopeMailFrom: session.envelope.mailFrom.address,
    //   envelopeRcptTo: session.envelope.rcptTo.map((to) => to.address),
    //   originalFromAddress: session.originalFromAddress,
    //   subject: session.headers?.subject || session.subject,
    //   dmarcPolicy: session.dmarc.policy,
    //   dmarcResult: session.dmarc.status.result,
    //   spfResult: session.spf.status.result,
    //   hadAlignedAndPassingDKIM: session.hadAlignedAndPassingDKIM,
    //   isAllowlisted: session.isAllowlisted,
    //   isTruthSource,
    //   isLegitDSN
    // });
    throw new SMTPError(
      "The email sent has failed DMARC validation and is rejected due to the domain's DMARC policy",
      {
        responseCode: dmarcResponseCode
      }
    );
  }

  // (mail relayed for a domain that has its inbound mail relayed is not
  //  rejected for SPF, nor scored for it by Spam Scanner, see
  //  `getAuthenticationResults` in `helpers/spam-scanner.js`)
  session.isInboundRelay = isInboundRelay(session);

  // if no DMARC and SPF had hardfail and no aligned DKIM then reject
  // NOTE: it'd be nice if we alerted admins of SPF permerror due to SPF misconfiguration
  if (
    !session.isInboundRelay &&
    session.spf.status.result === 'fail' &&
    session.dmarc &&
    session.dmarc.status &&
    session.dmarc.status.result === 'none' &&
    // NOTE: isLegitDSN exemption disabled (monitoring mode)
    // uncomment below to enable DSN bypass once logs confirm accuracy:
    // !isLegitDSN &&
    !session.hadAlignedAndPassingDKIM &&
    //
    // trust ARC chain from truth source senders (RFC 8617 Section 7.2.1)
    // this allows DMARC local policy override when the ARC chain passes
    // and was sealed by a trusted intermediary (e.g., Google, Microsoft)
    //
    !isTruthSource &&
    // NOTE: this is an exception for Ubuntu since they have custom postfix setup
    (!session.resolvedRootClientHostname ||
      !UBUNTU_DOMAINS.includes(session.resolvedRootClientHostname))
  )
    throw new SMTPError(
      "The email sent has failed SPF validation and is rejected due to the domain's SPF hard fail policy (ensure that your messages have a DKIM aligned signature with your From header)"
    );

  //
  // A message that lacks passing From-aligned authentication, but does not
  // fail a sender-published DMARC enforcement policy above, is not rejected
  // solely for that reason.  RFC 9989 leaves treatment of unauthenticated
  // and p=none mail outside DMARC's scope; it must continue through the
  // normal arbitrary, denylist, greylist, and recipient-level filtering path.
  //

  // Defer the Gmail-only local policy decision until `on-data-mx` has completed
  // direct sender/domain denylist enforcement. This preserves the established
  // denylist rejection and counter semantics while still rejecting an
  // otherwise-acceptable unauthenticated Gmail impersonation.
  return shouldRejectUnauthenticatedGmail(session, isTruthSource, isLegitDSN);
}

module.exports = isAuthenticatedMessage;
module.exports.MAX_DKIM_SIGNATURES = MAX_DKIM_SIGNATURES;
module.exports.MAX_DKIM_BODY_HASHES = MAX_DKIM_BODY_HASHES;
