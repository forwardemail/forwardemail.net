/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { isIP } = require('node:net');
const { Buffer } = require('node:buffer');
const punycode = require('node:punycode');

const RE2 = require('re2');
const isBase64 = require('is-base64');
const isFQDN = require('is-fqdn');
const isSANB = require('is-string-and-not-blank');
const ms = require('ms');
const pMapSeries = require('p-map-series');
const regexParser = require('regex-parser');
const { boolean } = require('boolean');
const { isURL } = require('@forwardemail/validator');

const _ = require('#helpers/lodash');
const Aliases = require('#models/aliases');
const Domains = require('#models/domains');
const SMTPError = require('#helpers/smtp-error');
const config = require('#config');
const env = require('#config/env');
const emailHelper = require('#helpers/email');
const getErrorCode = require('#helpers/get-error-code');
const i18n = require('#helpers/i18n');
const getForwardingConfiguration = require('#helpers/get-forwarding-configuration');
const getKeyInfo = require('#helpers/get-key-info');
const getMaxForwardedAddresses = require('#helpers/get-max-forwarded-addresses');
const getUsernameVariants = require('#helpers/get-username-variants');
const isEmail = require('#helpers/is-email');
const isExpiredOrNewlyCreated = require('#helpers/is-expired-or-newly-created');
const isRetryableError = require('#helpers/is-retryable-error');
const logger = require('#helpers/logger');
const parseAddresses = require('#helpers/parse-addresses');
const parseHostFromDomainOrAddress = require('#helpers/parse-host-from-domain-or-address');
const parseRootDomain = require('#helpers/parse-root-domain');
const parseUsername = require('#helpers/parse-username');
const { decrypt } = require('#helpers/encrypt-decrypt');

//
// The email addresses a free-plan domain's records forward to, to tell why
// its mail is refused: "address", "name:address" and "/regex/:address" (not
// ignored names, webhooks, including "https://user:pass@host", domains, "$1"
// or "%" routing, or the domain itself), at most as many as one address can
// forward to
//
function getRecordEmails(addresses, rootDomain) {
  return _.uniq(
    addresses
      .filter((element) => !element.startsWith('!') && !element.includes('://'))
      .map((element) =>
        element.slice(element.lastIndexOf(':') + 1).toLowerCase()
      )
      .filter((addr) => {
        if (/[$%]/.test(addr) || addr.indexOf('@') !== addr.lastIndexOf('@'))
          return false;
        // (an odd record cannot keep its mail from being answered)
        try {
          if (!isEmail(addr)) return false;
          const host = punycode.toASCII(addr.slice(addr.indexOf('@') + 1));
          return host !== rootDomain && !host.endsWith(`.${rootDomain}`);
        } catch {
          return false;
        }
      })
  ).slice(0, config.maxForwardedAddresses);
}

//
// Tells those addresses why a free-plan domain's mail is refused (`err`, as
// the MX server answers it, with links to click), or will be (`err.isNotice`),
// so it does not go unnoticed: once a month each address, and once a month
// each domain an email was sent for, so that changing its records does not
// reach other addresses (a check that could not finish, and a notice, are
// told apart, so they do not keep a refusal found later from being told; if
// an email cannot be sent, a message an hour or more later tries again)
//
function tellWhyRefused(client, addresses, rootDomain, err) {
  const emails = getRecordEmails(addresses, rootDomain);
  if (emails.length === 0) return;
  const prefix = err.isNotice
    ? 'new_domain_notice'
    : err.isCheckUnavailable
    ? 'abuse_prevention_unavailable'
    : 'abuse_prevention';
  const domainKey = `${prefix}_domain:${rootDomain}`;
  client
    .set(domainKey, true, 'PX', ms('30d'), 'NX')
    .then(async (claimed) => {
      if (claimed !== 'OK') return;
      let sent = 0;
      let failed = false;
      await pMapSeries(emails, async (addr) => {
        const key = `${prefix}:${addr}`;
        try {
          if ((await client.set(key, true, 'PX', ms('30d'), 'NX')) !== 'OK')
            return;
          await emailHelper({
            template: 'alert',
            message: {
              subject: err.isNotice
                ? `Upgrade or move ${rootDomain} before ${err.date}`
                : `Emails blocked via abuse prevention: ${rootDomain}`,
              to: addr
            },
            locals: {
              message: `${
                err.html || _.escape(err.message)
              }  Paid plans start at only $3/mo for unlimited domains, mailboxes, and more.`,
              locale: 'en'
            }
          });
          sent++;
        } catch (_err) {
          failed = true;
          await client.set(key, true, 'PX', ms('1h'), 'XX').catch(() => {});
          logger.fatal(_err, { addr, rootDomain });
        }
      });
      // (none sent, e.g. each address was told of another domain: it is not
      //  kept from being told once one can be)
      if (failed) await client.set(domainKey, true, 'PX', ms('1h'), 'XX');
      else if (sent === 0) await client.del(domainKey);
    })
    .catch((_err) => logger.fatal(_err, { rootDomain }));
}

//
// Queues the addresses a free plan domain's records forward to for the
// one-time email about what the service includes (jobs/free-plan-intro.js
// sends it, at most once per address, and only while a limit is set)
//
function queueFreePlanIntro(client, addresses, rootDomain) {
  if (!(config.freePlanIntroLimit > 0)) return;
  const emails = getRecordEmails(addresses, rootDomain);
  if (emails.length === 0) return;
  // (the job empties the queue each hour; it expires by itself if the job
  //  is not running, so it cannot grow without end)
  client
    .pipeline()
    .sadd(
      config.freePlanIntroQueue,
      emails.map((addr) => `${rootDomain} ${addr}`)
    )
    .pexpire(config.freePlanIntroQueue, ms('3h'))
    .exec()
    .catch((err) => logger.fatal(err, { rootDomain }));
}

function parseFilter(address) {
  address = parseAddresses(address)[0];
  const index = address.indexOf('+');
  // (all of it, e.g. "shop+2024" of "user+shop+2024@example.com")
  return index === -1 ? '' : address.slice(index + 1, address.lastIndexOf('@'));
}

// <https://github.com/pdl/regexp-capture-interpolation/blob/fbe04423b37699c2d653d9bc57b085c24dfe1c75/lib/index.js#L92>
const REGEX_INTERPOLATED_DOLLAR = new RE2(/(\$)([1-9]\d*|[$&`'])/);

//
// re2 1.22.1 aborts the process when the result of `replace` is too large
// for a string (GHSA-8hcv-x26h-mcgp), and with a global regular expression
// whose template has many `$` tokens (`$&`, `` $` ``, `$'` and `$<name>` each insert up to
// the whole username, at every match) the result grows with the square of
// the username: a domain's TXT record chooses both, and any sender chooses
// the username.  So a replacement that could produce more than this is
// refused before it runs (no address it makes can be over 254 octets anyway).
//
const MAX_REGEX_REPLACEMENT_LENGTH = 1024 * 1024;

function getMaxReplacementLength(regex, target, input) {
  // (each token starts with "$", so counting them is never fewer than there
  // are, and is linear: a pattern for `$<name>` such as /<[^>]*>/ took time in
  // the square of a target with many "$<" and no ">")
  const tokens = target.split('$').length - 1;
  const matches = regex.global ? input.length + 1 : 1;
  return matches * (target.length + tokens * input.length) + input.length;
}

//
// Domains whose DNS is re-checked before their mail is refused as "does not
// exist". The Ubuntu team domains have intermittently been answered without
// their site verification TXT record or MX (their nameservers are not
// consistent), which refused mail to existing members with a permanent 550 and
// had mailing lists count bounces for them. For these domains an incomplete
// answer is looked up again without our DNS cache, and if it is still
// incomplete the sender is told to retry later (421) instead.
//
const DNS_RECHECK_DOMAINS = new Set(Object.keys(config.ubuntuTeamMapping));

//
// Read the `forward-email=` values and `forward-email-site-verification=`
// values from TXT records (each record an array of chunks, as resolveTxt
// returns them).  The values that were decrypted are also added to
// `encryptedValues`: a value made by `/encrypt` is not bound to a domain,
// so anyone can publish a copy of another domain's, and what it decrypts to
// must never be quoted back.
//
function parseTxtRecords(
  records,
  validRecords,
  verifications,
  encryptedValues
) {
  for (let i = 0; i < records.length; i++) {
    records[i] = records[i].join('').trim(); // join and trim chunks together
    if (records[i].indexOf(`${config.recordPrefix}=`) === 0) {
      let value = records[i].replace(`${config.recordPrefix}=`, '');
      if (isBase64(value)) {
        try {
          value = decrypt(
            Buffer.from(value, 'base64').toString('utf8'),
            env.TXT_ENCRYPTION_KEY
          );
          encryptedValues.add(value);
        } catch (err) {
          logger.debug(err);
          try {
            value = decrypt(
              Buffer.from(value, 'base64').toString('hex'),
              env.TXT_ENCRYPTION_KEY
            );
            encryptedValues.add(value);
          } catch (err) {
            logger.debug(err);
          }
        }
      }

      validRecords.push(value);
    }

    if (records[i].indexOf(`${config.recordPrefix}-site-verification=`) === 0)
      verifications.push(
        records[i].replace(`${config.recordPrefix}-site-verification=`, '')
      );
  }
}

//
// Look up a domain's TXT and MX records again, bypassing our DNS cache.
// Returns the TXT records (empty when there is no MX, as in the first
// lookup), or null when the lookup itself failed.
//
async function lookupRecordsWithoutCache(resolver, domain, answers) {
  try {
    const [txt, mx] = await Promise.all([
      resolver.resolveTxt(domain, { purgeCache: true }),
      resolver.resolveMx(domain, { purgeCache: true })
    ]);
    answers.txt = (txt || []).map((r) =>
      Array.isArray(r) ? r.join('') : String(r)
    );
    answers.mx = (mx || []).map((r) => `${r.priority} ${r.exchange}`);
    if (!mx || mx.length === 0) return [];
    return txt || [];
  } catch (err) {
    answers.error = `${err.code || err.name}: ${err.message}`;
    return null;
  }
}

// Recursive IMAP/address expansion remains compatible with legitimate
// multi-hop forwarding, but cannot be unlimited: user-controlled regex
// substitutions can otherwise grow a new local-part exponentially.  Combined
// with the RFC mailbox-length cap below, ten lookups prevent worker exhaustion.
const MAX_RECURSIVE_FORWARDING_DEPTH = 10;
const MAX_FORWARDING_ADDRESS_LENGTH = 254;
const RECURSION_DEPTHS = new WeakMap();
//
// The depth limit alone still let each level look up every address the level
// above returned: a record such as
// "/^(.*)$/:$1a@example.com,/^(.*)$/:$1b@example.com" doubles the lookups at
// each level (and the address limit below is only checked once a whole level
// is done), and records written as a graph whose addresses share the ones
// below them do the same without any regular expression (each address is
// looked up again for each path to it). So one budget of lookups is shared
// by all an address expands to, and an address past it is forwarded as it
// is, as one past the depth limit is. The budget is 100 lookups and two more
// for each address the domain lets the address be forwarded to (a domain
// counts up to as many addresses as an alias may have recipients, and a paid
// domain with longer lists can raise its limit).
//
const MAX_RECURSIVE_LOOKUPS = 100;
const MAX_LEVEL_LENGTH = 1000;
//
// (a lookup of an address that stores mail and is forwarded nowhere, such as
// a mailbox in a list of lists of mailboxes, adds nothing to forward: so many
// of those are not counted against the budget)
//
const MAX_MAILBOX_LOOKUPS = 1000;
const RECURSION_BUDGETS = new WeakMap();

async function getForwardingAddresses(
  address,
  recursive = [],
  ignoreBilling = false,
  session
) {
  const recursionDepth = RECURSION_DEPTHS.get(recursive) || 0;
  const recursionBudget = RECURSION_BUDGETS.get(recursive) || { lookups: 0 };
  let hasIMAP = false;
  let aliasPublicKey = false;
  let aliasSmimeCertificate = false;
  let aliasHasWkdDisabled = false;
  let vacationResponder = false;
  let aliasIds;
  // (the id of the address's domain when no record names the address and
  //  its mail goes where the domain's catch-all sends it, see below)
  let domainId;
  let catchAllDomain;
  let hasGlobalHost = false;
  const domain = parseHostFromDomainOrAddress(address);

  const rootDomain = parseRootDomain(domain);

  //
  // compute the recipient subdomain label(s) below the registrable root domain
  // (used for opt-in subdomain-aware regex substitution via %SUBDOMAIN%/%HOST%)
  //
  // e.g. for "a.b.testdomain.com" with root "testdomain.com" -> subdomain is "a.b"
  // e.g. for the apex "testdomain.com" -> subdomain is "" (empty string)
  //
  // NOTE: this is purely additive and does not affect DNS resolution nor the
  //       matching of any existing forward-email records (which match the
  //       local-part/username exactly as before).  it applies equally to the
  //       free/TXT plan and the paid plan, since paid-plan alias mappings flow
  //       through this same substitution block via `body.mapping`.
  //
  let subdomain = '';
  if (
    !isIP(domain) &&
    domain !== rootDomain &&
    domain.endsWith(`.${rootDomain}`)
  )
    subdomain = domain.slice(
      0,
      Math.max(0, domain.length - rootDomain.length - 1)
    );

  // if it is a truth source then don't bother fetching (e.g. gmail)
  // if domain/subdomain mismatch
  // if not an ip
  let records = [];

  //
  // whether the recipient host is a subdomain of its registrable root domain
  // (used to opt-in to the wildcard root-domain TXT fallback below)
  //
  const isSubdomain =
    !isIP(domain) &&
    domain !== rootDomain &&
    domain.endsWith(`.${rootDomain}`) &&
    !config.truthSources.has(rootDomain);

  //
  // wildcard subdomain forwarding is OPT-IN and PAID-PLAN ONLY:
  //
  // it only applies when the registrable root domain exists in our system on a
  // paid plan (enhanced_protection or team) AND has explicitly enabled the
  // `allow_subdomain_forwarding` setting (Domain > Settings).  it never applies
  // to the free plan (which has no Domain document to opt-in with).
  //
  // IMPORTANT (anti-hijack): the existence of a same-named Domain document does
  // NOT by itself grant inheritance.  Multiple accounts can add the same
  // `name` (e.g. "example.com"); ownership is only proven by the apex
  // publishing `forward-email-site-verification=<verification_record>` in DNS.
  // The flag below is therefore used ONLY to decide whether it is worth
  // deferring a "not configured" error and reading the apex TXT records.  The
  // actual inheritance is gated later by matching the apex's verification TXT
  // value(s) against a paid, opt-in Domain's UNIQUE `verification_record`.
  //
  // we only perform this (indexed, lean) existence check when the recipient is
  // actually a subdomain, so there is zero added cost for apex/free/truth-source
  // mail.
  //
  let allowSubdomainForwarding = false;
  if (isSubdomain) {
    const optInExists = await Domains.exists({
      name: rootDomain,
      plan: { $in: ['enhanced_protection', 'team'] },
      allow_subdomain_forwarding: true
    });
    if (optInExists) allowSubdomainForwarding = true;
  }

  //
  // if the EXACT host lookup fails as "not configured" (ENODATA/ENOTFOUND or a
  // non-retryable error) AND the recipient is on a subdomain, we defer the
  // error here instead of throwing immediately, so the root-domain TXT
  // fallback can run (a subdomain very commonly has NO TXT records of its own,
  // which is precisely the wildcard case).  the deferred error is rethrown
  // later if the root domain also yields nothing, preserving existing behavior.
  //
  let exactHostError = null;
  if (
    !isIP(domain) &&
    (domain !== rootDomain || !config.truthSources.has(rootDomain))
  ) {
    try {
      records = await this.resolver.resolveTxt(domain);
    } catch (err) {
      logger.warn(err, { address });
      // support retries
      // TODO: rewrite `err.response` and `err.message` if either/both start with diagnostic code
      err.responseCode = getErrorCode(err);

      if (
        err.code === 'ENOTFOUND' ||
        err.code === 'ENODATA' ||
        !isRetryableError(err)
      )
        err.notConfigured = true;

      if (isSubdomain && allowSubdomainForwarding && err.notConfigured) {
        exactHostError = err;
        records = [];
      } else if (DNS_RECHECK_DOMAINS.has(domain) && err.notConfigured) {
        // looked up again below, without our DNS cache
        records = [];
      } else {
        throw err;
      }
    }

    try {
      // skip the MX probe entirely if we already deferred a "not configured"
      // error for a subdomain (records is empty and we will try the root next)
      const mxRecords = exactHostError
        ? []
        : await this.resolver.resolveMx(domain);

      if (!mxRecords || mxRecords.length === 0) {
        records = [];
      } else {
        // let hasExchanges = false;
        // for (const record of mxRecords) {
        //   hasExchanges = config.exchanges.some(
        //     (exchange) => exchange === record.exchange.toLowerCase()
        //   );
        //   if (hasExchanges) break;
        // }
        // if (!hasExchanges) records = [];
      }
    } catch (err) {
      // support retries
      // TODO: rewrite `err.response` and `err.message` if either/both start with diagnostic code
      logger.warn(err, { address });

      if (err.code === 'ENOTFOUND' || err.code === 'ENODATA') {
        records = [];
      } else {
        // support retries
        // TODO: rewrite `err.response` and `err.message` if either/both start with diagnostic code
        err.responseCode = getErrorCode(err);
        throw err;
      }
    }
  }

  // dns TXT record must contain `forward-email=` prefix
  const validRecords = [];

  // verifications must start with `forward-email-site-verification=` prefix
  const verifications = [];

  // the values of `validRecords` that were decrypted
  const encryptedValues = new Set();

  // the host whose DNS published the verification value (the recipient's own
  // host, or its root domain when a subdomain inherits the root's forwarding)
  let verificationHost = domain;

  // add support for multi-line TXT records
  parseTxtRecords(records, validRecords, verifications, encryptedValues);

  //
  // wildcard subdomain fallback (opt-in by virtue of being a subdomain):
  //
  // if the recipient is on a subdomain (e.g. "anything.testdomain.com") and the
  // EXACT host lookup produced NO `forward-email=` records and NO
  // `forward-email-site-verification=` records, then fall back to the
  // registrable root domain's TXT records (e.g. "testdomain.com").
  //
  // this lets an admin publish a SINGLE record at the apex that transparently
  // covers every subdomain ("any wildcard subdomain"), e.g. the paid plan's
  // apex `forward-email-site-verification=...` record, without requiring a DNS
  // wildcard TXT entry (`*.testdomain.com`).
  //
  // it is intentionally narrow so existing setups are never altered:
  //   - OPT-IN, PAID-PLAN ONLY (gated by `allowSubdomainForwarding` above);
  //     it never applies to the free plan
  //   - only fires for subdomains (`domain !== rootDomain`)
  //   - only fires when the exact host had ZERO relevant records, so any
  //     per-subdomain record continues to take precedence exactly as before
  //   - ONLY the apex `forward-email-site-verification=` ownership/mapping is
  //     inherited; plain `forward-email=` apex rules are intentionally NOT
  //     applied to subdomains (conservative: an apex's regex/alias rules do
  //     not silently spill onto every subdomain), and all other TXT records
  //     are ignored
  //   - inheritance is granted ONLY when a paid, opt-in Domain's unique
  //     `verification_record` matches a `forward-email-site-verification=`
  //     value published at the apex (verified ownership; anti-hijack)
  //
  if (
    isSubdomain &&
    allowSubdomainForwarding &&
    validRecords.length === 0 &&
    verifications.length === 0
  ) {
    let rootRecords = [];
    try {
      rootRecords = await this.resolver.resolveTxt(rootDomain);
    } catch (err) {
      // a missing root record is not fatal here; treat as "nothing to inherit"
      logger.debug(err, { address });
      if (
        err.code !== 'ENOTFOUND' &&
        err.code !== 'ENODATA' &&
        isRetryableError(err)
      ) {
        err.responseCode = getErrorCode(err);
        throw err;
      }
    }

    //
    // first pass: capture the apex's single `forward-email-site-verification=`
    // value WITHOUT trusting it yet.
    //
    // a correctly configured domain publishes exactly ONE
    // `forward-email-site-verification=` value at its apex (the value is unique
    // per Domain document, and `get-forwarding-configuration` resolves the
    // owning domain by that single value; multiple values are rejected with a
    // 421 elsewhere).  We therefore capture the FIRST such value and treat it
    // as the apex's verification record.
    //
    // NOTE (conservative): plain `forward-email=` apex rules are deliberately
    // NOT collected/inherited here - only the hosted site-verification mapping
    // flows down to subdomains.
    //
    let rootVerification;
    for (let i = 0; i < rootRecords.length; i++) {
      rootRecords[i] = rootRecords[i].join('').trim();

      if (
        !rootVerification &&
        rootRecords[i].indexOf(`${config.recordPrefix}-site-verification=`) ===
          0
      )
        rootVerification = rootRecords[i].replace(
          `${config.recordPrefix}-site-verification=`,
          ''
        );
    }

    //
    // anti-hijack ownership check:
    //
    // only inherit the apex configuration if a PAID, opt-in Domain in our system
    // is actually VERIFIED for this root domain - i.e. its UNIQUE
    // `verification_record` equals the single `forward-email-site-verification=`
    // value currently published at the apex.  Because `verification_record`
    // is unique per Domain document, this binds inheritance to the party that
    // demonstrably controls the apex DNS, so a same-named squatter document can
    // never be selected.  (The free plan has no verification_record and is
    // therefore never eligible.)
    //
    const verifiedOwner = rootVerification
      ? await Domains.findOne({
          name: rootDomain,
          plan: { $in: ['enhanced_protection', 'team'] },
          allow_subdomain_forwarding: true,
          verification_record: rootVerification
        })
          .select('id')
          .lean()
          .exec()
      : null;

    if (verifiedOwner) {
      verifications.push(rootVerification);
      verificationHost = rootDomain;
    }

    //
    // if the EXACT host lookup had thrown a deferred "not configured" error and
    // the root domain also yielded nothing relevant (or no verified paid owner
    // matched), rethrow the original error so behavior is identical to before
    // for genuinely-unconfigured subdomains.
    //
    if (
      exactHostError &&
      validRecords.length === 0 &&
      verifications.length === 0
    )
      throw exactHostError;
  }

  //
  // an incomplete answer for a domain that is re-checked (see
  // DNS_RECHECK_DOMAINS): look it up again without our DNS cache, and if it is
  // still missing its records, have the sender retry later instead of
  // refusing the address as if it did not exist
  //
  if (
    DNS_RECHECK_DOMAINS.has(domain) &&
    validRecords.length === 0 &&
    verifications.length === 0
  ) {
    const answers = {};
    const freshRecords = await lookupRecordsWithoutCache(
      this.resolver,
      domain,
      answers
    );
    if (freshRecords)
      parseTxtRecords(
        freshRecords,
        validRecords,
        verifications,
        encryptedValues
      );

    logger.warn(
      new Error(
        `DNS for ${domain} was missing its forwarding records${
          verifications.length > 0 || validRecords.length > 0
            ? ' (found on a fresh lookup)'
            : ' (still missing on a fresh lookup)'
        }`
      ),
      { address, dns: answers }
    );

    if (validRecords.length === 0 && verifications.length === 0)
      throw new SMTPError(
        `DNS for ${domain} did not return its forwarding records, please try again later`,
        // (already logged above; a recursive lookup does not log it again)
        { responseCode: 421, isDnsRecheck: true }
      );
  }

  // check if we have a specific redirect and store global redirects (if any)
  // get username from recipient email address
  // (e.g. user@example.com => hello)
  const username = isEmail(address) ? parseUsername(address) : false;

  //
  // the forms of the username that names and regular expressions in the
  // records are matched with: the punycode one first (the only one they were
  // matched with before, so whatever matched before matches the same way),
  // then the Unicode one, NFC normalized, so that "fællestest:…" or a
  // regular expression for "fællestest" matches too (#619)
  //
  const usernameVariants = username
    ? [
        ...new Set([
          username,
          ...getUsernameVariants(parseUsername.parseUnicodeUsername(address))
        ])
      ]
    : [];

  //
  // store if the domain was bad and not on paid plan (required for bad domains)
  //
  let badDomainExtension = true;
  for (const tld of config.goodDomains) {
    if (rootDomain.endsWith(`.${tld}`)) {
      badDomainExtension = false;
      break;
    }
  }

  if (!badDomainExtension) {
    for (const tld of config.restrictedDomains) {
      if (rootDomain === tld || rootDomain.endsWith(`.${tld}`)) {
        badDomainExtension = false;
        break;
      }
    }
  }

  let isFreePlanDomain = true;
  let isPastDue = false;

  if (verifications.length > 0 && username) {
    if (verifications.length > 1)
      throw new SMTPError(
        // TODO: we may want to replace with "Invalid Recipients"
        `Domain ${domain} has multiple verification TXT records of "${config.recordPrefix}-site-verification" and should only have one`,
        { responseCode: 421 }
      );

    // TODO: cache responses in redis and purge on web-side changes

    // if there was a verification record then perform lookup
    const body = await getForwardingConfiguration({
      verificationRecord: verifications[0],
      domainName: verificationHost,
      username,
      usernameVariants,
      ignoreBilling,
      client: this.client
    });

    // if it was not empty then it was not a free domain
    if (!_.isEmpty(body)) isFreePlanDomain = false;
    if (isSANB(body.domain_id)) domainId = body.domain_id;
    if (body.is_past_due) isPastDue = true;

    // body = {
    //   has_imap: boolean,
    //   mapping: array
    // }
    hasIMAP = boolean(body.has_imap);
    if (hasIMAP) badDomainExtension = false;
    if (isSANB(body.alias_public_key)) {
      try {
        const keyInfo = await getKeyInfo(body.alias_public_key);
        aliasPublicKey = keyInfo.publicKey;
      } catch (err) {
        logger.fatal(err);
      }
    }

    // S/MIME certificate handling
    if (isSANB(body.alias_smime_certificate)) {
      aliasSmimeCertificate = body.alias_smime_certificate;
    }

    // WKD opt-out
    if (body.alias_has_wkd_disabled) {
      aliasHasWkdDisabled = true;
    }

    if (_.isObject(body.vacation_responder))
      vacationResponder = body.vacation_responder;

    if (
      body.alias_ids &&
      Array.isArray(body.alias_ids) &&
      body.alias_ids.length > 0
    )
      aliasIds = body.alias_ids;
    // body is an Array of records that are formatted like TXT records
    if (_.isArray(body.mapping) && body.mapping.length > 0) {
      // update that domain was bad but on paid plan so OK
      badDomainExtension = false;

      // combine with any existing TXT records (ensures graceful DNS propagation)
      for (const element of body.mapping) {
        validRecords.push(element);
      }
    }
  }

  // join multi-line TXT records together and replace double w/single commas
  const record = validRecords.join(',').replace(/,+/g, ',').trim();

  // if the record was blank then throw an error
  if (!isSANB(record) && !hasIMAP) {
    // (the sender retries, so the mail arrives once the domain is paid for)
    if (isPastDue)
      throw new SMTPError(
        `${address} is temporarily unavailable, please try again later`,
        {
          responseCode: 421,
          bounceCategory: 'policy',
          ignore_hook: true,
          notConfigured: true
        }
      );
    throw new SMTPError(`${address} does not exist`, {
      responseCode: 550,
      ignore_hook: true,
      notConfigured: true
    });
  }

  // e.g. user@example.com => user@gmail.com
  // record = "forward-email=hello:user@gmail.com"
  // e.g. hello+test@example.com => user+test@gmail.com
  // record = "forward-email=hello:user@gmail.com"
  // e.g. *@example.com => user@gmail.com
  // record = "forward-email=user@gmail.com"
  // e.g. *+test@example.com => user@gmail.com
  // record = "forward-email=user@gmail.com"

  //
  // (one pass from left to right: splitting off one entry and recursing on a
  // copy of the rest was quadratic in the length of the record)
  //
  function splitString(str) {
    //
    // the regex terminator is the colon after the closing slash+flags, found
    // by checking all possible flag endings: /gi:, /ig:, /g:, /i:, /:
    // this must handle regex patterns that contain commas (e.g. {0,1})
    // and patterns that contain literal ",/" inside character classes
    //
    const SPLIT_REGEX_FLAG_ENDINGS = ['/gi:', '/ig:', '/g:', '/i:', '/:'];
    // next index of each ending (-1 for none), looked up again only once an
    // entry starts past it
    const nextEnding = new Map();
    const entries = [];
    let start = 0;
    for (;;) {
      if (str.startsWith('/', start)) {
        //
        // we find the EARLIEST (leftmost) occurrence of any ending to ensure
        // we split at the first regex's boundary, not a later regex's ending
        //
        let index = -1;
        let bestPos = Number.POSITIVE_INFINITY;
        for (const ending of SPLIT_REGEX_FLAG_ENDINGS) {
          let pos = nextEnding.get(ending);
          if (pos === undefined || (pos !== -1 && pos < start)) {
            pos = str.indexOf(ending, start);
            nextEnding.set(ending, pos);
          }

          if (pos !== -1 && pos !== start && pos < bestPos) {
            bestPos = pos;
            index = pos + ending.length - 1; // point to the ':'
          }
        }

        //
        // if we found a valid regex ending, find the next comma AFTER
        // the full regex entry (regex + colon + recipient address)
        // if we did not find a valid ending, the rest is one entry
        // (this avoids splitting on commas inside the regex pattern,
        // e.g. commas inside character classes)
        //
        const lastComma = index === -1 ? -1 : str.indexOf(',', index);
        if (lastComma === -1) {
          entries.push(str.slice(start));
          return entries;
        }

        entries.push(str.slice(start, lastComma));
        if (lastComma === str.length - 1) return entries;
        start = lastComma + 1;
        continue;
      }

      const comma = str.indexOf(',', start);
      if (comma === -1) {
        entries.push(str.slice(start));
        return entries;
      }

      entries.push(str.slice(start, comma));
      start = comma + 1;
    }
  }

  //
  // each record is split on its own: an entry that does not end (e.g. "/x:")
  // must not run on into the next record, which may be a copy of another
  // domain's encrypted record, and then be quoted in an error
  //
  const encryptedEntries = new Set();
  const addresses = _.uniq(
    _.compact(
      validRecords.flatMap((value) => {
        const entries = splitString(
          String(value).replace(/,+/g, ',').trim()
        ).map((str) => str.trim());
        if (encryptedValues.has(value))
          for (const entry of entries) encryptedEntries.add(entry);
        return entries;
      })
    )
  );

  if (addresses.length === 0 && !hasIMAP)
    throw new SMTPError(
      // TODO: we may want to replace with "Invalid Recipients"
      `${address} domain of ${domain} has zero forwarded addresses configured in the TXT record with "${config.recordPrefix}"`,
      { responseCode: 421 }
    );

  /*
  //
  // we also need to maintain a counter for the # of unique domains per email on free plan being used
  // (e.g. in an attempt to mitigate spam/fraud and shadowban/silent ban users)
  //
  if (addresses.length > 0 && isFreePlanDomain) {
    const emails = addresses.filter((addr) => isEmail(addr));
    if (emails.length > 0) {
      pMapSeries(emails, async (email) => {
        const key = `free_plan:${revHash(email.toLowerCase())}`;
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
        if (!json.domains.includes(rootDomain)) json.domains.push(rootDomain);
        json.email = email;

        // rudimentary email alert to admins if we detect the count was >= 10
        if (!json.sent && json.domains.length >= 10) {
          json.sent = true;

          // log fatal error email alert to admins
          const err = new TypeError(
            `${email} being forwarded to from ${json.domains.length} domains on free plan`
          );
          err.isCodeBug = true;
          err.domains = json.domains;
          logger.fatal(err);
        }

        await this.client.set(key, safeStringify(json), 'PX', ms('90d'));
      })
        .then()
        .catch((err) => logger.fatal(err));
    }
  }
  */

  //
  // if the domain recently was expired or newly created in the background
  // and alert admins if we need to mitigate and shadow ban the user
  // (we have seen abuse actors do this on paid plans with fraudulent cards)
  //
  // (on the free plan, a new name registered within the past 90 days is let
  //  through; one that was in use before is not)
  //
  logger.debug('checking root domain', { rootDomain });

  // wrap with try/catch in case of unknown errors with the whois lookup
  let obj;
  try {
    obj = await isExpiredOrNewlyCreated(rootDomain, this.client, {
      allowNewDomain: isFreePlanDomain
    });
  } catch (err) {
    err.isCodeBug = true;
    logger.fatal(err);
  }

  // detect if abuse prevention is required
  if (obj?.err) {
    const emails = addresses.filter((addr) => isEmail(addr));
    // (the addresses its records forward to are told why: also while it
    //  could not be checked, and for "name:address" records)
    if (isFreePlanDomain) {
      tellWhyRefused(this.client, addresses, rootDomain, obj.err);
    } else if (emails.length > 0) {
      try {
        // cache on a per domain basis for 30d
        const key = `abuse_prevention:${rootDomain}`;
        const cache = await this.client.get(key);
        if (!cache) {
          await this.client.set(key, true, 'PX', ms('30d'));
          await emailHelper({
            template: 'alert',
            message: {
              subject: `Possible paid plan abuse: ${rootDomain}`,
              to: config.alertsEmail
            },
            locals: {
              message: `<pre><code>${emails.join('<br />')}</code></pre>`,
              locale: 'en'
            }
          });
        }
      } catch (err) {
        logger.fatal(err, { rootDomain, obj, isFreePlanDomain });
      }
    }

    //
    // (whatever its record forwards to: "name:address", a webhook or another
    //  domain, as much as a plain address; otherwise a name taken over after
    //  it expired gets mail for its old addresses with a record such as
    //  "password-reset:someone@example.com")
    //
    if (isFreePlanDomain) throw obj.err;
  } else if (obj?.notice && isFreePlanDomain) {
    //
    // A new domain that needs a paid plan only from a later date (see
    // `config.newDomainNoticeEndsAt`) is let through until then, and the
    // addresses its records forward to are told, so there is time to upgrade
    // or move
    //
    tellWhyRefused(this.client, addresses, rootDomain, obj.notice);
  } else if (isFreePlanDomain && addresses.length > 0) {
    queueFreePlanIntro(this.client, addresses, rootDomain);
  }

  // store if address is ignored or not
  let ignored = false; // 250
  let softRejected = false; // 421
  let hardRejected = false; // 550

  // store if we have a forwarding address or not
  let forwardingAddresses = [];

  // store if we have a global redirect or not
  const globalForwardingAddresses = [];

  //
  // the form of the username the records are matched with: as before (in
  // punycode) when a record names it that way, so whatever got the mail
  // before still does, otherwise its other forms (so "fællestest:…" gets
  // mail to it, #619)
  //
  let isUsername = () => false;
  // (and regular expressions are tested with the forms it is matched with)
  let matchedUsernames = usernameVariants;
  if (username) {
    const names = [];
    for (const element of addresses) {
      if (!_.isString(element)) continue;
      const value = element.trim().replace(/^!{1,3}/, '');
      if (value.startsWith('/')) continue;
      const index = value.indexOf(':');
      names.push(index === -1 ? value : value.slice(0, index));
    }

    const isNamedAsBefore = names.some(
      (name) => name.toLowerCase() === username
    );
    if (isNamedAsBefore) matchedUsernames = [username];
    isUsername = isNamedAsBefore
      ? (name) => _.isString(name) && name.toLowerCase() === username
      : (name) =>
          _.isString(name) &&
          (usernameVariants.includes(name.toLowerCase()) ||
            usernameVariants.includes(
              getUsernameVariants.normalizeUsername(name)
            ));
  }

  for (let element of addresses) {
    // convert addresses to lowercase
    const lowerCaseAddress = element.toLowerCase();

    // (how an error or an alert may quote this entry)
    const quoted = encryptedEntries.has(element) ? '[encrypted record]' : null;

    // must start with / and end with /: and not have the same index for the last index
    // forward-email=/^(support|info)$/:user+$1@gmail.com
    // -> would forward to user+support@gmail.com if email sent to support@

    // it either ends with:
    // "/gi:"
    // "/ig:"
    // "/g:"
    // "/i:"
    // "/:"
    //
    const REGEX_FLAG_ENDINGS = ['/gi:', '/ig:', '/g:', '/i:', '/:'];
    const hasTwoSlashes = element.lastIndexOf('/') !== element.indexOf('/');

    // regex ignore support
    let wasIgnoredRegex = false;
    // ! -> 250
    if (element.startsWith('!/')) {
      element = element.slice(1);
      wasIgnoredRegex = 'ignored';
    }

    // !! -> 421
    if (element.startsWith('!!/')) {
      element = element.slice(2);
      wasIgnoredRegex = 'soft';
    }

    // !!! -> 550
    if (element.startsWith('!!!/')) {
      element = element.slice(3);
      wasIgnoredRegex = 'hard';
    }

    const startsWithSlash = element.indexOf('/') === 0;

    let lastIndex;
    if (startsWithSlash && hasTwoSlashes) {
      for (const ending of REGEX_FLAG_ENDINGS) {
        if (
          element.lastIndexOf(ending) !== -1 &&
          element.lastIndexOf(ending) !== 0
        ) {
          lastIndex = ending;
          break;
        }
      }

      if (!lastIndex) element += ':';
    }

    //
    // regular expression support
    // <https://github.com/forwardemail/free-email-forwarding/pull/245/commits/e04ea02d700b51771bf61ed512d1763bbf80784b>
    // (with added support for regex gi flags)
    //
    if (startsWithSlash && hasTwoSlashes) {
      const elementWithoutRegex = lastIndex
        ? element.slice(
            Math.max(0, element.lastIndexOf(lastIndex) + lastIndex.length)
          )
        : element;

      let parsedRegex = lastIndex
        ? element.slice(0, Math.max(0, element.lastIndexOf(lastIndex) + 1))
        : element;

      // add case insensitive flag since email addresses are case insensitive
      if (lastIndex === '/g:' || lastIndex === '/:') parsedRegex += 'i';
      //
      // `forward-email=/^(support|info)$/:user+$1@gmil.coail.com`
      // support@mydomain.com -> user+support@gmail.com
      //
      // `forward-email=/^(support|info)$/:example.com/$1`
      // info@mydomain.com -> POST to example.com/info
      //
      // `forward-email=/Support/g:example.com`
      //
      // `forward-email=/SUPPORT/gi:example.com`
      //
      let regex;
      try {
        // NOTE: catches errors like "Invalid regular expression":
        regex = new RE2(regexParser(parsedRegex));
      } catch (err) {
        err.address = address;
        err.parsedRegex = parsedRegex;
        logger.debug(err, { session, resolver: this.resolver });

        // email the domain admins and alias owner about the invalid regex
        // use redis caching to only send once per month
        // check both element-based and alias-id-based cache keys
        // (multiple elements may map to the same alias)
        const elementCacheKey = `invalid_regex_email:${element}`;
        this.client
          .get(elementCacheKey)
          .then(async (cache) => {
            if (cache) return;
            try {
              // find the alias by name pattern matching
              const aliasName = element.split(':')[0] || element;
              // (of the domain whose verification record the name's DNS
              //  holds, not one of the same name in another account; a
              //  free plan domain has no such record, so then only when
              //  one domain of the name has its records, as two cannot be
              //  told apart)
              let domainDoc;
              if (domainId) {
                domainDoc = await Domains.findById(domainId)
                  .select('_id name id members')
                  .lean()
                  .exec();
              } else {
                const named = await Domains.find({
                  name: punycode.toUnicode(domain),
                  has_txt_record: true
                })
                  .select('_id name id members')
                  .limit(2)
                  .lean()
                  .exec();
                if (named.length === 1) [domainDoc] = named;
              }

              if (!domainDoc) return;

              const alias = await Aliases.findOne({
                domain: domainDoc._id,
                name: aliasName
              })
                .select('id user name')
                .populate(
                  'user',
                  `email ${config.userFields.isBanned} ${config.userFields.hasVerifiedEmail}`
                )
                .lean()
                .exec();

              // check alias-id-based cache key (in case multiple elements map to same alias)
              if (alias?.id) {
                const aliasIdCacheKey = `invalid_regex_alias:${alias.id}`;
                const aliasCache = await this.client.get(aliasIdCacheKey);
                if (aliasCache) return;
              }

              // get domain admins
              const obj = await Domains.getToAndMajorityLocaleByDomain(
                domainDoc
              );
              const to = [...obj.to];

              // add alias owner if different from admins
              if (
                alias?.user?.email &&
                alias.user[config.userFields.hasVerifiedEmail] &&
                !alias.user[config.userFields.isBanned] &&
                !to.includes(alias.user.email)
              ) {
                to.push(alias.user.email);
              }

              const subject = i18n.translate(
                'INVALID_REGEX_ALIAS_SUBJECT',
                obj.locale,
                domain
              );
              const message = i18n.translate(
                'INVALID_REGEX_ALIAS_MESSAGE',
                obj.locale,
                _.escape(domain),
                _.escape(quoted || aliasName),
                _.escape(quoted || parsedRegex),
                _.escape(quoted || err.message)
              );

              await emailHelper({
                template: 'alert',
                message: {
                  to,
                  bcc: config.alertsEmail,
                  subject
                },
                locals: {
                  message,
                  locale: obj.locale
                }
              });

              // cache for 30 days to prevent repeated emails
              // set both element-based and alias-id-based cache keys
              await this.client.set(elementCacheKey, true, 'PX', ms('30d'));
              if (alias?.id) {
                const aliasIdCacheKey = `invalid_regex_alias:${alias.id}`;
                await this.client.set(aliasIdCacheKey, true, 'PX', ms('30d'));
              }
            } catch (emailErr) {
              logger.fatal(emailErr);
            }
          })
          .catch((cacheErr) => logger.fatal(cacheErr));
      }

      // (a "g" regular expression keeps its position between tests)
      const matchedUsername = regex
        ? matchedUsernames.find((variant) => {
            regex.lastIndex = 0;
            return regex.test(variant);
          })
        : undefined;
      if (regex) regex.lastIndex = 0;

      if (matchedUsername) {
        //
        // opt-in subdomain-aware substitution:
        // replace the literal tokens %SUBDOMAIN% and %HOST% in the target
        // BEFORE the capture-group replace() runs, so they cannot collide
        // with $1..$n / $& replacement semantics.
        //
        // %SUBDOMAIN% -> subdomain label(s) below the root (e.g. "a.b")
        // %HOST%      -> the full recipient host (e.g. "a.b.testdomain.com")
        //
        // records that do not contain these tokens are completely unaffected,
        // and this applies to both free/TXT and paid-plan alias mappings.
        //
        let target = elementWithoutRegex;
        if (target.includes('%SUBDOMAIN%') || target.includes('%HOST%'))
          target = target
            .split('%SUBDOMAIN%')
            .join(subdomain)
            .split('%HOST%')
            .join(domain);

        const hasDollarInterpolation = REGEX_INTERPOLATED_DOLLAR.test(target);

        if (
          hasDollarInterpolation &&
          getMaxReplacementLength(regex, target, matchedUsername) >
            MAX_REGEX_REPLACEMENT_LENGTH
        )
          throw new SMTPError(
            `Domain of ${domain} has an invalid "${config.recordPrefix}" TXT record due to an oversized regular expression email address match`
          );

        const substitutedAlias = hasDollarInterpolation
          ? matchedUsername.replace(regex, target)
          : target;

        // RFC 5321 limits a mailbox address to 254 octets. Enforce the bound
        // before validation or recursive lookup so a regex replacement cannot
        // generate an ever-growing sequence of otherwise accepted aliases.
        if (
          Buffer.byteLength(substitutedAlias, 'utf8') >
          MAX_FORWARDING_ADDRESS_LENGTH
        )
          throw new SMTPError(
            `Domain of ${domain} has an invalid "${config.recordPrefix}" TXT record due to an oversized regular expression email address match`
          );

        if (
          wasIgnoredRegex === 'hard' ||
          (substitutedAlias && substitutedAlias.indexOf('!!!') === 0)
        ) {
          hardRejected = true;
          break;
        }

        if (
          wasIgnoredRegex === 'soft' ||
          (substitutedAlias && substitutedAlias.indexOf('!!') === 0)
        ) {
          softRejected = true;
          break;
        }

        if (
          wasIgnoredRegex === 'ignored' ||
          (substitutedAlias && substitutedAlias.indexOf('!') === 0)
        ) {
          ignored = true;
          break;
        }

        if (
          !isFQDN(substitutedAlias) &&
          !isIP(substitutedAlias) &&
          !isEmail(substitutedAlias) &&
          !isURL(substitutedAlias, config.isURLOptions)
        )
          throw new SMTPError(
            // TODO: we may want to replace with "Invalid Recipients"
            `Domain of ${domain} has an invalid "${config.recordPrefix}" TXT record due to an invalid regular expression email address match`
          );

        if (isURL(substitutedAlias, config.isURLOptions))
          forwardingAddresses.push(substitutedAlias);
        else forwardingAddresses.push(substitutedAlias.toLowerCase());
      }
    } else if (
      username &&
      (element.includes(':') || element.indexOf('!') === 0) &&
      !isURL(element, config.isURLOptions)
    ) {
      // > const str = 'foo:https://foo.com'
      // > str.slice(0, str.indexOf(':'))
      // 'foo'
      // > str.slice(str.indexOf(':') + 1)
      // 'https://foo.com'
      const index = element.indexOf(':');
      const addr =
        index === -1
          ? [element]
          : [element.slice(0, index), element.slice(index + 1)];

      // addr[0] = hello (username)
      // addr[1] = user@gmail.com (forwarding email)
      // check if we have a match (and if it is ignored)
      if (_.isString(addr[0]) && addr[0].indexOf('!') === 0) {
        // !!! -> 550
        if (addr[0].indexOf('!!!') === 0 && isUsername(addr[0].slice(3))) {
          hardRejected = true;
          break;
        }

        // !! -> 421
        if (addr[0].indexOf('!!') === 0 && isUsername(addr[0].slice(2))) {
          softRejected = true;
          break;
        }

        // ! -> 250
        if (isUsername(addr[0].slice(1))) {
          ignored = true;
          break;
        }

        continue;
      }

      if (
        addr.length !== 2 ||
        !_.isString(addr[1]) ||
        (!isFQDN(addr[1]) &&
          !isIP(addr[1]) &&
          !isEmail(addr[1]) &&
          !isURL(addr[1], config.isURLOptions))
      )
        throw new SMTPError(
          // TODO: we may want to replace with "Invalid Recipients"
          `${quoted || lowerCaseAddress} domain of ${domain} has an invalid "${
            config.recordPrefix
          }" TXT record due to an invalid email address of "${
            quoted || element
          }"`
        );

      if (isUsername(addr[0])) {
        if (isURL(addr[1], config.isURLOptions))
          forwardingAddresses.push(addr[1]);
        else forwardingAddresses.push(addr[1].toLowerCase());
      }
    } else if (
      username &&
      (isFQDN(lowerCaseAddress) || isIP(lowerCaseAddress))
    ) {
      // allow domain alias forwarding
      // (e.. the record is just "b.com" if it's not a valid email)
      globalForwardingAddresses.push(`${username}@${lowerCaseAddress}`);
      hasGlobalHost = true;
    } else if (isEmail(lowerCaseAddress)) {
      globalForwardingAddresses.push(lowerCaseAddress);
    } else if (isURL(element, config.isURLOptions)) {
      globalForwardingAddresses.push(element);
    }
  }

  // if it was ignored then return early with false indicating it's disabled
  if (ignored) return { ignored };
  if (softRejected) return { softRejected };
  if (hardRejected) return { hardRejected };

  // if we don't have a specific forwarding address try the global redirect
  if (
    forwardingAddresses.length === 0 &&
    globalForwardingAddresses.length > 0 &&
    !hasIMAP
  ) {
    for (const address of globalForwardingAddresses) {
      forwardingAddresses.push(address);
    }

    //
    // an address no record names, whose mail a catch-all sends to mailboxes
    // elsewhere (not to another server under the same name, which may know
    // the address), is one a sender may have made up: senders that write to
    // many of these are counted (see `countTraps` in
    // `helpers/arf-sender-block.js`)
    //
    if (
      domainId &&
      !hasGlobalHost &&
      globalForwardingAddresses.every((address) => isEmail(address))
    )
      catchAllDomain = domainId;
  }

  //
  // if the domain does not have any verifications
  // and if the domain ended with a bad domain
  // then we can reject the message and inform
  // the addresses it forwards to once a month
  //
  if (badDomainExtension && forwardingAddresses.length > 0) {
    const why = (name) =>
      `${name} requires an upgrade to Enhanced Protection at ${config.urls.web} ;  Please read ${config.urls.web}/faq#what-domain-name-extensions-can-be-used-for-free for more information`;
    // (the addresses are told of the domain, not of the address any sender
    //  picks)
    if (isFreePlanDomain)
      tellWhyRefused(this.client, addresses, rootDomain, {
        message: why(rootDomain)
      });
    throw new SMTPError(why(address), { ignore_hook: true });
  }

  // if we don't have a forwarding address then throw an error
  if (forwardingAddresses.length === 0 && !hasIMAP) {
    throw new SMTPError(`${address} does not exist`, {
      responseCode: 550,
      ignore_hook: true,
      notConfigured: true
    });
  }

  //
  // ensure forwarding addresses are unique to prevent additional hops
  // TODO: we could also do indexOf or includes check above before pushing
  //
  forwardingAddresses = _.uniq(forwardingAddresses);

  // TODO: isn't actually utilized since `recursive` arg not used
  //       (e.g. we don't do MX lookup on the TXT we're forwarding to)
  // allow one recursive lookup on forwarding addresses
  const recursivelyForwardedAddresses = [];

  // lookup here to determine max forwarded addresses on the domain
  // if max number of forwarding addresses exceeded
  let { maxForwardedAddresses } = config;

  // attempt to get cached value for domain
  let value = false;
  try {
    value = await this.client.get(`v1_max_forwarded:${domain}`);
    if (value) {
      value = Number.parseInt(value, 10);
      if (Number.isNaN(value) || !Number.isFinite(value)) {
        value = false;
        await this.client.del(`v1_max_forwarded:${domain}`);
      }
    }
  } catch (err) {
    value = false;
    logger.fatal(err);
  }

  if (value) {
    maxForwardedAddresses = value;
  } else {
    try {
      const body = await getMaxForwardedAddresses(
        domain, // domain
        this.resolver // resolver
      );

      // body is an Object with `max_forwarded_addresses` Number
      if (
        _.isObject(body) &&
        _.isNumber(body.max_forwarded_addresses) &&
        body.max_forwarded_addresses > 0
      )
        maxForwardedAddresses = body.max_forwarded_addresses;

      await this.client.set(
        `v1_max_forwarded:${domain}`,
        maxForwardedAddresses,
        'PX',
        ms('1h')
      );
    } catch (err) {
      // DNS errors (ENODATA, ENOTFOUND, etc.) are expected when domains
      // don't have TXT records configured — not code bugs
      if (
        err.code &&
        [
          'ENODATA',
          'ENOTFOUND',
          'ENONAME',
          'ESERVFAIL',
          'EREFUSED',
          'ETIMEOUT',
          'ECANCELLED',
          'ECANCELED',
          'EAI_AGAIN'
        ].includes(err.code)
      ) {
        logger.warn(err);
      } else {
        err.isCodeBug = true;
        logger.error(err);
      }
    }
  }

  //
  // (the lookups an expansion may make: as many as the addresses it may end
  // up with, twice, so a list whose addresses each forward on is looked up
  // to its end, see MAX_RECURSIVE_LOOKUPS)
  //
  if (recursionDepth === 0)
    recursionBudget.max =
      MAX_RECURSIVE_LOOKUPS +
      2 * Math.min(maxForwardedAddresses, MAX_LEVEL_LENGTH);

  const { length } = forwardingAddresses;
  // (looked up once, rather than the list searched for each address)
  const recursiveSet = new Set(recursive);

  //
  // The domains of ours an address or mailbox was reached through, when this
  // address forwards to an address of another domain: their settings apply
  // to it, as when their address is written to directly (see
  // `getRecipients`).  Each way it was reached is a list of them in order
  // (the last one names the address or has the mailbox).  Not for the
  // addresses this one names itself, nor its own mailbox.
  //
  const via = { addresses: new Map(), aliasIds: new Map() };
  const ownAddresses = new Set(forwardingAddresses);
  const addVia = (map, key, host, nested = [[]]) => {
    const chains = map.get(key) || [];
    for (const hosts of nested) {
      const chain = [host, ...hosts];
      // (each way once)
      if (!chains.some((hosts) => hosts.join(',') === chain.join(',')))
        chains.push(chain);
    }

    map.set(key, chains);
  };

  for (let x = 0; x < length; x++) {
    // Preserve the historical single recursive lookup while preventing a
    // substitution result from recursively producing another new address.
    // (once past the depth or the budget, no other address is looked up
    // either)
    if (recursionDepth >= MAX_RECURSIVE_FORWARDING_DEPTH) break;
    if (
      recursionBudget.lookups >= (recursionBudget.max || MAX_RECURSIVE_LOOKUPS)
    )
      break;

    const forwardingAddress = forwardingAddresses[x];
    try {
      if (recursiveSet.has(forwardingAddress)) continue;
      if (isURL(forwardingAddress, config.isURLOptions)) continue;
      recursionBudget.lookups++;

      const newRecursive = [...forwardingAddresses, ...recursive];
      RECURSION_DEPTHS.set(newRecursive, recursionDepth + 1);
      RECURSION_BUDGETS.set(newRecursive, recursionBudget);

      // prevent a double-lookup if user is using + symbols
      if (isEmail(address) && forwardingAddress.includes('+'))
        newRecursive.push(
          `${parseUsername(address)}@${parseHostFromDomainOrAddress(address)}`
        );

      // support recursive IMAP lookup

      // (to tell a mailbox, which looks nothing else up, see below)
      const { lookups } = recursionBudget;
      const mailboxes = recursionBudget.mailboxes || 0;
      //
      // (another domain a name forwards to, e.g. "name:example.com", is
      //  looked up as the name at it, which is where its mail is sent: if
      //  the domain is ours, its address is found here like any other, and
      //  not sent on from our own server, past the domain's settings)
      //
      const isName =
        Boolean(username) &&
        isFQDN(forwardingAddress) &&
        forwardingAddress.toLowerCase() !== domain;
      const data = await getForwardingAddresses.call(
        this,
        isName ? `${username}@${forwardingAddress}` : forwardingAddress,
        newRecursive,
        ignoreBilling,
        session
      );

      //
      // (unless the name at it lists the domain too: its own mail server,
      //  e.g. behind a tunnel or on a custom port, which the mail is sent
      //  on to as before, and the name's other addresses get it from there)
      //
      if (isName && data.addresses?.includes(forwardingAddress)) continue;

      // (an address that stores mail, is forwarded nowhere and looked
      // nothing else up, see MAX_MAILBOX_LOOKUPS)
      if (
        data.hasIMAP &&
        Array.isArray(data.addresses) &&
        data.addresses.length === 0 &&
        recursionBudget.lookups === lookups &&
        (recursionBudget.mailboxes || 0) === mailboxes &&
        mailboxes < MAX_MAILBOX_LOOKUPS
      ) {
        recursionBudget.mailboxes = mailboxes + 1;
        recursionBudget.lookups--;
      }

      const host = parseHostFromDomainOrAddress(forwardingAddress);
      if (data.hasIMAP) hasIMAP = true;
      if (
        data.aliasIds &&
        Array.isArray(data.aliasIds) &&
        data.aliasIds.length > 0
      ) {
        if (!aliasIds) aliasIds = [];
        for (const id of data.aliasIds) {
          const key = String(id);
          // (its own mailbox)
          if (aliasIds.includes(id) && !via.aliasIds.has(key)) continue;
          if (!aliasIds.includes(id)) aliasIds.push(id);
          addVia(via.aliasIds, key, host, data.via?.aliasIds.get(key));
        }
      }

      // if address was ignored then skip adding it
      if (data.ignored) continue;
      if (data.softRejected) continue;
      if (data.hardRejected) continue;

      // if it was recursive then remove the original
      if (data.addresses.length > 0 || data.hasIMAP)
        recursivelyForwardedAddresses.push(forwardingAddress);
      // add the recursively forwarded addresses
      for (const element of data.addresses) {
        forwardingAddresses.push(element);
        if (!ownAddresses.has(element))
          addVia(
            via.addresses,
            element,
            host,
            data.via?.addresses.get(element)
          );
      }
    } catch (err) {
      if (!err.notConfigured && !err.isDnsRecheck)
        logger.error(err, { session, resolver: this.resolver });
    }
  }

  // make the forwarding addresses unique
  // (and omit the recursively forwarded addresses)
  const forwarded = new Set(recursivelyForwardedAddresses);
  forwardingAddresses = _.uniq(
    _.compact(
      forwardingAddresses.map((addr) => {
        if (!forwarded.has(addr)) return addr;
        return null;
      })
    )
  );

  if (forwardingAddresses.length > maxForwardedAddresses) {
    throw new SMTPError(
      `The address ${address} is attempted to be forwarded to (${forwardingAddresses.length}) addresses which exceeds the maximum of (${maxForwardedAddresses})`,
      { responseCode: 421, bounceCategory: 'policy' }
    );
  }

  // otherwise transform the + symbol filter if we had it
  // and then resolve with the newly formatted forwarding address
  // (we can return early here if there was no + symbol)
  if (!address.includes('+'))
    return {
      aliasIds,
      hasIMAP,
      aliasPublicKey,
      aliasSmimeCertificate,
      aliasHasWkdDisabled,
      vacationResponder,
      catchAllDomain,
      addresses: forwardingAddresses,
      via
    };

  // (with the filter of the address, e.g. "user+filter@example.com")
  const withFilter = (forwardingAddress) => {
    if (
      isFQDN(forwardingAddress) ||
      isIP(forwardingAddress) ||
      isURL(forwardingAddress, config.isURLOptions)
    )
      return forwardingAddress;

    return `${parseUsername(forwardingAddress)}+${parseFilter(
      address
    )}@${parseHostFromDomainOrAddress(forwardingAddress)}`;
  };

  // (two addresses that differ in their filter are one with this one: an
  //  address this one names itself stays its own)
  const own = new Set([...ownAddresses].map((element) => withFilter(element)));
  const viaWithFilter = new Map();
  for (const [element, chains] of via.addresses) {
    const key = withFilter(element);
    if (!own.has(key))
      viaWithFilter.set(key, [...(viaWithFilter.get(key) || []), ...chains]);
  }

  return {
    aliasIds,
    hasIMAP,
    aliasPublicKey,
    aliasSmimeCertificate,
    aliasHasWkdDisabled,
    vacationResponder,
    catchAllDomain,
    // (unique, as they are without a filter)
    addresses: _.uniq(
      forwardingAddresses.map((element) => withFilter(element))
    ),
    via: { aliasIds: via.aliasIds, addresses: viaWithFilter }
  };
}

module.exports = getForwardingAddresses;
