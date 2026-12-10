/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const punycode = require('node:punycode');

const isSANB = require('is-string-and-not-blank');
const ms = require('ms');
const pMap = require('p-map');
const safeStringify = require('fast-safe-stringify');
const { isPort, isURL, isIP, isFQDN } = require('@forwardemail/validator');

const checkSRS = require('#helpers/check-srs');
const DenylistError = require('#helpers/denylist-error');
const SMTPError = require('#helpers/smtp-error');
const _ = require('#helpers/lodash');
const combineErrors = require('#helpers/combine-errors');
const config = require('#config');
const env = require('#config/env');
const getErrorCode = require('#helpers/get-error-code');
const isCodeBug = require('#helpers/is-code-bug');
const getFingerprintKey = require('#helpers/get-fingerprint-key');
const getForwardingAddresses = require('#helpers/get-forwarding-addresses');
const getSettings = require('#helpers/get-settings');
const isDenylisted = require('#helpers/is-denylisted');
const isSilentBanned = require('#helpers/is-silent-banned');
const logger = require('#helpers/logger');
const matchesWildcardTLD = require('#helpers/matches-wildcard-tld');
const parseHostFromDomainOrAddress = require('#helpers/parse-host-from-domain-or-address');
const parseUsername = require('#helpers/parse-username');
const { hasSrsReverse, useSrsReverse } = require('#helpers/srs-reverse');
const { encrypt } = require('#helpers/encrypt-decrypt');

//
// Whether a host is in a domain's allowlist or denylist: the host itself or a
// domain it is under (an entry `example.com` covers `mail.example.com`), or a
// wildcard public-suffix rule it is under (e.g. `*.uk`).  Entries are stored
// with domain names in ASCII (see `normalizeListEntry` in the Domains model).
//
function matchesDomainEntry(host, list) {
  if (!isSANB(host)) return false;
  let name;
  try {
    name = punycode.toASCII(host.toLowerCase().trim());
  } catch {
    return false;
  }

  const labels = name.split('.');
  for (let i = 0; i < labels.length; i++) {
    if (list.includes(labels.slice(i).join('.'))) return true;
  }

  return matchesWildcardTLD(name, list);
}

//
// Whether the sender of a message is in a domain's allowlist or denylist.
// An entry is matched by any of the following:
// - session.remoteAddress (an IP address)
// - session.resolvedClientHostname (or its root)
// - session.originalFromAddress (an email address, or its domain)
// - the envelope sender (an email address, or its domain)
//
// A domain name entry matches that domain and its subdomains, and a
// wildcard public-suffix rule (e.g. `*.uk`) the domains under it
// (see `matchesDomainEntry` above)
//
function isListed(session, list) {
  if (list.includes(session.remoteAddress)) return true;

  if (
    matchesDomainEntry(
      session.resolvedClientHostname || session.resolvedRootClientHostname,
      list
    )
  )
    return true;

  if (session.originalFromAddress) {
    if (list.includes(session.originalFromAddress)) return true;
    if (matchesDomainEntry(session.originalFromAddress.split('@')[1], list))
      return true;
  }

  if (isSANB(session.envelope.mailFrom.address)) {
    const envelopeSender = checkSRS(
      session.envelope.mailFrom.address
    ).toLowerCase();
    if (list.includes(envelopeSender)) return true;
    if (matchesDomainEntry(parseHostFromDomainOrAddress(envelopeSender), list))
      return true;
  }

  return false;
}

//
// Why a domain's settings refuse a message, if they do (it requires TLS for
// inbound connections, or has an allowlist or a denylist).  The error names
// `name`, the domain the sender wrote to: the settings may be those of
// another domain of ours it forwards to (see `getRecipients`), which the
// sender is not told of.
//
function getSettingsError(session, body, name) {
  if (!_.isObject(body)) return;

  if (body.require_tls_inbound === true && !session.secure)
    return new SMTPError(
      `Domain ${name} requires TLS for inbound connections. Please use STARTTLS or connect to port 465.`,
      { responseCode: 530, bounceCategory: 'policy' }
    );

  if (
    Array.isArray(body.allowlist) &&
    body.allowlist.length > 0 &&
    session.resolvedRootClientHostname !== env.WEB_HOST &&
    !isListed(session, body.allowlist)
  )
    return new SMTPError(
      `Your IP address, client hostname, From header, or envelope sender is not yet allowlisted by admins of ${name}`,
      { ignore_hook: true }
    );

  if (
    Array.isArray(body.denylist) &&
    body.denylist.length > 0 &&
    isListed(session, body.denylist)
  )
    return new SMTPError(
      `Your IP address, client hostname, From header, or envelope sender was denylisted by admins of ${name}`,
      { ignore_hook: true }
    );
}

//
// Whether an earlier attempt of this message already relayed it to an
// address (or is relaying it now), e.g. a reply to an SRS address that used
// its last reverse delivery and was refused for now for another recipient,
// so its retry is not refused for this one (it is skipped, see `forward` in
// `helpers/on-data-mx`, and never relayed without a reverse delivery)
//
async function wasRelayed(session, address) {
  if (!session?.fingerprint) return false;
  return (await this.client.exists(getFingerprintKey(session, address))) === 1;
}

//
// A domain's settings (see `helpers/get-settings.js`), cached for an hour,
// or undefined when they cannot be had
//
async function getDomainSettings(domain) {
  let value = false;
  try {
    value = await this.client.get(`v1_settings:${domain}`);
    if (value) value = JSON.parse(value);
  } catch (err) {
    value = false;
    logger.fatal(err);
  }

  if (value) return value;
  try {
    const body = await getSettings(domain, this.resolver);
    this.client
      .set(`v1_settings:${domain}`, safeStringify(body), 'PX', ms('1h'))
      .then()
      .catch((err) => logger.fatal(err));
    return body;
  } catch (err) {
    logger.debug(err);
  }
}

//
// The Spam Scanner settings of a domain's settings (see `protectionOf` in
// `helpers/spam-scanner.js`: the defaults without them)
//
function protectionOfSettings(body) {
  return {
    adult: body?.has_adult_content_protection === true,
    phishing: true,
    executable: body?.has_executable_protection !== false
  };
}

// (what any of these blocks)
function strictestProtection(protections) {
  return {
    adult: protections.some((protection) => protection.adult),
    phishing: true,
    executable: protections.some((protection) => protection.executable)
  };
}

async function getRecipients(session) {
  const bounces = [];
  const normalized = [];
  const imap = [];

  // lookup forwarding recipients recursively
  let recipients = await pMap(
    session.envelope.rcptTo,

    async (to) => {
      let port = 25;
      // Mail Server Tunnel (see `helpers/tunnel.js`)
      let hasTunnel = false;
      let tunnelId;
      try {
        let webhookKey;
        // lookup the port (e.g. if `forward-email-port=` or custom set on the domain)
        const domain = parseHostFromDomainOrAddress(to.address);
        const body = await getDomainSettings.call(this, domain);

        // body is an Object
        if (_.isObject(body)) {
          // `port` (String) - a valid port number, defaults to 25
          if (isSANB(body.port) && isPort(body.port) && body.port !== '25') {
            port = Number.parseInt(body.port, 10);
            logger.debug(`Custom port for ${to.address} detected`, {
              port,
              session
            });
          }

          if (isSANB(body.webhook_key)) webhookKey = body.webhook_key;

          if (body.has_tunnel === true && isSANB(body.tunnel_id)) {
            hasTunnel = true;
            tunnelId = body.tunnel_id;
          }
        }

        // (the domain requires TLS, or has an allowlist or a denylist)
        const settingsError = getSettingsError(session, body, domain);
        if (settingsError) throw settingsError;

        // get all forwarding addresses for individual address
        const {
          aliasIds,
          addresses,
          hasIMAP,
          aliasPublicKey,
          aliasSmimeCertificate,
          aliasHasWkdDisabled,
          vacationResponder,
          catchAllDomain,
          ignored,
          softRejected,
          hardRejected,
          via
        } = await getForwardingAddresses.call(
          this,
          to.address,
          [],
          session.originalFromAddressRootDomain === env.WEB_HOST,
          session
        );

        if (ignored)
          return {
            address: to.address,
            addresses: [],
            ignored: true,
            hasIMAP: false,
            aliasPublicKey: false,
            aliasSmimeCertificate: false,
            aliasHasWkdDisabled: false,
            vacationResponder: false
          };

        if (softRejected)
          return {
            address: to.address,
            addresses: [],
            ignored: false,
            hasIMAP: false,
            aliasPublicKey: false,
            aliasSmimeCertificate: false,
            aliasHasWkdDisabled: false,
            vacationResponder: false,
            softRejected: true
          };

        if (hardRejected)
          return {
            address: to.address,
            addresses: [],
            ignored: false,
            hasIMAP: false,
            aliasPublicKey: false,
            aliasSmimeCertificate: false,
            aliasHasWkdDisabled: false,
            vacationResponder: false,
            hardRejected: true
          };

        //
        // An address may forward to an address of another domain of ours,
        // whose mailbox, addresses and webhooks then receive the message
        // without it being sent on (see `via` in
        // `helpers/get-forwarding-addresses.js`).  They are that domain's
        // too: what its settings refuse is not delivered to them, they are
        // signed with its webhook key, and what its Spam Scanner settings
        // block is blocked for them (as is what the settings of the domain
        // written to block), as when its address is written to directly.
        // (Otherwise an address of any domain that forwards to it gets past
        // them.)
        //
        const owners = new Map(
          await Promise.all(
            _.uniq(
              [...via.addresses.values(), ...via.aliasIds.values()].flat(2)
            )
              .filter((host) => host !== domain)
              .map(async (host) => {
                const settings = await getDomainSettings.call(this, host);
                return [
                  host,
                  {
                    err: getSettingsError(session, settings, domain),
                    webhookKey: isSANB(settings?.webhook_key)
                      ? settings.webhook_key
                      : undefined,
                    protection: protectionOfSettings(settings)
                  }
                ];
              })
          )
        );
        owners.set(domain, {
          webhookKey,
          // (what Spam Scanner blocks for it, see `isBlockedInbound` in
          //  `helpers/on-data-mx.js`)
          protection: protectionOfSettings(body)
        });

        //
        // (one of these is reached through domains that all accept the
        //  message, by any of the ways it is reached, and has the webhook
        //  key of the last of them, which names it)
        //
        let refused;
        const routes = new Map();
        const isAccepted = (key, chains) => {
          if (!chains) return true;
          const hosts = chains.find((hosts) =>
            hosts.every((host) => !owners.get(host).err)
          );
          if (hosts)
            routes.set(key, {
              webhookKey: owners.get(hosts[hosts.length - 1]).webhookKey,
              protection: strictestProtection(
                [domain, ...hosts].map((host) => owners.get(host).protection)
              )
            });
          else
            refused = chains[0]
              .map((host) => owners.get(host).err)
              .find(Boolean);
          return Boolean(hosts);
        };

        const accepted = {
          addresses: addresses.filter((address) =>
            isAccepted(address, via.addresses.get(address))
          ),
          aliasIds: Array.isArray(aliasIds)
            ? aliasIds.filter((id) =>
                isAccepted(String(id), via.aliasIds.get(String(id)))
              )
            : aliasIds
        };

        // (nothing else receives it: the sender is told, as when the
        //  settings of the domain written to refuse it)
        if (
          refused &&
          accepted.addresses.length === 0 &&
          _.isEmpty(accepted.aliasIds)
        )
          throw refused;

        return {
          address: to.address,
          addresses: accepted.addresses,
          port,
          hasIMAP: hasIMAP && !(refused && _.isEmpty(accepted.aliasIds)),
          aliasPublicKey,
          aliasSmimeCertificate,
          aliasHasWkdDisabled,
          vacationResponder,
          catchAllDomain,
          aliasIds: accepted.aliasIds,
          hasTunnel,
          tunnelId,
          ...owners.get(domain),
          // (the webhook key and Spam Scanner settings of the addresses and
          //  mailboxes of another domain)
          owners: routes
        };
      } catch (err) {
        //
        // an SRS address reverses to a sender elsewhere, which is only relayed
        // to in reply to a message we forwarded (see `helpers/srs-reverse`)
        //
        if (
          err.notConfigured &&
          to.srs &&
          ((await useSrsReverse(
            this.client,
            to.srsAddress || to.address,
            session
          )) ||
            (await wasRelayed.call(this, session, to.address)))
        ) {
          return {
            address: to.address,
            addresses: [to.address],
            port: 25,
            hasIMAP: false,
            aliasPublicKey: false,
            aliasSmimeCertificate: false,
            aliasHasWkdDisabled: false,
            vacationResponder: false,
            // TODO: only do this if MX server of sender used our service
            srs: true,
            // (to settle the reverse delivery, see `helpers/srs-reverse`)
            srsAddress: to.srsAddress || to.address
          };
        }

        //
        // an address with no mailbox or forwarding here belongs to the
        // domain's own mail server when it has a Mail Server Tunnel (that
        // server decides whether the address exists)
        //
        if (err.notConfigured && hasTunnel && !to.srs)
          return {
            address: to.address,
            addresses: [],
            port,
            hasIMAP: false,
            aliasPublicKey: false,
            aliasSmimeCertificate: false,
            aliasHasWkdDisabled: false,
            vacationResponder: false,
            hasTunnel,
            tunnelId
          };

        logger.warn(err, { session, resolver: this.resolver });
        err.responseCode = getErrorCode(err);
        bounces.push({
          address: to.address,
          err
        });
      }
    },
    { concurrency: config.concurrency }
  );

  //
  // TODO: look into this note below (?)
  //
  // NOTE: if user has both plain TXT and encrypted
  //       then only the first match will be used
  //       (probably unwanted, we should just merge)
  //
  // flatten the recipients and make them unique
  // (of the SRS addresses of one sender, one that holds a reverse delivery
  // is kept, see `helpers/srs-reverse`)
  recipients = _.uniqBy(
    _.sortBy(_.compact(recipients.flat()), (recipient) =>
      recipient.srs && !hasSrsReverse(session, recipient.srsAddress) ? 1 : 0
    ),
    'address'
  );

  // TODO: we can probably remove now
  // go through recipients and if we have a user+xyz@domain
  // AND we also have user@domain then honor the user@domain only
  // (helps to alleviate bulk spam with services like Gmail)
  for (const recipient of recipients) {
    const filtered = [];
    for (const address of recipient.addresses) {
      if (!address.includes('+')) {
        filtered.push(address);
        continue;
      }

      if (
        !recipient.addresses.includes(
          `${parseUsername(address)}@${parseHostFromDomainOrAddress(address)}`
        )
      )
        filtered.push(address);
    }

    recipient.addresses = filtered;
  }

  let hasSilentBannedRecipients = false;

  recipients = await pMap(
    recipients,
    async (recipient) => {
      const errors = [];
      const addresses = [];
      await pMap(
        recipient.addresses,
        async (address) => {
          try {
            let denylistErr;

            const [silentBanned] = await Promise.all([
              // check if the recipient was silent banned
              isSilentBanned(address, this.client, this.resolver),
              // check if the address was denylisted
              (async () => {
                try {
                  await isDenylisted(address, this.client, this.resolver);
                } catch (err) {
                  if (err.name !== 'DenylistError') throw err;
                  err.message = `The address ${
                    recipient.address
                  } is denylisted by ${
                    config.urls.web
                  } ; To request removal, you must visit ${
                    config.urls.web
                  }/denylist?q=${encrypt(err.denylistValue)} ;`;
                  err.address = address;
                  denylistErr = err;
                }
              })()
            ]);

            if (silentBanned) {
              hasSilentBannedRecipients = true;
              // logger.debug('silent banned', {
              //   session,
              //   value: address.toLowerCase()
              // });
              return;
            }

            if (denylistErr) throw denylistErr;

            // (another domain of ours, when the address is one it forwards
            //  to, see `owners` above)
            const owner = recipient.owners?.get(address);

            // if it was a URL webhook then return early
            if (isURL(address, config.isURLOptions)) {
              addresses.push({ to: address, is_webhook: true, owner });
            } else if (isIP(address)) {
              // if it was an IP or FQDN then rewrite it (since it's a catch-all)
              addresses.push({
                to: `${parseUsername(recipient.address)}@[${address}]`,
                host: address,
                owner
              });
            } else if (isFQDN(address)) {
              // if it was an IP or FQDN then rewrite it (since it's a catch-all)
              addresses.push({
                to: `${parseUsername(recipient.address)}@${address}`,
                host: address,
                owner
              });
            } else {
              addresses.push({
                to: address,
                host: parseHostFromDomainOrAddress(address),
                owner
              });
            }
          } catch (err) {
            // TODO: e.g. if the MX servers don't exist for recipient
            // then obviously there should be an error
            logger.warn(err, { session, resolver: this.resolver });
            errors.push(err);
          }
        },
        { concurrency: config.concurrency }
      );

      // map it back
      recipient.addresses = addresses;

      // TODO: how does work with IMAP (?)
      // custom port support
      // (and a domain with a Mail Server Tunnel, whose own mail server
      // receives every address that has no mailbox or forwarding here)
      if (
        recipient.addresses.length === 0 &&
        (recipient.port !== 25 || (recipient.hasTunnel && !recipient.hasIMAP))
      ) {
        recipient.addresses.push({
          to: recipient.address,
          host: parseHostFromDomainOrAddress(recipient.address)
        });
      }

      if (recipient.addresses.length > 0 || recipient.hasIMAP) {
        //
        // an address that could not be checked (e.g. Redis was unavailable)
        // is retried with the message, not skipped while the rest of the
        // alias receives it (its details are not for the sender)
        //
        for (const err of errors) {
          if (err instanceof DenylistError || err.name === 'DenylistError')
            continue;
          err.responseCode = getErrorCode(err);
          if (!err._message) err._message = err.message;
          err.message =
            err.responseCode < 500
              ? `Delivery to ${recipient.address} failed temporarily, please try again later`
              : `Delivery to ${recipient.address} failed`;
          bounces.push({ address: recipient.address, err, recipient });
        }

        return recipient;
      }

      if (errors.length === 0) return;
      for (const err of errors) {
        logger.warn(err, { session, resolver: this.resolver });
      }

      const err = combineErrors(errors);
      if (errors.some((err) => err instanceof DenylistError))
        err.name = 'DenylistError';
      // (so that one that failed on our side is retried, see `onDataMX`)
      if (errors.some((err) => isCodeBug(err))) err.isCodeBug = true;
      // TODO: rewrite `err.response` and `err.message` if either/both start with diagnostic code
      err.responseCode = _.sortBy(errors.map((err) => getErrorCode(err)))[0];
      bounces.push({
        address: recipient.address,
        err,
        recipient
      });
    },
    { concurrency: config.concurrency }
  );

  recipients = _.compact(recipients);

  if (_.isEmpty(recipients)) {
    if (_.isEmpty(bounces)) {
      // return early if silent banned recipients
      if (hasSilentBannedRecipients) return;
      throw new SMTPError('Invalid recipients', { ignore_hook: true });
    }

    // if there was only one bounce then throw it by itself
    if (bounces.length === 1) throw bounces[0].err;

    //
    // otherwise combine the bounce errors into one error
    //

    // go by lowest code (e.g. 421 retry instead of 5xx if one still hasn't sent yet)
    const errors = [];
    const codes = [];
    for (const bounce of bounces) {
      // NOTE: we also have `bounce.host` and `bounce.address` to use if needed for more verbosity
      errors.push(bounce.err);
      codes.push(getErrorCode(bounce.err));
    }

    // join the messages together
    const err = combineErrors(errors);

    //
    // NOTE: we only do this because in the web UI we render a removal button
    //       and there could be multiple RCPT TO errors and not all could be denylist
    //       (e.g. some could be Redis/Mongo, but we want to make it easy for the user)
    //
    // NOTE: `combineErrors` will additionally set `err` properties such as `err.name`
    //       on the resulting combined error object returned `err`
    //       if all of the errors being combined have the same value for `err.name`
    //
    if (errors.some((err) => err instanceof DenylistError))
      err.name = 'DenylistError';

    err.responseCode = _.sortBy(codes)[0];
    err.bounces = bounces;
    throw err;
  }

  for (const recipient of recipients) {
    // if it's ignored then don't bother
    if (recipient.ignored) continue;

    if (recipient.softRejected) {
      bounces.push({
        address: recipient.address,
        err: new SMTPError('Mailbox is disabled, try again later', {
          responseCode: 421,
          bounceCategory: 'recipient'
        })
      });
      continue;
    }

    if (recipient.hardRejected) {
      bounces.push({
        address: recipient.address,
        err: new SMTPError('Mailbox is disabled', { ignore_hook: true })
      });
      continue;
    }

    // if it has imap then push it
    // (a mailbox that more than one recipient reaches is stored to once, see
    // `onDataMX` in `helpers/on-data-mx.js`)
    if (recipient.hasIMAP && recipient.aliasIds) {
      for (const aliasId of recipient.aliasIds) {
        if (
          imap.some(
            (obj) =>
              obj.address === recipient.address &&
              String(obj.id) === String(aliasId)
          )
        )
          continue;
        imap.push({
          address: recipient.address,
          id: aliasId,
          vacationResponder: recipient.vacationResponder,
          protection: (recipient.owners?.get(String(aliasId)) || recipient)
            .protection
        });
      }
    }

    for (const address of recipient.addresses) {
      // (of the domain that owns the address, see `owners` above)
      const { webhookKey, protection } = address.owner || recipient;

      // if it's a webhook then return early
      if (address.is_webhook) {
        //
        // NOTE: we group webhooks based off their endpoint
        //       to reduce the number of requests sent across
        //
        // (only for recipients of one domain: the request is signed with
        //  its webhook key, the message checked with its protections, and
        //  the delivery logged for its aliases; recipients of another
        //  domain with the same endpoint get their own request, so that no
        //  domain's key, protections or webhook response are another's)
        //
        const match = normalized.find(
          (r) =>
            r.webhook === address.to &&
            r.webhookKey === webhookKey &&
            _.isEqual(r.protection, protection) &&
            parseHostFromDomainOrAddress(r.recipient) ===
              parseHostFromDomainOrAddress(recipient.address)
        );

        if (match) {
          if (!match.to.includes(address.to)) match.to.push(address.to);

          if (!match.replacements[recipient.address])
            match.replacements[recipient.address] = address.to; // normal;
        } else {
          const replacements = {};
          replacements[recipient.address] = address.to; // normal;
          normalized.push({
            aliasPublicKey: recipient.aliasPublicKey,
            aliasSmimeCertificate: recipient.aliasSmimeCertificate,
            aliasHasWkdDisabled: recipient.aliasHasWkdDisabled,
            vacationResponder: recipient.vacationResponder,
            webhookKey,
            protection,
            webhook: address.to,
            to: [address.to],
            recipient: recipient.address,
            replacements
          });
        }

        continue;
      }

      //
      // Mail Server Tunnel: mail for the domain's own mail server goes
      // through the tunnel app instead of an SMTP connection, which a server
      // behind CGNAT cannot receive (see `forward` in `helpers/on-data-mx`)
      //
      const tunnelDomain = parseHostFromDomainOrAddress(recipient.address);
      const isTunnel =
        recipient.hasTunnel === true &&
        !recipient.srs &&
        typeof address.host === 'string' &&
        address.host.toLowerCase() === tunnelDomain.toLowerCase();

      const replacements = {};
      replacements[recipient.address] = address.to;
      normalized.push({
        ...(isTunnel
          ? { tunnel: tunnelDomain, tunnelId: recipient.tunnelId }
          : {}),
        aliasPublicKey: recipient.aliasPublicKey,
        aliasSmimeCertificate: recipient.aliasSmimeCertificate,
        aliasHasWkdDisabled: recipient.aliasHasWkdDisabled,
        vacationResponder: recipient.vacationResponder,
        protection,
        host: address.host,
        port: recipient.port,
        recipient: recipient.address,
        to: [address.to],
        replacements,
        ...(recipient.srs
          ? { srs: true, srsAddress: recipient.srsAddress }
          : {})
      });
    }
  }

  //
  // the addresses of these that no record names, which a catch-all sends on
  // (see `countTraps` in `helpers/arf-sender-block.js`)
  //
  const catchAll = recipients
    .filter(
      (recipient) =>
        recipient?.catchAllDomain &&
        Array.isArray(recipient.addresses) &&
        recipient.addresses.length > 0
    )
    .map((recipient) => ({
      address: recipient.address,
      domain: recipient.catchAllDomain
    }));

  return { bounces, normalized, imap, catchAll };
}

module.exports = getRecipients;
module.exports.protectionOfSettings = protectionOfSettings;
