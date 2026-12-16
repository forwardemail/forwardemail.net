/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { isIP } = require('node:net');
const { domainToASCII } = require('node:url');

const Boom = require('@hapi/boom');
const isFQDN = require('is-fqdn');
const isSANB = require('is-string-and-not-blank');
const ms = require('ms');

const config = require('#config');
const Domains = require('#models/domains');

// DNS answers that say the name has no such record, as opposed to the
// lookup itself failing
const NO_RECORD = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN']);

// A domain's records are attacker-controlled input: a name server that is
// slow to answer does not hold a request open, and a zone stuffed with
// verification records does not become a long database query.
const LOOKUP_TIMEOUT = ms('8s');
const MAX_VERIFICATIONS = 5;

// An answer is kept in Redis for a minute, so that the same domain asked
// again (the apps ask at the address and again at the password) costs no
// lookups. The DNS answers themselves are kept by the resolver (Tangerine,
// in Redis too) for as long as their records allow.
const KEPT = ms('1m');
const keyFor = (domain) => `mail_route:${domain}`;
const VERIFICATION = /^[\da-z]{1,64}$/i;

// characters no domain name has
const NOT_A_NAME = /[\s/\\?#%:@[\]]/;

// the plans that have mailboxes to sign in to
const PAID_PLANS = ['enhanced_protection', 'team'];

function withTimeout(promise) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        const err = new Error('DNS lookup timed out');
        err.code = 'ETIMEOUT';
        reject(err);
      }, LOOKUP_TIMEOUT);
    })
  ]).finally(() => clearTimeout(timer));
}

// the most preferred mail exchanger, lowercase and without its final dot
function preferredExchange(records) {
  const [record] = (Array.isArray(records) ? records : [])
    .filter((record) => isSANB(record?.exchange))
    .sort((a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0));
  return record ? record.exchange.toLowerCase().replace(/\.$/, '') : '';
}

// the values of the domain's `forward-email-site-verification=` records,
// read as getTxtAddresses in the Domains model reads them
function verifications(records) {
  const values = new Set();
  for (const chunks of Array.isArray(records) ? records : []) {
    const record = (Array.isArray(chunks) ? chunks.join('') : '').trim();
    if (!record.startsWith(config.paidPrefix)) continue;
    const value = record.slice(config.paidPrefix.length).trim();
    if (VERIFICATION.test(value)) values.add(value);
  }

  return [...values].slice(0, MAX_VERIFICATIONS);
}

//
// Whether mail for a domain is handled by Forward Email. The mail apps ask
// this before a password is typed, so that a password for an address at
// another provider is never sent here. It takes a domain and no address, and
// needs no sign-in.
//
// The domain's MX and TXT records are looked up together, live, and it is
// "forwardemail" when either says so now:
//
//   - its most preferred mail exchanger is one of ours, or
//   - it carries the verification record of a domain on a paid plan here.
//     Some put another provider's filter in front of us, so their exchanger
//     is not ours, and their owners still sign in here.
//
// Nothing stored decides it alone: a domain that was verified here once and
// has since moved its mail away no longer has either record, and is "other".
// The database is only asked once the DNS already points here, with the
// name and the record's value together, so the answer says nothing about a
// domain that its own public DNS does not.
//
// "unknown" is for a lookup that failed: nothing can be said, and the apps
// then send no password.
//
async function mailRoute(ctx) {
  // (never kept by a browser or a proxy: the answer follows the DNS)
  ctx.set('Cache-Control', 'no-store');

  // A repeated parameter arrives as an array, and is refused. So is anything
  // with the characters of a URL or an address in it, which the conversion
  // to ASCII would otherwise cut off and pass ("example.com/path").
  const typed = isSANB(ctx.query.domain) ? ctx.query.domain.trim() : '';
  const domain = NOT_A_NAME.test(typed)
    ? ''
    : domainToASCII(typed.toLowerCase().replace(/\.$/, ''));
  if (domain.length > 253 || isIP(domain) || !isFQDN(domain))
    throw Boom.badRequest(ctx.translateError('INVALID_FQDN'));

  try {
    const kept = await ctx.client.get(keyFor(domain));
    if (kept === 'forwardemail' || kept === 'other') {
      ctx.body = { route: kept };
      return;
    }
  } catch (err) {
    ctx.logger.warn(err);
  }

  const route = await findRoute(ctx, domain);

  // ("unknown" is not kept: the next ask looks again)
  if (route !== 'unknown') {
    try {
      await ctx.client.set(keyFor(domain), route, 'PX', KEPT);
    } catch (err) {
      ctx.logger.warn(err);
    }
  }

  ctx.body = { route };
}

async function findRoute(ctx, domain) {
  // On a developer's own computer the domains are made up and in no DNS:
  // one that is registered in the local database is ours.
  if (config.env === 'development' && (await Domains.exists({ name: domain })))
    return 'forwardemail';

  const [mx, txt] = await Promise.allSettled([
    withTimeout(ctx.resolver.resolveMx(domain)),
    withTimeout(ctx.resolver.resolveTxt(domain))
  ]);

  if (
    mx.status === 'fulfilled' &&
    config.exchanges.includes(preferredExchange(mx.value))
  )
    return 'forwardemail';

  const values = txt.status === 'fulfilled' ? verifications(txt.value) : [];
  if (
    values.length > 0 &&
    (await Domains.exists({
      name: domain,
      verification_record: { $in: values },
      plan: { $in: PAID_PLANS }
    }))
  )
    return 'forwardemail';

  // Neither record points here. That is an answer only when both lookups
  // gave one: a failed lookup may have hidden the record that does.
  const answered = (result) =>
    result.status === 'fulfilled' || NO_RECORD.has(result.reason?.code);
  return answered(mx) && answered(txt) ? 'other' : 'unknown';
}

module.exports = mailRoute;
