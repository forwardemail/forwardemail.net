/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// A sender put on the denylist, for a while, after several of our accounts
// reported their mail as spam (see `helpers/arf-report.js`).
//
// One report blocks a sender for no one but its reporter (see
// `helpers/arf-recipient-block.js`): a recipient could otherwise have any
// sender blocked.  Reports of the same sender by several accounts are counted
// here, by what only we can know of a reported message: its
// X-Forward-Email-Report field, which our MX servers made for the copy that
// was reported, names the From address that passed DMARC, the address the
// copy was sent to and when.  So a sender is counted only for mail that was
// theirs (an address someone spoofed is never one), that we delivered, to a
// recipient who then reported it.
//
// A sender is counted, and listed, by one name: the domain of their From
// address (the name itself, not every name under the same registered domain,
// which a provider may give its customers), or the address alone when that
// domain is one many senders share, on the allowlist or a truth source (e.g.
// a mailbox provider).  An address that is itself on the allowlist, and our
// own mail (at our domain or the domains our users share, or sent by our
// SMTP servers, which the abuse team looks into), are never counted: no
// report puts a truth source or anything on the allowlist on the denylist.
//
// The first report of a sender starts a watch (`config.arf.senderBlockWindow`
// long).  From then on the recipients their mail reaches are counted, and so
// are the accounts that report mail received since.  A sender is denylisted
// (`config.arf.senderBlockDuration`) once at least
// `config.arf.senderBlockReporters` accounts reported them and those are at
// least `config.arf.senderBlockRatio` of the recipients counted, and not
// before the watch is `config.arf.senderBlockMinAge` old: a few reports
// among the many readers of a newsletter denylist no one, nor do a few
// accounts that have a service send them mail and report it at once, before
// its other recipients are counted; a sender whose every few recipients
// report them is.  Accounts are counted, not reports or addresses: the
// reporter is the paying owner of the domain the reported copy was sent to
// (its first admin, whose plan is paid for now), so the aliases, members and
// domains of one account are one reporter; the count starts again once a
// sender is denylisted.
//
// Only for mail a DKIM signature of the From domain (or one
// above it) passed for (the field says so): SPF alone passes for anyone who
// sends through the same provider as the sender, who could then report mail
// they wrote under the sender's name; and a message that passed neither as
// its From address names a sender who may never have sent it.
//
// A sender is also denylisted, with no report, for mail to many addresses
// that no one has (`config.arf.senderBlockTraps`).  An address no record
// names, at a domain whose catch-all sends its mail on to mailboxes
// elsewhere, may be one its owner gave out, or one a sender made up: one
// such address says nothing, and a few at a domain are what its owner uses.
// A sender that writes to `config.arf.senderBlockTrapAddresses` of them at
// one domain within `config.arf.senderBlockTrapWindow` is guessing addresses
// there, and one that does so at the domains of
// `config.arf.senderBlockReporters` paying owners (counted as reporters are,
// within `config.arf.senderBlockWindow`) is denylisted for
// `config.arf.senderBlockDuration`.  Only a sender counted by its domain is:
// never one at a domain on the allowlist or a truth source, whose address
// alone would be listed, and only for mail a DKIM signature of the From
// domain passed for that came from a server SPF passes for under that
// domain too: a signed message anyone has a copy of can be sent again, to
// any address, from anywhere.  Mail a catch-all sends to another server
// under the same names (which may know the address) is not counted, nor is
// mail to a domain of the free plan, whose owner pays for nothing, nor mail
// our own SMTP servers sent.
//
// The denylist is the one everything else uses (`denylist:` and the address
// or domain, see `helpers/is-denylisted.js`): its temporary error names the
// page a sender asks for removal on, and admins list and remove its entries.
// The admins are told of everything put on it here, by email
// (`config.alertsEmail`).
//

const crypto = require('node:crypto');

const { encode } = require('html-entities');

const Domains = require('#models/domains');
const Users = require('#models/users');
const config = require('#config');
const {
  isPlanActive,
  PAID_SINCE_USER_FIELDS
} = require('#helpers/get-paid-since');
const emailHelper = require('#helpers/email');
const env = require('#config/env');
const isAllowlisted = require('#helpers/is-allowlisted');
const logger = require('#helpers/logger');
const parseRootDomain = require('#helpers/parse-root-domain');
const {
  canonical,
  getAuthenticatedSender,
  hasAlignedDkim
} = require('#helpers/arf-recipient-block');

const META = { arf: true, ignore_hook: true };

//
// An error acting on a report, which must not pass unseen: stored as a code
// bug, so the admins are emailed of it (see `Logs`)
//
function fail(err) {
  if (err && typeof err === 'object') err.isCodeBug = true;
  logger.fatal(err, { arf: true });
}

// (an email to the admins, not waited for)
function alert(subject, message) {
  emailHelper({
    template: 'alert',
    message: { to: config.alertsEmail, subject },
    locals: { message }
  }).catch((err) => fail(err));
}

function getKeys(name) {
  return [
    `arf_sender_watch:${name}`,
    `arf_sender_reporters:${name}`,
    `arf_sender_recipients:${name}`
  ];
}

// (the addresses no one has that a sender wrote to, by domain, and the
//  owners of the domains at which those were many)
function getTrapKeys(name) {
  return [`arf_sender_traps:${name}`, `arf_sender_trapped:${name}`];
}

// (a recipient as it is counted: no address is kept, nor a hash anyone
//  without our key could make of one)
function hashRecipient(address) {
  return crypto
    .createHmac('sha256', `arf-sender-block:${env.HELPER_ENCRYPTION_KEY || ''}`)
    .update(canonical(address, true))
    .digest('hex')
    .slice(0, 16);
}

function getDomain(sender) {
  return sender.slice(sender.lastIndexOf('@') + 1);
}

//
// Starts the watch of a sender, or counts a report of mail received since it
// started; returns 1 when enough accounts have reported the sender (and
// starts the count again)
//
// (KEYS: watch, reporters, recipients; ARGV: now, when the reported copy was
//  received, the reporting account, the recipient it was sent to, the
//  window, the reporters and percent of recipients it takes, the most
//  recipients counted, how old the watch must be)
const REPORT = `
local start = tonumber(redis.call('GET', KEYS[1]))
if not start then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[5])
  redis.call('DEL', KEYS[2], KEYS[3])
  return 0
end
if tonumber(ARGV[2]) <= start then return 0 end
redis.call('SADD', KEYS[2], ARGV[3])
redis.call('PEXPIRE', KEYS[2], ARGV[5])
if redis.call('SCARD', KEYS[3]) < tonumber(ARGV[8]) then
  redis.call('SADD', KEYS[3], ARGV[4])
end
redis.call('PEXPIRE', KEYS[3], ARGV[5])
local reporters = redis.call('SCARD', KEYS[2])
local recipients = redis.call('SCARD', KEYS[3])
if reporters < tonumber(ARGV[6]) or reporters * 100 < recipients * tonumber(ARGV[7]) then
  return 0
end
if tonumber(ARGV[1]) - start < tonumber(ARGV[9]) then return 0 end
redis.call('DEL', KEYS[2], KEYS[3])
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[5])
return 1
`;

// (KEYS: recipients; ARGV: the window, the most counted, the recipients)
const RECEIVE = `
for i = 3, #ARGV do
  if redis.call('SCARD', KEYS[1]) >= tonumber(ARGV[2]) then break end
  redis.call('SADD', KEYS[1], ARGV[i])
end
redis.call('PEXPIRE', KEYS[1], ARGV[1])
return 1
`;

//
// Counts the addresses of a domain that a sender wrote to and no one has;
// returns 1 when they come to as many as it takes
//
// (KEYS: the sender's addresses; ARGV: the window, the most kept, how many
//  it takes, the domain, the addresses)
const TRAP = `
local reached = 0
for i = 5, #ARGV do
  if redis.call('HLEN', KEYS[1]) >= tonumber(ARGV[2]) then break end
  if redis.call('HSETNX', KEYS[1], ARGV[4] .. ':' .. ARGV[i], 1) == 1 then
    if redis.call('HINCRBY', KEYS[1], ARGV[4], 1) == tonumber(ARGV[3]) then
      reached = 1
    end
  end
end
if redis.call('PTTL', KEYS[1]) == -1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return reached
`;

// (KEYS: the owners; ARGV: the owner, the window, how many it takes;
//  returns 1, and starts again, when they are that many)
const TRAPPED = `
redis.call('SADD', KEYS[1], ARGV[1])
if redis.call('PTTL', KEYS[1]) == -1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
if redis.call('SCARD', KEYS[1]) < tonumber(ARGV[3]) then return 0 end
redis.call('DEL', KEYS[1])
return 1
`;

//
// The account a report of mail to a domain of ours is counted as: the first
// of the domain's admins, when their plan is paid for now (as the rest of the
// site reads it, see `isPlanActive`) and they are not banned, or null
//
async function getOwner(domainId) {
  if (!domainId) return null;
  const domain = await Domains.findById(domainId)
    .select('members')
    .lean()
    .exec();
  const [owner] = (Array.isArray(domain?.members) ? domain.members : [])
    .filter((member) => member?.group === 'admin' && member.user)
    .map((member) => String(member.user))
    .sort();
  if (!owner) return null;
  const user = await Users.findById(owner)
    .select(`${PAID_SINCE_USER_FIELDS} ${config.userFields.isBanned}`)
    .lean()
    .exec();
  return user &&
    isPlanActive(user, new Date()) &&
    !user[config.userFields.isBanned]
    ? owner
    : null;
}

//
// The name a sender is counted and listed by: the domain of their address,
// or the address when many senders share that domain (it is on the allowlist
// or a truth source); null for our own mail (at our domain, or one our
// users share) and for an address that is on the allowlist itself
//
async function getName(client, resolver, sender) {
  const domain = getDomain(sender);
  const root = parseRootDomain(domain);
  if (root === env.WEB_HOST || [config.vanityDomains].flat().includes(root))
    return null;
  if (await isAllowlisted(sender, client, resolver)) return null;
  return (await isAllowlisted(root, client, resolver)) ||
    (domain !== root && (await isAllowlisted(domain, client, resolver)))
    ? sender
    : domain;
}

//
// Puts a sender on the denylist for a while, and tells the admins, who can
// remove it
//
async function list(client, name, duration, why) {
  const key = `denylist:${name}`;
  // (one listed for longer already, e.g. by an admin or for a truth source's
  //  rejection, is not cut short: -1 is no expiry, -2 not listed)
  const left = await client.pttl(key);
  if (left !== -1 && left < duration)
    await client.set(key, true, 'PX', duration);
  const days = Math.round(duration / 86_400_000);
  logger.info(`${name} was denylisted for ${days} days: ${why}`, META);
  // (not waited for, and the sender stays listed if it cannot be sent)
  alert(
    `Sender denylisted for ${days} days: ${name}`,
    `<code>${encode(
      name
    )}</code> was put on the denylist for ${days} days: ${encode(
      why
    )}. <a href="${config.urls.web}/admin/denylist?key=${encodeURIComponent(
      name
    )}" target="_blank" rel="noopener noreferrer">Review or remove it</a>.`
  );
}

//
// Counts a report of a message as spam against its sender: `sender` is the
// From address that passed DMARC, with a DKIM signature of its own domain
// (`dkim`), `recipient` the address the reported copy was sent to and `time`
// when (all from its X-Forward-Email-Report field, see `parseHeader`), and
// `domain` the id of the domain of ours that address is at.  Mail our SMTP
// servers sent (`ours`) is never counted.
// Returns the name put on the denylist, if any, in a list.
//
async function recordReport(
  client,
  resolver,
  { sender, recipient, time, dkim, ours, domain: domainId }
) {
  if (
    !config.arf.senderBlock ||
    !client ||
    !sender ||
    !recipient ||
    dkim !== true ||
    ours ||
    !Number.isFinite(time)
  )
    return [];
  const group = await getOwner(domainId);
  if (!group) return [];
  const name = await getName(client, resolver, sender);
  if (!name) return [];
  const result = await client.eval(
    REPORT,
    3,
    ...getKeys(name),
    Date.now(),
    time,
    group,
    hashRecipient(recipient),
    config.arf.senderBlockWindow,
    config.arf.senderBlockReporters,
    Math.round(config.arf.senderBlockRatio * 100),
    config.arf.senderBlockMaxRecipients,
    config.arf.senderBlockMinAge
  );
  if (Number(result) !== 1) return [];
  await list(
    client,
    name,
    config.arf.senderBlockDuration,
    'several accounts reported its mail as spam'
  );
  return [name];
}

//
// Counts the recipients of a message whose sender is being watched: for mail
// that passes DMARC as that sender alone.  (Never throws.)
//
async function countRecipients(client, session) {
  if (!config.arf.senderBlock || !client) return;
  const sender = getAuthenticatedSender(session);
  if (!sender) return;
  try {
    const keys = [sender, getDomain(sender)].map((name) => getKeys(name));
    const watched = await client.mget(...keys.map((key) => key[0]));
    if (!watched.some(Boolean)) return;
    const recipients = (
      Array.isArray(session?.envelope?.rcptTo) ? session.envelope.rcptTo : []
    )
      .map((rcpt) => rcpt?.address)
      .filter((address) => typeof address === 'string' && address !== '')
      .map((address) => hashRecipient(address));
    if (recipients.length === 0) return;
    await Promise.all(
      keys
        .filter((_, i) => watched[i])
        .map((key) =>
          client.eval(
            RECEIVE,
            1,
            key[2],
            config.arf.senderBlockWindow,
            config.arf.senderBlockMaxRecipients,
            ...recipients
          )
        )
    );
  } catch (err) {
    fail(err);
  }
}

//
// Counts the addresses no one has that a message is to (`catchAll`, each
// with the id of its domain, from `getRecipients`) against its sender, who
// is put on the denylist once those are many at the domains of several
// paying owners (see above).  (Never throws.)
//
async function countTraps(client, resolver, session, catchAll) {
  if (
    !config.arf.senderBlockTraps ||
    !client ||
    !Array.isArray(catchAll) ||
    catchAll.length === 0
  )
    return;
  try {
    const sender = getAuthenticatedSender(session);
    if (
      !sender ||
      !hasAlignedDkim(session) ||
      !session.dmarc?.alignment?.spf?.result ||
      session.resolvedRootClientHostname === env.WEB_HOST
    )
      return;
    const name = await getName(client, resolver, sender);
    if (!name || name !== getDomain(sender)) return;
    const [traps, trapped] = getTrapKeys(name);
    const domains = new Map();
    for (const { address, domain } of catchAll) {
      if (typeof address !== 'string' || !domain) continue;
      const id = String(domain);
      if (!domains.has(id)) domains.set(id, []);
      domains.get(id).push(hashRecipient(address));
    }

    for (const [id, addresses] of domains) {
      const reached = await client.eval(
        TRAP,
        1,
        traps,
        config.arf.senderBlockTrapWindow,
        config.arf.senderBlockMaxRecipients,
        config.arf.senderBlockTrapAddresses,
        id,
        ...addresses
      );
      if (Number(reached) !== 1) continue;
      const owner = await getOwner(id);
      if (!owner) continue;
      const result = await client.eval(
        TRAPPED,
        1,
        trapped,
        owner,
        config.arf.senderBlockWindow,
        config.arf.senderBlockReporters
      );
      if (Number(result) !== 1) continue;
      await list(
        client,
        name,
        config.arf.senderBlockDuration,
        'it wrote to many addresses that no one has, at the domains of several accounts'
      );
      return;
    }
  } catch (err) {
    fail(err);
  }
}

//
// A sender one of our own mailboxes (at WEB_HOST) reported, e.g. with Report
// spam in our webmail: put on the denylist at once, for
// `config.arf.senderBlockDuration`, by the name it is counted by (see
// `getName`: the address when its domain is on the allowlist or a truth
// source, else its domain; never anything on the allowlist itself, nor our
// own), for mail a DKIM signature of its From domain passed for (as
// `recordReport` counts: else the From address may be someone else's).  The
// admins are told either way, of why nothing was done when it was not.
// Returns the name put on the denylist, if any, in a list.
//
async function blockReportedByUs(
  client,
  resolver,
  { sender, dkim, ours, onBehalf },
  reporter
) {
  let why;
  if (ours) why = 'it is mail our own SMTP servers sent';
  else if (onBehalf)
    why =
      "it was sent on someone else's behalf (its Reply-To is at another domain than its From address), e.g. through a document signing or invoicing platform whose every user's mail has that From address: report the account to the platform, or put its Reply-To address on the denylist";
  else if (!sender || dkim !== true)
    why =
      'its From address did not pass DMARC with a DKIM signature of its own domain, so it may not be its sender';
  const name = why ? null : await getName(client, resolver, sender);
  if (!why && !name) why = 'its sender is ours, or on the allowlist';
  if (why) {
    alert(
      `Spam report not acted on: ${sender || 'unknown sender'}`,
      `${encode(reporter)} reported mail from <code>${encode(
        sender || 'an unknown sender'
      )}</code> as spam, and nothing was put on the denylist: ${encode(why)}.`
    );
    return [];
  }

  await list(
    client,
    name,
    config.arf.senderBlockDuration,
    `${reporter} reported its mail as spam`
  );
  return [name];
}

module.exports = {
  recordReport,
  blockReportedByUs,
  fail,
  alert,
  countRecipients,
  countTraps,
  getKeys,
  getTrapKeys,
  REPORT,
  RECEIVE
};
