/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const crypto = require('node:crypto');

const ms = require('ms');

const Domains = require('#models/domains');
const Users = require('#models/users');
const _ = require('#helpers/lodash');
const SMTPError = require('#helpers/smtp-error');
const config = require('#config');
const emailHelper = require('#helpers/email');
const { findForwardingDomain } = require('#helpers/arf-recipient-block');
const logger = require('#helpers/logger');
const parseRootDomain = require('#helpers/parse-root-domain');
const {
  getOrganizationalDomain,
  isAddressedTo
} = require('#helpers/reserve-auto-reply');

//
// DKIM replay of Google mail: an attacker gets Google to send their own Gmail
// mail whose text they control (e.g. a "Security alert" naming an app given
// access to their account, a Drive share message, a calendar event, a YouTube
// comment), then forwards or re-sends it to aliases here that forward it on to
// people who never asked for it.  Google's DKIM signature stays valid, so the
// copies pass SPF, DKIM, DMARC and ARC, and read as Google's own.
//
// For mail authentic from Google (DKIM aligned and passing), forwarding is
// refused with a temporary error (421, never a hard reject, so mail a rule
// refused by mistake is retried and delivered once the account is verified):
//
// 1. for an alias that forwards it to more than `MAX_ALIAS_DESTINATIONS`
//    addresses, when no recipient header Google signed names the alias (so it
//    reached the alias by forwarding or replay), or on a domain shared by
//    many users
// 2. once a domain (with its subdomains; or one alias of a shared domain) has
//    forwarded such mail to more than `MAX_DOMAIN_DESTINATIONS` different
//    addresses in a week, for new addresses (so a new alert for every few
//    victims does not get around 1).  Mail Google sent to the alias counts
//    too, up to `MAX_DOMAIN_DIRECT_DESTINATIONS`, when the alias forwards to
//    more than one address (an attacker can have Google send to the alias,
//    e.g. as the email of their Google account or of a Drive share); an
//    alias that forwards mail sent to it to one address is limited only
//    when that address keeps changing (more than `MAX_ALIAS_DESTINATIONS`
//    in a week).
// 3. once one notice Google wrote for an account (from an automated sender,
//    e.g. no-reply@accounts.google.com, a Drive share or a calendar notice)
//    was forwarded to `MAX_MESSAGE_DESTINATIONS` different addresses it was
//    not addressed to, whatever aliases, domains or accounts it came through
//    (by its Message-ID, which Google signed), for new addresses.  Such a
//    notice is one message for one account: whoever forwards their own gets
//    it to their own few addresses, and a replay sends the same one to
//    everyone (an alias for each victim, on as many domains as it takes,
//    stays under 1 and 2).
//
// Limits 1 and 2 are per domain, not per message across domains, so that mail
// from people at Google to a mailing list (which keeps their signature) is
// still forwarded for every subscriber here.  Domains (found by the
// verification record their DNS holds, never by name) of an admin
// who passed KYC or whose account is over a year old are not limited (longer than the limits
// on aliases apply, see `checkRecipientFanout` in the alias model: this is
// the check for the attack itself, and it only refuses forwarded Google mail).
// Storing the message in a mailbox, webhooks, and the domain's own server
// (Mail Server Tunnel) are not affected.  Admins are emailed once per domain
// every 30 days.
//
const GOOGLE_ROOT_DOMAINS = new Set(['google.com', 'youtube.com']);
const MAX_ALIAS_DESTINATIONS = 3;
const MAX_DOMAIN_DESTINATIONS = 10;
const MAX_DOMAIN_DIRECT_DESTINATIONS = 30;
const MAX_MESSAGE_DESTINATIONS = 3;
const REPLAY_TTL = ms('7d');

// a sender of Google that is a program, not a person (whose mail to a mailing
// list is forwarded for every subscriber, see above)
const AUTOMATED_SENDER =
  /(^|[-_.+])(no-?reply|do-?not-?reply|notifications?|mailer-daemon)([-_.+]|$)/;
const GRACE_ACCOUNT_AGE = ms('365d');

//
// Add an alias's destinations (ARGV: ttl, max, then the destinations) to its
// domain's set if the set stays within the limit, and return 1 if refused
//
const REPLAY_SCRIPT = `
local added = 0
for i = 3, #ARGV do
  if redis.call('SISMEMBER', KEYS[1], ARGV[i]) == 0 then added = added + 1 end
end
if added > 0 and redis.call('SCARD', KEYS[1]) + added > tonumber(ARGV[2]) then
  return 1
end
for i = 3, #ARGV do redis.call('SADD', KEYS[1], ARGV[i]) end
if redis.call('PTTL', KEYS[1]) < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return 0
`;

const getHost = (address) =>
  address.slice(address.lastIndexOf('@') + 1).toLowerCase();

// (forwarding that does not fan mail out to people)
const isExempt = (entry) => entry.webhook || entry.tunnel || entry.srs;

const isShared = (host) => config.vanityDomains.includes(host);

// a domain shared by many users is limited per alias, any other as a whole
// (with its subdomains, but not e.g. other users of a dynamic DNS provider)
// (a `+tag` does not make another address)
const normalize = (address) => address.toLowerCase().replace(/\+[^@]*@/, '@');

const getKey = (alias) => {
  const host = getHost(alias);
  return `google_replay:${
    isShared(host) ? normalize(alias) : getOrganizationalDomain(host)
  }`;
};

//
// Whether the domain the host's mail is forwarded for has an admin who passed
// KYC (as an enterprise account has) or whose account is over a year old.
// The domain is the one whose verification record the host's DNS holds now,
// never one found by its name (several accounts can have a domain of one
// name); for a subdomain without one, its root domain's when that domain
// forwards for its subdomains.
//
async function isTrustedHost(resolver, host) {
  let found = await findForwardingDomain(resolver, host);
  let domain;
  if (found) {
    domain = await Domains.findById(found._id)
      .select('members is_global')
      .lean()
      .exec();
  } else {
    const root = getOrganizationalDomain(host);
    if (root !== host) found = await findForwardingDomain(resolver, root);
    if (found)
      domain = await Domains.findOne({
        _id: found._id,
        allow_subdomain_forwarding: true
      })
        .select('members is_global')
        .lean()
        .exec();
  }

  if (!domain || domain.is_global) return false;
  const ids = domain.members
    .filter((member) => member.group === 'admin')
    .map((member) => member.user);
  if (ids.length === 0) return false;
  return Boolean(
    await Users.exists({
      _id: { $in: ids },
      [config.userFields.isBanned]: { $ne: true },
      $or: [
        { has_passed_kyc: true },
        { is_enterprise: true },
        { created_at: { $lt: new Date(Date.now() - GRACE_ACCOUNT_AGE) } }
      ]
    })
  );
}

function alertAdmins(client, session, alias, count) {
  const domain = getOrganizationalDomain(getHost(alias));
  client
    .set(`google_replay_alert:${domain}`, '1', 'PX', ms('30d'), 'NX')
    .then((set) => {
      if (!set) return;
      return emailHelper({
        template: 'alert',
        message: {
          to: config.alertsEmail,
          subject: `Google DKIM replay refused for ${domain}`
        },
        locals: {
          message: `<p>Forwarding of Google mail (DKIM replay) was refused for <code>${_.escape(
            alias
          )}</code> on <a href="${
            config.urls.web
          }/admin/domains?q=${encodeURIComponent(
            domain
          )}" target="_blank" rel="noopener noreferrer">${_.escape(
            domain
          )}</a>, which forwards it to ${count} addresses.</p><p>From: <code>${_.escape(
            session.originalFromAddress
          )}</code><br />Envelope recipients: <code>${_.escape(
            session.envelope.rcptTo.map((r) => r.address).join(', ')
          )}</code><br />Remote: <code>${_.escape(
            session.resolvedClientHostname || session.remoteAddress
          )}</code></p>`
        }
      });
    })
    .catch((err) => logger.fatal(err, { session }));
}

// (called with the MX server as `this`, for its Redis client and resolver)
async function refuseGoogleReplay(session, headers, data) {
  const { client, resolver } = this;
  if (
    !data ||
    data.normalized.length === 0 ||
    !GOOGLE_ROOT_DOMAINS.has(session.originalFromAddressRootDomain) ||
    !session.hadAlignedAndPassingDKIM
  )
    return;

  const result = session.alignedDKIMResults.find(
    (result) =>
      typeof result.signingDomain === 'string' &&
      GOOGLE_ROOT_DOMAINS.has(
        parseRootDomain(result.signingDomain.toLowerCase())
      )
  );
  if (!result) return;

  //
  // only recipient headers Google signed count (a header added to the signed
  // message, e.g. a Cc naming the alias, leaves the signature valid), and of
  // each only as many instances as were signed, from the bottom up (RFC 6376)
  //
  const signed = new Map();
  for (const key of String(result.signingHeaders?.keys || '').split(':')) {
    const name = key.trim().toLowerCase();
    if (name) signed.set(name, (signed.get(name) || 0) + 1);
  }

  const signedHeaders = {
    get(key) {
      const count = signed.get(key.toLowerCase()) || 0;
      return count > 0 ? (headers.get(key) || []).slice(-count) : [];
    }
  };

  // the aliases it is forwarded from, and the addresses each forwards it to
  const destinations = new Map();
  for (const entry of data.normalized) {
    if (isExempt(entry)) continue;
    const alias = entry.recipient.toLowerCase();
    // (not addresses on the alias's own domain or its subdomains, e.g. the
    //  domain's own mail server by a custom port or host name; a domain
    //  shared by many users is not the alias's own)
    const own = isShared(getHost(alias))
      ? null
      : getOrganizationalDomain(getHost(alias));
    for (const to of entry.to) {
      if (getOrganizationalDomain(getHost(to)) === own) continue;
      if (!destinations.has(alias)) destinations.set(alias, new Set());
      destinations.get(alias).add(normalize(to));
    }
  }

  // (the notice itself, see 3: by the Message-ID Google signed)
  const [messageId] = signedHeaders.get('message-id');
  const sender = String(session.originalFromAddress || '').toLowerCase();
  const noticeKey =
    typeof messageId === 'string' &&
    messageId.trim() !== '' &&
    AUTOMATED_SENDER.test(sender.slice(0, sender.lastIndexOf('@')))
      ? `google_replay:message:${crypto
          .createHash('sha256')
          .update(messageId.trim().toLowerCase())
          .digest('hex')}`
      : null;

  const refused = new Set();
  for (const [alias, to] of destinations) {
    const host = getHost(alias);
    const isDirect = isAddressedTo(signedHeaders, alias);
    if ((!isDirect || isShared(host)) && to.size > MAX_ALIAS_DESTINATIONS) {
      refused.add(alias);
      continue;
    }

    //
    // mail Google sent to an alias that forwards to one address is counted
    // for the alias alone (it forwards to the same address every time,
    // unless it is changed for every replay of a message sent to it)
    //
    const isSingle = isDirect && to.size === 1;

    // (an error of ours, e.g. Redis, does not hold up mail nor undo 1)
    try {
      const flag = await client.eval(
        REPLAY_SCRIPT,
        1,
        isSingle ? `google_replay:direct:${normalize(alias)}` : getKey(alias),
        REPLAY_TTL,
        isSingle
          ? MAX_ALIAS_DESTINATIONS
          : isDirect
          ? MAX_DOMAIN_DIRECT_DESTINATIONS
          : MAX_DOMAIN_DESTINATIONS,
        ...to
      );
      if (flag === 1) refused.add(alias);

      // (the addresses the notice was sent to do not count: its owner's)
      const others = [...to].filter(
        (address) => !isAddressedTo(signedHeaders, address)
      );
      if (
        flag !== 1 &&
        noticeKey &&
        !isDirect &&
        others.length > 0 &&
        (await client.eval(
          REPLAY_SCRIPT,
          1,
          noticeKey,
          REPLAY_TTL,
          MAX_MESSAGE_DESTINATIONS,
          ...others
        )) === 1
      )
        refused.add(alias);
    } catch (err) {
      logger.fatal(err, { session });
    }
  }

  // (looked up only once something would be refused)
  const trusted = new Map();
  for (const alias of refused) {
    const host = getHost(alias);
    if (!trusted.has(host))
      trusted.set(host, await isTrustedHost(resolver, host));
    if (trusted.get(host)) refused.delete(alias);
  }

  if (refused.size === 0) return;

  data.normalized = data.normalized.filter(
    (entry) => isExempt(entry) || !refused.has(entry.recipient.toLowerCase())
  );

  for (const alias of refused) {
    data.bounces.push({
      address: alias,
      err: new SMTPError(
        `Mail from Google is forwarded by ${alias} or its domain to too many addresses (DKIM replay protection). Forward it to fewer addresses or store it in a mailbox, or contact us to verify your account.`,
        { responseCode: 421, bounceCategory: 'spam' }
      )
    });
    alertAdmins(client, session, alias, destinations.get(alias).size);
  }

  logger.warn('google dkim replay refused', {
    session,
    aliases: [...refused],
    ignore_hook: true
  });
}

module.exports = refuseGoogleReplay;
