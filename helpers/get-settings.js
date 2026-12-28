/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const crypto = require('node:crypto');
const { Buffer } = require('node:buffer');

const Boom = require('@hapi/boom');
const isBase64 = require('is-base64');
const isFQDN = require('is-fqdn');
const isSANB = require('is-string-and-not-blank');
const { isPort } = require('@forwardemail/validator');

const Domains = require('#models/domains');
const config = require('#config');
const env = require('#config/env');
const logger = require('#helpers/logger');
const { isTemporaryDnsError } = require('#helpers/is-retryable-error');
const i18n = require('#helpers/i18n');
const { encrypt, decrypt } = require('#helpers/encrypt-decrypt');
const parseRootDomain = require('#helpers/parse-root-domain');
const { isVerifiedHost } = require('#helpers/get-forwarding-configuration');

const SETTINGS_FIELDS =
  'name plan allowlist denylist smtp_port has_adult_content_protection has_executable_protection require_tls_inbound webhook_key has_tunnel';

//
// The domain whose aliases get a host's mail, found as forwarding finds it
// (see `getForwardingAddresses` and `getForwardingConfiguration`), so that
// mail to a subdomain routed to a domain's aliases gets that domain's
// settings (its allowlist, denylist, protections, webhook key, tunnel and
// port), and not the defaults:
//
// - by the host's `forward-email-site-verification=` value, when the domain
//   it verifies is the host or a parent of it (the value is public)
// - by the root domain's value, for a subdomain with none of our records of
//   its own, when that root domain opted in to subdomain forwarding on a
//   paid plan
//
async function getVerifiedDomain(name, resolver, records, hasOwnRecords) {
  const verifications = getValues(records, 'site-verification');
  if (verifications.length > 0) {
    if (verifications.length > 1)
      logger.warn(i18n.translateError('SINGLE_VERIFICATION_RECORD_REQUIRED'));
    const domain = await Domains.findOne({
      verification_record: verifications[0]
    })
      .select(SETTINGS_FIELDS)
      .lean()
      .exec();
    return domain && isVerifiedHost(domain.name, name) ? domain : null;
  }

  const rootDomain = parseRootDomain(name);
  if (
    hasOwnRecords ||
    rootDomain === name ||
    !name.endsWith(`.${rootDomain}`) ||
    config.truthSources.has(rootDomain)
  )
    return null;

  // (only a root domain that opted in, as forwarding checks first)
  const optInExists = await Domains.exists({
    name: rootDomain,
    plan: { $in: ['enhanced_protection', 'team'] },
    allow_subdomain_forwarding: true
  });
  if (!optInExists) return null;

  let rootRecords = [];
  try {
    rootRecords = await resolver.resolveTxt(rootDomain);
  } catch (err) {
    if (!['ENOTFOUND', 'ENODATA'].includes(err.code)) throw err;
  }

  const [rootVerification] = getValues(rootRecords, 'site-verification');
  if (!rootVerification) return null;
  return Domains.findOne({
    name: rootDomain,
    plan: { $in: ['enhanced_protection', 'team'] },
    allow_subdomain_forwarding: true,
    verification_record: rootVerification
  })
    .select(SETTINGS_FIELDS)
    .lean()
    .exec();
}

// (the values of a host's `forward-email-<suffix>=` records)
function getValues(records, suffix) {
  const prefix = `${config.recordPrefix}-${suffix}=`;
  return records
    .map((element) => element.join('').trim())
    .filter((record) => record.startsWith(prefix))
    .map((record) => record.replace(prefix, ''));
}

const HTTP_RETRY_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'EADDRINUSE',
  'ECONNREFUSED',
  'EPIPE',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN'
]);

async function getSettings(name, resolver, locale = i18n.config.defaultLocale) {
  if (!isSANB(name) || !isFQDN(name))
    throw Boom.badRequest(i18n.translateError('INVALID_FQDN', locale));

  // TXT lookup here to find `forward-email-site-verification`
  // if a verification record was found, then look it up and if it's valid
  // otherwise if use `forward-email-port` value if it exists and valid
  // otherwise return port 25
  try {
    //
    // (a subdomain without TXT records may still be a domain's, see
    //  `getVerifiedDomain`: its error is thrown when it is not)
    //
    name = name.toLowerCase().replace(/\.$/, '');
    let records = [];
    let exactHostError;
    try {
      records = await resolver.resolveTxt(name);
    } catch (err) {
      if (!['ENOTFOUND', 'ENODATA'].includes(err.code)) throw err;
      exactHostError = err;
    }

    const ports = getValues(records, 'port');
    const hasVerification = getValues(records, 'site-verification').length > 0;
    // (its own forwarding records, which are not a parent domain's aliases;
    //  a port record alone is none, as for forwarding)
    const hasOwnRecords = records.some((element) =>
      element.join('').trim().startsWith(`${config.recordPrefix}=`)
    );

    let port = '25';
    // (the defaults, see `protectionOf` in `helpers/spam-scanner.js`;
    //  phishing and malware links are always blocked, and viruses whenever
    //  ClamAV is turned on)
    let hasAdultContentProtection = false;
    const hasPhishingProtection = true;
    let hasExecutableProtection = true;
    const hasVirusProtection = true;
    let requireTlsInbound = false;
    let allowlist = [];
    let denylist = [];
    let webhookKey;
    let hasTunnel = false;
    let tunnelId;

    //
    // (when the host has no records, its error is the one thrown, also when
    //  looking up the root domain failed, so a caller retries as before)
    //
    let domain;
    try {
      domain = await getVerifiedDomain(name, resolver, records, hasOwnRecords);
    } catch (err) {
      throw exactHostError || err;
    }

    if (!domain && exactHostError) throw exactHostError;

    if (domain && domain.plan !== 'free') {
      port = domain.smtp_port;
      hasAdultContentProtection = domain.has_adult_content_protection === true;
      hasExecutableProtection = domain.has_executable_protection !== false;
      requireTlsInbound = domain.require_tls_inbound === true;
      hasTunnel = domain.has_tunnel === true;
      // (of the domain this TXT record verifies, and of no other domain of
      // the same name, see `helpers/tunnel-websocket-handler.js`)
      if (hasTunnel) tunnelId = domain._id.toString();
      webhookKey = domain.webhook_key;
      //
      // if domain does not yet have a webhook key then create one for it
      // `crypto.randomBytes(16).toString('hex')` yields 32 bytes
      //
      if (!webhookKey) {
        // SHA256 HMAC should not exceed 512 bytes for key length
        // <https://security.stackexchange.com/a/96176>
        webhookKey = encrypt(crypto.randomBytes(16).toString('hex'));
        await Domains.findByIdAndUpdate(domain._id, {
          $set: { webhook_key: webhookKey }
        });
      }

      if (Array.isArray(domain.allowlist)) allowlist = domain.allowlist;
      if (Array.isArray(domain.denylist)) denylist = domain.denylist;
    } else if (hasVerification) {
      logger.warn(i18n.translateError('DOMAIN_DOES_NOT_EXIST', locale));
    }

    //
    // (a host with a port record and no verification value of its own has
    //  the port it names: also a subdomain that otherwise has the settings
    //  of its root domain, as it had that port before it had those)
    //
    if (!hasVerification && ports.length > 0) {
      if (ports.length > 1)
        logger.warn(i18n.translateError('MULTIPLE_PORT_RECORDS', locale));
      port = ports[0];
      // if it was base64 then attempt to decrypt it
      if (isBase64(port)) {
        try {
          port = decrypt(
            Buffer.from(port, 'base64').toString('utf8'),
            env.TXT_ENCRYPTION_KEY
          );
        } catch (err) {
          logger.debug(err);
          try {
            port = decrypt(
              Buffer.from(port, 'base64').toString('hex'),
              env.TXT_ENCRYPTION_KEY
            );
          } catch (err) {
            logger.debug(err);
          }
        }
      }
    }

    // (a domain stored without a port has the default one: `isPort` throws
    //  for a value that is not a string, and its settings would be lost)
    if (!isSANB(port) || !isPort(port)) {
      logger.warn(i18n.translateError('INVALID_PORT', locale));
      port = '25';
    }

    return {
      port,
      has_adult_content_protection: hasAdultContentProtection,
      has_phishing_protection: hasPhishingProtection,
      has_executable_protection: hasExecutableProtection,
      has_virus_protection: hasVirusProtection,
      require_tls_inbound: requireTlsInbound,
      allowlist,
      denylist,
      webhook_key: webhookKey,
      has_tunnel: hasTunnel,
      tunnel_id: tunnelId
    };
  } catch (err) {
    // if the error is already a Boom error, re-throw it directly
    if (err.isBoom) throw err;
    // superagent inside of the smtp-server will retry on 408 error code
    // therefore if it is a DNS error, then send that retry code
    // otherwise send a bad request error with the error
    if (
      (err.code && HTTP_RETRY_ERROR_CODES.has(err.code)) ||
      isTemporaryDnsError(err)
    )
      throw Boom.clientTimeout(err);
    throw Boom.badRequest(err);
  }
}

module.exports = getSettings;
