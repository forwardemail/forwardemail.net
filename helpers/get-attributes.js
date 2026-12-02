/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const punycode = require('node:punycode');
const os = require('node:os');

const isFQDN = require('is-fqdn');
const isSANB = require('is-string-and-not-blank');
const { spf } = require('mailauth/lib/spf');
const _ = require('#helpers/lodash');

const checkSRS = require('#helpers/check-srs');

const { checkHeaderSRS } = checkSRS;
const getHeaders = require('#helpers/get-headers');
const isPrivateHost = require('#helpers/is-private-host');
const logger = require('#helpers/logger');
const parseAddresses = require('#helpers/parse-addresses');
const parseHostFromDomainOrAddress = require('#helpers/parse-host-from-domain-or-address');
const parseRootDomain = require('#helpers/parse-root-domain');

const config = require('#config');

const HOSTNAME = os.hostname();

//
// NOTE: regex to match noreply root domains (e.g. noreply.com, noreply.net, no-reply.org)
//       these are commonly used in Reply-To headers and should not trigger denylist checks
//       we check the root domain to prevent bypasses like mymalicious.noreply.com
//
const NOREPLY_ROOT_DOMAIN_REGEX = /^no[-_]?reply\.[a-z]+$/i;

//
// NOTE: set of RFC 2606 and other reserved/non-routable TLDs (from config.testDomains)
//       Reply-To addresses using these TLDs (e.g. devnull@localhost.invalid) are
//       harmless placeholders and must be filtered before parseHostFromDomainOrAddress
//       is called, since that function throws for non-FQDN domains
//
const RESERVED_TLDS = new Set(config.testDomains);

//
// NOTE: the `isAligned` option can be set to `true` if we want to
//       only return metadata that is verified and aligned
//       (e.g. a MAIL FROM that has aligned SPF or DKIM)
//       (e.g. a From header that has aligned SPF or DKIM)
//       (e.g. a Reply-To header that has aligned SPF or DKIM)
//
async function getAttributes(headers, session, resolver, isAligned = false) {
  const replyToAddresses = parseAddresses(getHeaders(headers, 'reply-to'));

  //
  // NOTE: `session.resolvedClientHostname` is only set when the reverse
  //       hostname forward-confirmed (FCrDNS, see `helpers/on-connect.js`),
  //       so it and the connecting IP are the only session values a client
  //       cannot choose for itself.
  //
  const arr = [
    session.resolvedClientHostname,
    session.resolvedRootClientHostname,
    session.remoteAddress
  ];

  //
  // NOTE: we include the raw (unconfirmed) reverse hostname and the EHLO/HELO
  //       hostname for denylist *checking*. Although both can be spoofed, if a
  //       known-bad domain is used there we should still block it: a spoofed
  //       value can only hurt the party that spoofed it. (HELO also covers the
  //       IPv6 case where rDNS is unavailable.)
  //
  //       Both are deliberately left out of the aligned set, which is what
  //       gets *added* to the denylist after bounces: otherwise anyone could
  //       get a third party's domain denylisted by sending spam with a PTR or
  //       HELO of that domain.
  //
  if (!isAligned) {
    arr.push(
      session.unconfirmedClientHostname,
      session.unconfirmedRootClientHostname
    );

    if (
      isSANB(session.hostNameAppearsAs) &&
      isFQDN(session.hostNameAppearsAs)
    ) {
      const heloDomain = session.hostNameAppearsAs.toLowerCase();
      // Skip private/reserved hostnames (e.g. .local, .test, .localhost, link-local)
      // to avoid false-positive denylist hits from local/internal MTAs
      if (!isPrivateHost(heloDomain)) {
        arr.push(heloDomain);
        const heloRoot = parseRootDomain(heloDomain);
        if (heloRoot !== heloDomain) arr.push(heloRoot);
      }
    }
  }

  const from = [
    // check the From header
    session.originalFromAddress,
    // check the From header domains
    session.originalFromAddressDomain,
    // check the From header root domains
    session.originalFromAddressRootDomain
  ];

  //
  // NOTE: filter out Reply-To addresses with reserved/non-routable TLDs
  //       (e.g. devnull@localhost.invalid from Gentoo bug tracker)
  //       This MUST happen before parseHostFromDomainOrAddress which throws for non-FQDN domains.
  //       We extract the domain from the raw address string to avoid the FQDN check.
  //
  // NOTE: also filter out noreply domains from Reply-To to prevent false positive denylist hits
  //       (e.g. noreply.com, noreply.net, no-reply.org are commonly used placeholder domains)
  //       we check the root domain to prevent bypasses like mymalicious.noreply.com
  //
  const filteredReplyToAddresses = replyToAddresses.filter((addr) => {
    const resolved = checkHeaderSRS(addr);
    // extract domain from raw address (before calling parseHostFromDomainOrAddress)
    const atPos = resolved.lastIndexOf('@');
    const rawDomain =
      atPos === -1
        ? resolved.toLowerCase().trim()
        : resolved
            .slice(atPos + 1)
            .toLowerCase()
            .trim();
    const dotPos = rawDomain.lastIndexOf('.');
    const tld = dotPos === -1 ? rawDomain : rawDomain.slice(dotPos + 1);
    // filter reserved TLDs (e.g. .invalid, .localhost, .test, .example)
    if (RESERVED_TLDS.has(tld)) return false;
    // filter noreply domains
    const domain = parseHostFromDomainOrAddress(resolved);
    const rootDomain = parseRootDomain(domain);
    return !NOREPLY_ROOT_DOMAIN_REGEX.test(rootDomain);
  });

  const replyTo = [
    // check the Reply-To header
    ...filteredReplyToAddresses.map((addr) =>
      checkHeaderSRS(addr).toLowerCase()
    ),
    // check the Reply-To header domains
    ...filteredReplyToAddresses.map((addr) =>
      parseHostFromDomainOrAddress(checkHeaderSRS(addr))
    ),
    // check the Reply-To header root domains
    ...filteredReplyToAddresses.map((addr) =>
      parseRootDomain(parseHostFromDomainOrAddress(checkHeaderSRS(addr)))
    )
  ];

  const mailFrom = [];
  if (isSANB(session.envelope.mailFrom.address)) {
    mailFrom.push(
      // check the MAIL FROM (if provided; lowercased)
      checkSRS(session.envelope.mailFrom.address).toLowerCase(),
      // check the MAIL FROM host (if provided; lowercased)
      parseHostFromDomainOrAddress(checkSRS(session.envelope.mailFrom.address)),
      // check the MAIL FROM host root (if provided; lowercased)
      // (but only if the root domain was not equal to the parsed host)
      parseRootDomain(
        parseHostFromDomainOrAddress(
          checkSRS(session.envelope.mailFrom.address)
        )
      )
    );
  }

  if (isAligned) {
    //
    // An address (and its domain) is taken as the sender's only when both a
    // DKIM signature of its domain (or one above it) passed and the server
    // the message came from is one SPF passes for under it: a signed message
    // anyone has a copy of can be sent again, from anywhere, and SPF alone
    // passes for anyone who sends through the same provider, either of which
    // could otherwise have someone else's address or domain denylisted (see
    // `addToDenylist` in `helpers/on-data-mx.js`), and then its user
    // banned (see `jobs/check-denylisted-users.js`)
    //
    const isSigned = (address) => {
      const domain = parseHostFromDomainOrAddress(checkSRS(address));
      return (
        session?.signingDomains?.size > 0 &&
        (session.signingDomains.has(domain) ||
          session.signingDomains.has(parseRootDomain(domain)))
      );
    };

    const passesSpf = async (address) => {
      try {
        const result = await spf({
          ip: session.remoteAddress,
          helo: session.hostNameAppearsAs,
          mta: HOSTNAME,
          resolver: resolver.resolve,
          sender: checkSRS(address).toLowerCase()
        });
        return result?.status?.result === 'pass';
      } catch (err) {
        logger.warn(err);
        return false;
      }
    };

    // the From header
    // <https://github.com/postalsys/mailauth/blob/41b8e03207fa175d3bc8998ed13e2ca40ac793f2/lib/spf/index.js#L214-L252>
    if (
      isSANB(session.originalFromAddress) &&
      session?.spfFromHeader?.status?.result === 'pass' &&
      isSigned(session.originalFromAddress)
    )
      arr.push(...from);

    // each Reply-To address that is the sender's (not every one when any is,
    // as one could name someone else's beside their own)
    for (const address of filteredReplyToAddresses) {
      const resolved = checkHeaderSRS(address).toLowerCase();
      if (isSigned(resolved) && (await passesSpf(resolved))) {
        const domain = parseHostFromDomainOrAddress(resolved);
        arr.push(resolved, domain, parseRootDomain(domain));
      }
    }

    // the MAIL FROM
    if (
      isSANB(session.envelope.mailFrom.address) &&
      isSigned(session.envelope.mailFrom.address) &&
      (await passesSpf(session.envelope.mailFrom.address))
    )
      arr.push(...mailFrom);
  } else {
    arr.push(...from, ...replyTo, ...mailFrom);
  }

  return _.uniq(
    _.compact(
      arr.map((str) =>
        typeof str === 'string'
          ? punycode.toASCII(str).toLowerCase().trim()
          : null
      )
    )
  );
}

module.exports = getAttributes;
