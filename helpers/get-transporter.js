/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const os = require('node:os');
const { callbackify } = require('node:util');
const { isIP } = require('node:net');

const { boolean } = require('boolean');
const ip = require('ip');
const isFQDN = require('is-fqdn');
const isSANB = require('is-string-and-not-blank');
const ms = require('ms');
const mxConnect = require('@forwardemail/mx-connect');
const nodemailer = require('nodemailer');
const pify = require('pify');

const isRetryableError = require('./is-retryable-error');
const isSSLError = require('./is-ssl-error');
const isSocketError = require('./is-socket-error');
const isTLSError = require('./is-tls-error');
const isPrivateHost = require('./is-private-host');
const parseRootDomain = require('./parse-root-domain');
const { prepareDaneTlsOptions } = require('./dane-tls-wrapper');
const { createPublicResolve, publicConnectHook } = require('./public-mx-guard');
// eslint-disable-next-line import/no-unassigned-import
require('./smtp-quit');

const env = require('#config/env');
const config = require('#config');

const asyncMxConnect = pify(mxConnect);
const maxConnectTime = ms('1m');

//
// Whether an MX at an address of this host's own network interfaces is
// refused. A self-hosted install that hosts several domains, with MX records
// pointing at its public address, delivers mail from one to another only
// with `SMTP_ALLOW_LOCAL_MX=true` (#610). Every destination must still be a
// public unicast address (`publicConnectHook` and `createPublicResolve`).
//
function shouldBlockLocalAddresses() {
  return (
    env.NODE_ENV !== 'test' &&
    !(boolean(env.SELF_HOSTED) && boolean(env.SMTP_ALLOW_LOCAL_MX))
  );
}

//
// (no `logger`, `debug` or `transactionLog`: nothing reads nodemailer's log
// of a session, and with them every delivery built a silent logger, passed
// it each line of the session, and copied the message for it)
//
const transporterConfig = {
  // mirrors the queue configuration 60s timeout
  connectionTimeout: config.smtpQueueTimeout,
  greetingTimeout: config.smtpQueueTimeout,
  socketTimeout: config.smtpQueueTimeout,
  dnsTimeout: config.smtpQueueTimeout,
  // (a real reply is a few lines; the default is 1 MB of the server's
  // choosing, which is kept on the error and read by every check of it)
  maxResponseSize: 64 * 1024
};

//
// list of hosts that only allow up to 10 concurrent connections per IP
//
/*
const CONCURRENT_HOSTS = new Set([
  'aol.com',
  'cox.net',
  'comcast.net',
  'centurylink.net',
  'centurytel.net',
  'embarqmail.com',
  'frontier.com',
  'frontiernet.net',
  'gallatinriver.net',
  'infinitummail.com',
  'netscape.net',
  'optimum.net',
  'optonline.net',
  'prodigy.net.mx',
  'q.com',
  'rocketmail.com',
  'suddenlink.net',
  'verizon.net',
  'yahoo.co.in',
  'yahoo.co.uk',
  'yahoo.com',
  'yahoo.com.mx',
  'ymail.com',
  'yahoodns.net'
]);
*/

// <https://github.com/MicrosoftDocs/OfficeDocs-Support/blob/public/Exchange/ExchangeOnline/email-delivery/send-receive-emails-socketerror.md#cant-send-or-receive-email-when-using-tls-11-or-tls-10>
// <https://blogs.office.com/2013/04/17/outlook-com-gets-two-step-verification-sign-in-by-alias-and-new-international-domains/>
const OUTLOOK_HOSTS = new Set([
  'hotmail.ac',
  'hotmail.at',
  'hotmail.ba',
  'hotmail.be',
  'hotmail.bs',
  'hotmail.ca',
  'hotmail.ch',
  'hotmail.cl',
  'hotmail.co.at',
  'hotmail.co.il',
  'hotmail.co.ug',
  'hotmail.co.uk',
  'hotmail.co.ve',
  'hotmail.co.za',
  'hotmail.com',
  'hotmail.com.ar',
  'hotmail.com.au',
  'hotmail.com.br',
  'hotmail.com.do',
  'hotmail.com.ly',
  'hotmail.com.pl',
  'hotmail.com.ro',
  'hotmail.com.tr',
  'hotmail.com.ve',
  'hotmail.de',
  'hotmail.dk',
  'hotmail.ee',
  'hotmail.es',
  'hotmail.fi',
  'hotmail.fr',
  'hotmail.gr',
  'hotmail.hu',
  'hotmail.ie',
  'hotmail.it',
  'hotmail.lt',
  'hotmail.lu',
  'hotmail.lv',
  'hotmail.nl',
  'hotmail.no',
  'hotmail.pt',
  'hotmail.se',
  'hotmail.sk',
  'live.at',
  'live.be',
  'live.ca',
  'live.cl',
  'live.co.uk',
  'live.com',
  'live.com.ar',
  'live.com.co',
  'live.com.mx',
  'live.com.pe',
  'live.com.ve',
  'live.de',
  'live.dk',
  'live.fi',
  'live.fr',
  'live.it',
  'live.nl',
  'live.no',
  'live.se',
  'msn.com',
  'msn.nl',
  'outlook.at',
  'outlook.be',
  'outlook.bz',
  'outlook.cl',
  'outlook.co',
  'outlook.co.cr',
  'outlook.co.il',
  'outlook.co.th',
  'outlook.com',
  'outlook.com.ar',
  'outlook.com.au',
  'outlook.com.br',
  'outlook.com.pe',
  'outlook.com.py',
  'outlook.com.tr',
  'outlook.cz',
  'outlook.de',
  'outlook.dk',
  'outlook.ec',
  'outlook.es',
  'outlook.fr',
  'outlook.hn',
  'outlook.ht',
  'outlook.hu',
  'outlook.ie',
  'outlook.in',
  'outlook.it',
  'outlook.jp',
  'outlook.kr',
  'outlook.lv',
  'outlook.mx',
  'outlook.my',
  'outlook.pa',
  'outlook.pt',
  'outlook.sa',
  'outlook.sg',
  'outlook.sk',
  'outlook.uy',
  'passport.com',
  'webtv.net',
  'windowslive.com',
  'hotmail.co.uk',
  'hotmail.com',
  'hotmail.fr',
  'live.co.za',
  'live.com',
  'microsoft.com',
  'msn.com',
  'outlook.co.uk',
  'outlook.com'
]);

const HOSTNAME = os.hostname();
const IP_ADDRESS = ip.address();

async function getTransporter(options = {}, err) {
  const {
    ignoreMXHosts,
    mxLastError,
    target,
    port,
    resolver,
    logger,
    cache,
    // client
    envelope
  } = options;

  // safeguard to ensure port is always a number
  if (typeof port === 'string') throw new TypeError('Port must be a number');

  let mx = {
    host: target,
    port
  };

  // Custom SMTP forwarding bypasses mx-connect to avoid recursive MX lookups.
  // Resolve a hostname exactly once, reject every non-public DNS answer, and
  // connect to one validated address.  This blocks internal-network probing and
  // eliminates the DNS-rebinding window between validation and SMTP connection.
  if (env.NODE_ENV !== 'test' && port !== 25) {
    if (isPrivateHost(target)) {
      const error = new Error('Custom SMTP target is not publicly routable');
      error.code = 'EPRIVATEHOST';
      throw error;
    }

    if (!isIP(target)) {
      // (a lookup that got no answer, e.g. it timed out, is kept, so the
      // message is retried instead of the target being refused for good)
      let lookupError;
      const noAnswer = (err) => {
        if (isRetryableError.isTemporaryDnsError(err)) lookupError = err;
        return [];
      };

      const [addresses4, addresses6] = await Promise.all([
        resolver.resolve4(target).catch(noAnswer),
        resolver.resolve6(target).catch(noAnswer)
      ]);
      const addresses = [...addresses4, ...addresses6];

      if (addresses.length === 0 && lookupError) throw lookupError;

      if (
        addresses.length === 0 ||
        addresses.some((address) => !isIP(address) || isPrivateHost(address))
      ) {
        const error = new Error('Custom SMTP target is not publicly routable');
        error.code = 'EPRIVATEHOST';
        throw error;
      }

      // Retain the original hostname for SNI while pinning the socket to this
      // inspected public address rather than performing a second DNS lookup.
      mx.hostname = target;
      mx.host = addresses[0];
    }
  }

  //
  // TODO: rewrite to use SMTPConnection object instead of nodemailer
  //       <https://github.com/nodemailer/nodemailer/issues/1575>
  //

  // this is required since custom port forwarding would be recursive otherwise
  if (env.NODE_ENV === 'test' || port === 25) {
    // <https://github.com/zone-eu/mx-connect#configuration-options>
    mx = await asyncMxConnect({
      ignoreMXHosts,
      mxLastError,
      target,
      port,
      localAddress: IP_ADDRESS,
      localHostname: HOSTNAME,
      // the default in mx-connect is 300s (5 min)
      // <https://github.com/zone-eu/mx-connect/blob/f9e20ceff5a4a7cfb85fba58ca2f040aaa7c2358/lib/get-connection.js#L6>
      maxConnectTime,
      dnsOptions: {
        blockLocalAddresses: shouldBlockLocalAddresses(),
        // <https://github.com/zone-eu/mx-connect/pull/4>
        // (A/AAAA answers are limited to public unicast addresses whatever
        // `blockLocalAddresses` is, which only covers the loopback and
        // private ranges and this host's own addresses)
        // (this resolver is also the one used to look up and connect to the
        // MTA-STS policy host, so the policy is never fetched from an
        // internal address either)
        resolve:
          env.NODE_ENV === 'test'
            ? callbackify(resolver.resolve.bind(resolver))
            : createPublicResolve(callbackify(resolver.resolve.bind(resolver)))
      },
      // refuse to connect to any address that is not public unicast
      // (also covers IP address targets and MX exchanges that skip DNS)
      ...(env.NODE_ENV === 'test' ? {} : { connectHook: publicConnectHook }),
      mtaSts: {
        enabled: config.env !== 'test',
        logger(results) {
          logger[results.success ? 'info' : 'error']('MTA-STS', {
            results
          });
        },
        cache
      },
      //
      // DANE/TLSA support (RFC 6698, RFC 7671, RFC 7672)
      // <https://github.com/zone-eu/mx-connect/pull/22>
      //
      // Uses tangerine (the same resolver used for MX/A/AAAA lookups)
      // to resolve TLSA records via DNS-over-HTTPS, which provides
      // authenticated denial of existence (similar to DNSSEC validation).
      //
      // NOTE: DANE is disabled in test environments since test MX servers
      //       do not publish TLSA records and DANE verification would fail.
      //
      dane: {
        enabled: config.env !== 'test',
        //
        // Custom TLSA resolver using tangerine (DNS-over-HTTPS)
        // This ensures TLSA lookups go through the same trusted resolver
        // as all other DNS queries, providing DNSSEC-equivalent security.
        //
        // <https://github.com/zone-eu/mx-connect/blob/master/lib/dane.js>
        //
        async resolveTlsa(name) {
          // tangerine's resolve method returns an array of records
          // for TLSA type (52), the records contain usage, selector, mtype, cert
          const records = await resolver.resolve(name, 'TLSA');
          return records;
        },
        //
        // RFC 7672 Section 2.2.2: Check DNSSEC validation status of MX host
        // before attempting TLSA lookups. If the MX host's A/AAAA zone is
        // not DNSSEC-signed ("insecure"), TLSA lookups are skipped to avoid
        // unnecessary TLSA queries for unsigned zones.
        //
        // Uses tangerine's `dnssecSecure` option which sets the EDNS0 DO
        // (DNSSEC OK) flag in the outgoing DoH query. The upstream resolver
        // (Cloudflare/Google) validates DNSSEC and sets the AD (Authenticated
        // Data) flag in the response when the zone is signed.
        // tangerine returns `{ secure: Boolean(flag_ad) }`.
        //
        async checkDnssecSecure(hostname) {
          try {
            return await resolver.resolve(hostname, 'A', {
              dnssecSecure: true
            });
          } catch {
            // Fall back to AAAA for IPv6-only hosts
            return resolver.resolve(hostname, 'AAAA', { dnssecSecure: true });
          }
        },
        //
        // Log DANE events for monitoring and debugging
        // (mirrors the MTA-STS logger pattern)
        //
        logger(results) {
          logger[results.success ? 'info' : 'error']('DANE', {
            results
          });
        },
        //
        // Enforce DANE verification in production (reject on failure)
        // In non-production environments, log but don't reject
        //
        //
        // RFC 7672 Section 2.2: DANE verification is always enforced
        // when TLSA records are present and the zone is DNSSEC-signed.
        // There is no opt-out — the `verify` flag has been removed from
        // the underlying createDaneVerifier function.
        //
        verify: true
      }
    });
  }

  //
  // if the SMTP response was from trusted root host and it was rejected for spam
  // then denylist the sender (probably a low-reputation domain name spammer)
  //
  let truthSource = false;
  if (
    mx &&
    isSANB(mx.hostname) &&
    isFQDN(mx.hostname) &&
    config.truthSources.has(parseRootDomain(mx.hostname))
  )
    truthSource = parseRootDomain(mx.hostname);

  //
  // RFC 8689 Section 5: TLS-Required: No header overrides requireTLS
  //
  // NOTE: DANE with valid TLSA records (mx.daneEnabled) also requires TLS
  // per RFC 7672 Section 2.2 - "DANE clients MUST use TLS"
  //
  const requireTLS = envelope?.tlsOptional
    ? false
    : Boolean(
        envelope?.requireTLS ||
          Boolean(mx.policyMatch && mx.policyMatch.mode === 'enforce') ||
          mx.daneEnabled ||
          (truthSource && OUTLOOK_HOSTS.has(truthSource)) ||
          (truthSource && truthSource === 'google.com')
      );

  //
  // attempt to send the email with TLS
  //
  const tls = {
    minVersion: requireTLS ? 'TLSv1.2' : 'TLSv1',
    // ignore self-signed cert warnings if we are forwarding to a custom port
    // (since a lot of sysadmins generate self-signed certs or forget to renew)
    rejectUnauthorized: requireTLS && mx.port === 25
  };

  if (isFQDN(mx.hostname)) tls.servername = mx.hostname;

  //
  // DANE/TLSA: Post-handshake certificate verification (RFC 6698, RFC 7672)
  //
  // When DANE is enabled, prepareDaneTlsOptions installs a persistent
  // tls.connect wrapper (on first call) and stores the DANE verifier,
  // hostname, and TLSA records on the per-connection TLS options object.
  // The TLSA records are passed through for DANE-TA (usage 2) chain
  // verification — see helpers/dane-tls-wrapper.js for details.
  //
  if (mx.daneEnabled && typeof mx.daneVerifier === 'function') {
    prepareDaneTlsOptions(tls, mx.daneVerifier, mx.hostname, mx.tlsaRecords);
  }

  // <https://github.com/nodemailer/nodemailer/issues/1517>
  // <https://gist.github.com/andris9/a13d9b327ea81d620ea89926d2097921>
  if (!mx.socket && !isIP(mx.host) && isFQDN(mx.host)) {
    try {
      const [host] = await resolver.resolve(mx.host);
      if (isIP(host)) mx.host = host;
    } catch (err) {
      // NOTE: these are mostly ETIMEDOUT
      if (isRetryableError(err)) logger.debug(err);
      else logger.error(err);
    }
  }

  // if there was a TLS, SSL, or ECONNRESET then attempt to ignore STARTTLS
  //
  // NOTE: when DANE is enabled (mx.daneEnabled), we must NOT ignore TLS
  // per RFC 7672 Section 2.2 - DANE requires TLS regardless of prior errors
  //
  const ignoreTLS = Boolean(
    !requireTLS &&
      !mx.daneEnabled &&
      err &&
      (isSocketError(err) ||
        isSSLError(err) ||
        isTLSError(err) ||
        err.code === 'ECONNRESET')
  );

  const opportunisticTLS = Boolean(!requireTLS && !ignoreTLS);

  //
  // end the session with QUIT for providers that limit how many sessions an
  // IP may have open (e.g. Comcast), which may count one dropped without it
  // for a while (see `helpers/smtp-quit.js`)
  //
  const mxName = isSANB(mx.hostname) ? mx.hostname : target;
  const quitBeforeClose = Boolean(
    isSANB(mxName) &&
      config.smtpSessionLimits.has(
        isIP(mxName) ? mxName : parseRootDomain(mxName)
      )
  );

  const transporter = nodemailer.createTransport({
    ...transporterConfig,
    secure: false,
    secured: false,
    name: HOSTNAME,
    requireTLS,
    ignoreTLS,
    opportunisticTLS,
    tls,
    host: mx.host,
    port: mx.port,
    quitBeforeClose,
    ...(mx.socket ? { connection: mx.socket } : {})
  });

  return {
    truthSource,
    mx,
    requireTLS,
    ignoreTLS,
    opportunisticTLS,
    tls,
    transporter
  };
}

module.exports = getTransporter;
module.exports.shouldBlockLocalAddresses = shouldBlockLocalAddresses;
