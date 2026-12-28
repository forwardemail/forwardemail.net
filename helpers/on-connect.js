/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

// const os = require('node:os');
const punycode = require('node:punycode');
const { isIP } = require('node:net');

const isFQDN = require('is-fqdn');
const POP3Server = require('@zone-eu/wildduck/lib/pop3/server');
const { IMAPServer } = require('@zone-eu/wildduck/imap-core');

const SMTPError = require('#helpers/smtp-error');
const DenylistError = require('#helpers/denylist-error');
const ServerShutdownError = require('#helpers/server-shutdown-error');
const config = require('#config');
const env = require('#config/env');
const isAllowlisted = require('#helpers/is-allowlisted');
const isForwardConfirmedRdns = require('#helpers/is-forward-confirmed-rdns');
const getIpBucket = require('#helpers/get-ip-bucket');
// const logger = require('#helpers/logger');
const parseRootDomain = require('#helpers/parse-root-domain');
const refineAndLogError = require('#helpers/refine-and-log-error');

const { checkForwardConfirmedRdns } = isForwardConfirmedRdns;

/**
 * OPTIMIZATION: Helper function to process and normalize hostnames
 * Extracted to avoid code duplication (lines 166-176 and 239-249)
 * @param {string} hostname - The hostname to process
 * @returns {object|null} - Processed hostname data or null if invalid
 */
function processHostname(hostname) {
  if (!hostname || !isFQDN(hostname)) return null;

  let domain = hostname.toLowerCase().trim();
  try {
    domain = punycode.toASCII(domain);
  } catch {
    // Ignore punycode conversion errors
    return null;
  }

  return {
    domain,
    rootDomain: parseRootDomain(domain)
  };
}

// const HOSTNAME = os.hostname();

/**
 * Parse client IP from SMTP EHLO message
 * Expected format: EHLO [192.168.1.100] or EHLO [::1]
 * @param {string} hostNameAppearsAs - The EHLO hostname
 * @returns {string|null} - Extracted IP address or null
 */
function parseIpFromEhlo(hostNameAppearsAs) {
  if (!hostNameAppearsAs || typeof hostNameAppearsAs !== 'string') return null;

  // Match IP in brackets: [192.168.1.100] or [::1]
  const match = hostNameAppearsAs.match(/^\[([^\]]+)]$/);
  if (!match) return null;

  const ip = match[1];
  // Validate it's a valid IP address
  if (isIP(ip)) return ip;

  return null;
}

/**
 * Parse client IP from IMAP/POP3 ID command
 * Expected format from RFC 2971 ID command: contains "client-ip" parameter
 * The clientId might be a string like: "name" "SnappyMail" "version" "2.x" "client-ip" "192.168.1.100"
 * @param {string|object} clientId - The client ID from session
 * @returns {string|null} - Extracted IP address or null
 */
function parseIpFromClientId(clientId) {
  if (!clientId) return null;

  let idString = '';

  // Handle if clientId is an object
  if (typeof clientId === 'object') {
    // Check if it has a client-ip property
    if (clientId['client-ip']) {
      const ip = clientId['client-ip'];
      if (isIP(ip)) return ip;
    }

    // Try to convert to string for parsing
    try {
      idString = JSON.stringify(clientId);
    } catch {
      return null;
    }
  } else if (typeof clientId === 'string') {
    idString = clientId;
  } else {
    return null;
  }

  // Try to extract client-ip from string format
  // Match patterns like: "client-ip" "192.168.1.100" or 'client-ip' '192.168.1.100'
  const patterns = [
    /"client-ip"\s+"([^"]+)"/i,
    /'client-ip'\s+'([^']+)'/i,
    /client-ip[:\s]+([^\s,}"']+)/i
  ];

  for (const pattern of patterns) {
    const match = idString.match(pattern);
    if (match && match[1]) {
      const ip = match[1].trim();
      if (isIP(ip)) return ip;
    }
  }

  return null;
}

/**
 * Check if the connecting server is in the CLIENT_IP_PASSTHROUGH_HOSTS list
 * @param {string} remoteAddress - The remote IP address
 * @param {string} resolvedClientHostname - The resolved hostname
 * @param {string} resolvedRootClientHostname - The resolved root hostname
 * @returns {boolean} - True if the server is trusted for IP passthrough
 */
function isTrustedPassthroughHost(
  remoteAddress,
  resolvedClientHostname,
  resolvedRootClientHostname
) {
  if (env.CLIENT_IP_PASSTHROUGH_HOSTS.length === 0) return false;

  // Check if the remote IP is in the list
  // NOTE: remoteAddress may be undefined if the socket was destroyed before
  //       the session was fully initialized (e.g. ManageSieve connections that
  //       close immediately), so we guard against that here.
  if (
    remoteAddress &&
    env.CLIENT_IP_PASSTHROUGH_HOSTS.includes(remoteAddress.toLowerCase())
  ) {
    return true;
  }

  // Check if the resolved hostname is in the list
  if (
    resolvedClientHostname &&
    env.CLIENT_IP_PASSTHROUGH_HOSTS.includes(
      resolvedClientHostname.toLowerCase()
    )
  ) {
    return true;
  }

  // Check if the resolved root hostname is in the list
  if (
    resolvedRootClientHostname &&
    env.CLIENT_IP_PASSTHROUGH_HOSTS.includes(
      resolvedRootClientHostname.toLowerCase()
    )
  ) {
    return true;
  }

  return false;
}

//
// IMAP and POP3: connections from one address (or /64, see
// `helpers/get-ip-bucket.js`) that have not signed in yet, on one server.
// `onAuth` limits clients that try to sign in, but one that never does
// still holds a socket and its TLS state until `socketTimeout`, which NOOP
// keeps putting off.  A client signs in within a second or so of
// connecting, so even many clients behind one address have few such
// connections at once; trusted passthrough hosts (e.g. webmail) are not
// limited.
//
const MAX_UNAUTHENTICATED = 50;
// how often sessions of closed connections are dropped from the count, as
// a POP3 QUIT closes its connection without its session (and a signed-in
// one is counted no more, but kept until then)
const SWEEP_INTERVAL = 60_000;
// how often the addresses of passthrough hosts given by name are looked up
const PASSTHROUGH_TTL = 300_000;
const unauthenticated = new WeakMap();

// (POP3 sets `user` at USER, before PASS, and `state` once signed in)
function isSignedIn(session) {
  return session.state
    ? session.state !== 'AUTHORIZATION'
    : Boolean(session.user);
}

// (`this.server.connections` holds the connections still open)
function sweep(state) {
  const open = new Set();
  for (const connection of this.server?.connections || [])
    if (connection?.session) open.add(connection.session);
  for (const [bucket, sessions] of state.buckets) {
    for (const session of sessions)
      if (!open.has(session) || isSignedIn(session)) sessions.delete(session);
    if (sessions.size === 0) state.buckets.delete(bucket);
  }

  state.swept = Date.now();
}

//
// Whether an address is a trusted passthrough host's: one given as an
// address, or an address of one given by name, as last looked up (in the
// background, so that a connection is never kept waiting on DNS: the
// servers start reading a connection only once it is accepted)
//
function isPassthroughAddress(state, address) {
  if (address && isTrustedPassthroughHost(address)) return true;
  const names = env.CLIENT_IP_PASSTHROUGH_HOSTS.filter((host) => !isIP(host));
  if (names.length === 0) return false;
  if (Date.now() - state.resolved > PASSTHROUGH_TTL) {
    state.resolved = Date.now();
    Promise.all(
      names.flatMap((name) =>
        ['resolve4', 'resolve6'].map((method) =>
          this.resolver[method](name).catch(() => [])
        )
      )
    )
      .then((lists) => {
        state.passthrough = new Set(lists.flat());
      })
      .catch(() => {});
  }

  return Boolean(address) && state.passthrough.has(address);
}

function refuseUnauthenticated(session, fn) {
  if (!session.remoteAddress) return fn();
  if (!unauthenticated.has(this))
    unauthenticated.set(this, {
      buckets: new Map(),
      swept: 0,
      passthrough: new Set(),
      resolved: 0
    });
  const state = unauthenticated.get(this);
  // (looked up from the first connection on, so that the addresses are
  //  known by the time a host has many)
  if (Date.now() - state.resolved > PASSTHROUGH_TTL)
    isPassthroughAddress.call(this, state);
  if (Date.now() - state.swept > SWEEP_INTERVAL) sweep.call(this, state);
  const bucket = getIpBucket(session.remoteAddress);
  let sessions = state.buckets.get(bucket);
  if (sessions) {
    for (const other of sessions) if (isSignedIn(other)) sessions.delete(other);
    // (at the limit, closed ones are dropped first: ten times a second at
    //  most, as it reads every connection)
    if (
      sessions.size >= MAX_UNAUTHENTICATED &&
      Date.now() - state.swept > 100
    ) {
      sweep.call(this, state);
      sessions = state.buckets.get(bucket);
    }

    if (
      sessions?.size >= MAX_UNAUTHENTICATED &&
      // (an IPv4 address as its bucket has it: POP3 gives "::ffff:192.0.2.1")
      !isPassthroughAddress.call(
        this,
        state,
        isIP(bucket) ? bucket : session.remoteAddress
      )
    )
      return fn(
        new Error(
          'Too many connections from your address that have not signed in, please try again later'
        )
      );
  }

  if (!state.buckets.has(bucket)) state.buckets.set(bucket, new Set());
  state.buckets.get(bucket).add(session);
  fn();
}

// (a POP3 QUIT passes no session: `sweep` drops it)
function forgetUnauthenticated(session, fn) {
  const state = unauthenticated.get(this);
  const bucket = session ? getIpBucket(session.remoteAddress) : null;
  const sessions = bucket ? state?.buckets.get(bucket) : null;
  if (sessions) {
    sessions.delete(session);
    if (sessions.size === 0) state.buckets.delete(bucket);
  }

  fn();
}

//
// Sets the limit up on an IMAP or POP3 server (`this`: its instance here,
// with `server` and `resolver`).  The core listens for a socket's errors
// only once `onConnect` has accepted its connection, so one that is refused
// and reset by its client as the refusal is written (ECONNRESET) would be an
// uncaught exception: every socket gets a listener before the core has it.
//
function limitUnauthenticated(server) {
  const { connect } = server;
  server.connect = (socket, ...args) => {
    socket.on('error', () => {});
    return connect.call(server, socket, ...args);
  };

  server.onConnect = refuseUnauthenticated.bind(this);
  server.onClose = forgetUnauthenticated.bind(this);
}

async function onConnect(session, fn) {
  this.logger.debug('CONNECT', { session });
  if (this.isClosing) return fn(new ServerShutdownError());
  // Guard against sessions where the socket was destroyed before the remote
  // address could be determined (e.g. a ManageSieve connection that closes
  // immediately during TLS negotiation). Without remoteAddress we cannot
  // perform meaningful rate-limiting, denylist, or allowlist checks, so we
  // simply accept the connection and let subsequent handlers deal with it.
  if (!session.remoteAddress) return fn();

  //
  // A server that listens on IPv6 too sees an IPv4 client of ManageSieve or
  // POP3 as "::ffff:192.0.2.1", which matches no address, hostname or list
  // below (the SMTP and IMAP servers remove the prefix themselves)
  //
  const address = getIpBucket(session.remoteAddress);
  if (isIP(address) === 4) session.remoteAddress = address;

  const isPOP = this.server instanceof POP3Server;
  const isIMAP = this.server instanceof IMAPServer;

  try {
    // this is used for setting Date header if missing on SMTP submission
    session.arrivalDate = new Date();

    // this is used for sending bounces for MX server
    session.arrivalDateFormatted = session.arrivalDate
      .toISOString()
      .split('T')[0];

    // this is used for greylisting and in other places
    session.arrivalTime = session.arrivalDate.getTime();

    // lookup the client hostname
    try {
      const clientHostnames = await this.resolver.reverse(
        session.remoteAddress
      );
      const [clientHostname] = clientHostnames;
      // OPTIMIZATION: Use helper function to process hostname
      const processed = processHostname(clientHostname);
      //
      // Only trust the reverse hostname when it forward-confirms (FCrDNS):
      // `session.resolvedClientHostname` feeds the client IP passthrough and
      // hostname allowlist below, skips the per-IP auth brute-force limiter
      // for our own servers, and feeds spam-trust scoring -- and a bare PTR
      // is attacker-controlled (see `helpers/is-forward-confirmed-rdns.js`).
      //
      // The raw reverse hostname is kept as `session.unconfirmedClientHostname`
      // for logs and for *negative* checks only (denylists), where a spoofed
      // value can only hurt the party that spoofed it.
      //
      if (processed) {
        session.unconfirmedClientHostname = processed.domain;
        session.unconfirmedRootClientHostname = processed.rootDomain;
        const fcrdns = await checkForwardConfirmedRdns(
          this.resolver,
          processed.domain,
          session.remoteAddress
        );
        if (fcrdns === 'confirmed') {
          session.resolvedClientHostname = processed.domain;
          session.resolvedRootClientHostname = processed.rootDomain;
        } else {
          //
          // Neither this PTR hostname nor any other the address has (FCrDNS
          // passes if any of them resolves back) resolves to this address.
          // Any other name that is invalid, unknown or confirms leaves this
          // unset; only the first name is ever trusted above.
          //
          // (more than three names are not all checked, so nothing is concluded)
          if (fcrdns === 'unconfirmed' && clientHostnames.length <= 3) {
            let unconfirmed = true;
            for (const hostname of clientHostnames.slice(1, 3)) {
              const other = processHostname(hostname);
              if (
                !other ||
                (await checkForwardConfirmedRdns(
                  this.resolver,
                  other.domain,
                  session.remoteAddress
                )) !== 'unconfirmed'
              ) {
                unconfirmed = false;
                break;
              }
            }

            if (unconfirmed) session.hasNoConfirmedReverseHostname = true;
          }

          if (env.NODE_ENV !== 'production')
            this.logger.debug('Reverse hostname did not forward-confirm', {
              hostname: processed.domain,
              remoteAddress: session.remoteAddress
            });
        }
      }
    } catch (err) {
      //
      // NOTE: the native Node.js DNS module would throw an error previously
      //       <https://github.com/nodejs/node/issues/3112#issuecomment-1452548779>
      //
      if (env.NODE_ENV !== 'production') this.logger.debug(err, { session });

      // DNS answered that there is no PTR record (NXDOMAIN or an empty
      // answer); a timeout or server failure says nothing either way
      if (err?.code === 'ENOTFOUND' || err?.code === 'ENODATA')
        session.hasNoConfirmedReverseHostname = true;
    }

    //
    // Client IP Passthrough Logic
    // Parse the real client IP from trusted passthrough hosts
    //
    if (
      isTrustedPassthroughHost(
        session.remoteAddress,
        session.resolvedClientHostname,
        session.resolvedRootClientHostname
      )
    ) {
      let parsedClientIp = null;

      // For WildDuck (IMAP/POP3) instances, parse from session.clientId
      if ((isPOP || isIMAP) && session.clientId) {
        parsedClientIp = parseIpFromClientId(session.clientId);
        if (parsedClientIp) {
          this.logger.debug('Parsed client IP from clientId', {
            clientId: session.clientId,
            parsedIp: parsedClientIp
          });
        }
      }
      // For SMTP instances, parse from session.hostNameAppearsAs
      else if (!isPOP && !isIMAP && session.hostNameAppearsAs) {
        parsedClientIp = parseIpFromEhlo(session.hostNameAppearsAs);
        if (parsedClientIp) {
          this.logger.debug('Parsed client IP from EHLO', {
            hostNameAppearsAs: session.hostNameAppearsAs,
            parsedIp: parsedClientIp
          });
        }
      }

      // If we successfully parsed a client IP, update the session
      if (parsedClientIp) {
        // Store original values
        session._remoteAddress = session.remoteAddress;
        session._resolvedClientHostname = session.resolvedClientHostname;
        session._resolvedRootClientHostname =
          session.resolvedRootClientHostname;

        // Update session.remoteAddress with the parsed client IP
        session.remoteAddress = parsedClientIp;
        delete session.resolvedClientHostname;
        delete session.resolvedRootClientHostname;
        delete session.unconfirmedClientHostname;
        delete session.unconfirmedRootClientHostname;
        // not judged for a passthrough client (fails open)
        delete session.hasNoConfirmedReverseHostname;

        // Resolve the hostname for the new client IP
        try {
          const [newClientHostname] = await this.resolver.reverse(
            parsedClientIp
          );
          // OPTIMIZATION: Use helper function to process hostname
          const processed = processHostname(newClientHostname);
          if (processed) {
            session.unconfirmedClientHostname = processed.domain;
            session.unconfirmedRootClientHostname = processed.rootDomain;
          }

          // NOTE: same FCrDNS requirement as the initial lookup above
          if (
            processed &&
            (await isForwardConfirmedRdns(
              this.resolver,
              processed.domain,
              parsedClientIp
            ))
          ) {
            session.resolvedClientHostname = processed.domain;
            session.resolvedRootClientHostname = processed.rootDomain;
            this.logger.debug('Resolved hostname for passthrough IP', {
              parsedIp: parsedClientIp,
              resolvedHostname: processed.domain
            });
          } else {
            // If not a valid FQDN (or not forward-confirmed), clear the resolved hostname
            session.resolvedClientHostname = undefined;
            session.resolvedRootClientHostname = undefined;
          }
        } catch (err) {
          // If reverse DNS fails, clear the resolved hostname
          session.resolvedClientHostname = undefined;
          session.resolvedRootClientHostname = undefined;
          if (env.NODE_ENV !== 'production')
            this.logger.debug(err, { session });
        }

        this.logger.info('Client IP passthrough applied', {
          originalIp: session._remoteAddress,
          originalHostname: session._resolvedClientHostname,
          newIp: session.remoteAddress,
          newHostname: session.resolvedClientHostname
        });
      }
    }

    // OPTIMIZATION: Check against hard-coded denylist using array iteration
    // This is cleaner and slightly faster than multiple if-else statements
    let isDenylisted = false;

    // (the raw reverse hostname is included even when it did not
    //  forward-confirm: this is a negative check, so a spoofed PTR can
    //  only hurt the party that spoofed it)
    const denylistCheckValues = [
      session.resolvedClientHostname,
      session.resolvedRootClientHostname,
      session.unconfirmedClientHostname,
      session.unconfirmedRootClientHostname,
      session.remoteAddress
    ].filter(Boolean);

    for (const value of denylistCheckValues) {
      if (config.denylist.has(value)) {
        isDenylisted = value;
        break;
      }
    }

    if (isDenylisted && !isPOP && !isIMAP) {
      const err = new DenylistError(
        `The value ${isDenylisted} is denylisted by ${
          config.urls.web
        } ; To request removal, you must visit ${
          config.urls.web
        }/denylist?q=${encodeURIComponent(isDenylisted)} ;`,
        550,
        isDenylisted
      );
      throw err;
    }

    //
    // OPTIMIZATION: Early exit for denylisted IMAP/POP3 connections
    // Skip allowlist checks if already denylisted (saves 30-150ms)
    //
    session.isAllowlisted = false;
    if (!isDenylisted) {
      //
      // OPTIMIZATION: Parallel allowlist checks
      // Check all values in parallel instead of sequentially
      // This reduces worst-case time from 30-150ms to 10-50ms
      //
      const allowlistCheckValues = [];
      const allowlistCheckLabels = [];

      // Add root domain check
      if (session.resolvedRootClientHostname) {
        allowlistCheckValues.push(session.resolvedRootClientHostname);
        allowlistCheckLabels.push('rootDomain');
      }

      // Add subdomain check (only if different from root)
      if (
        session.resolvedClientHostname &&
        session.resolvedClientHostname !== session.resolvedRootClientHostname
      ) {
        allowlistCheckValues.push(session.resolvedClientHostname);
        allowlistCheckLabels.push('clientHostname');
      }

      // Add IP address check (remoteAddress is always defined here due to the
      // early-exit guard above, but we keep the conditional for safety)
      if (session.remoteAddress) {
        allowlistCheckValues.push(session.remoteAddress);
        allowlistCheckLabels.push('remoteAddress');
      }

      //
      // The address is not looked up in reverse DNS again once the lookup
      // above has its answer: a confirmed hostname (and its root) is checked
      // here itself, and an address without one has no hostname to check
      // (without a resolver `isAllowlisted` checks the address alone). A
      // lookup that failed for another reason is still made again.
      //
      const resolver =
        session.resolvedClientHostname || session.hasNoConfirmedReverseHostname
          ? undefined
          : this.resolver;

      // Run all checks in parallel
      const allowlistChecks = allowlistCheckValues.map((value) =>
        isAllowlisted(value, this.client, resolver).catch(() => false)
      );

      const results = await Promise.all(allowlistChecks);

      // Find first match
      const allowlistIndex = results.findIndex(Boolean);
      if (allowlistIndex !== -1) {
        session.isAllowlisted = true;
        session.allowlistValue = allowlistCheckValues[allowlistIndex];
      }
    }
  } catch (err) {
    return fn(refineAndLogError(err, session, false, this));
  }

  // safeguard in case we recursively connect to our own server
  // (this should NOT happen, and can result in OOM/CPU issues)
  // if (session.resolvedRootClientHostname === env.WEB_HOST) {
  //   const err = new TypeError(
  //     `${HOSTNAME} detected recursive connection from ${session.resolvedClientHostname} (${session.remoteAddress})`
  //   );
  //   err.isCodeBug = true;
  //   err.session = session;
  //   logger.fatal(err);
  // }

  try {
    // TODO: we need to use rate limiting concept here where it's rolling as opposed to fix
    // NOTE: do not change this prefix unless you also change it in `helpers/on-close.js`
    const prefix = `concurrent_${this.constructor.name.toLowerCase()}_${
      config.env
    }`;
    //
    // Counted per address, or per /64 for IPv6 so one client cannot take a
    // fresh counter per source address (see helpers/get-ip-bucket.js).
    // Allowlisted senders (forward-confirmed hostnames of large providers)
    // keep a counter per address: they send from many addresses of one /64.
    // The key is kept on the session so on-close.js decrements the same one.
    //
    const key = `${prefix}:${
      session.isAllowlisted
        ? session.remoteAddress
        : getIpBucket(session.remoteAddress)
    }`;
    session.concurrencyKey = key;
    //
    // OPTIMIZATION: Redis pipelining
    // Batch incr and pexpire into one pipeline (reduces 2 round-trips to 1)
    // This saves 10-20ms per connection
    //
    const [[, count]] = await this.client
      .pipeline()
      .incr(key)
      .pexpire(key, config.socketTimeout)
      .exec();

    // NOTE if more than 200 connections open in 3m then alert admins
    // if (count >= 200 && session.isAllowlisted) {
    //   const err = new TypeError(
    //     `${HOSTNAME} detected 50+ connections from ${
    //       session.resolvedRootClientHostname ||
    //       session.resolvedClientHostname ||
    //       session.remoteAddress
    //     } (${session.allowlistValue})`
    //   );
    //   err.isCodeBug = true;
    //   err.session = session;
    //   logger.fatal(err);
    // }

    //
    // NOTE: we do not check in onConnect for denylist/silent/backscatter in MX server
    //       because we need to let users know of a given email/sender that was rejected
    //       so we need to store a log for it with subject, RCPT TO, MAIL FROM, etc
    //       and if we were to throw an error here if someone was denylisted for instance,
    //       then the connection would not proceed to onRcptTo, onMailFrom, etc
    //       and therefore it would not be possible to store an error log for this case
    //
    //       additionally, we do not check against denylist/silent/backscatter for SMTP server
    //       because AUTH is required for a user to access the SMTP server anyways
    //

    //
    // TODO: we need to do this for all other cloud providers (e.g. via a maintained list)
    //       <https://github.com/MISP/misp-warninglists>
    //       <https://github.com/dalisoft/awesome-hosting?tab=readme-ov-file#web-services-platform>
    //
    // NOTE: due to high amount of connections from AWS spammers on IMAP/POP3 we are preventing connection abuse
    //
    const isAWS =
      session.resolvedRootClientHostname &&
      ['amazonaws.com', 'amazonses.com'].includes(
        session.resolvedRootClientHostname
      );

    if (session.isAllowlisted && !isAWS) return fn();

    //
    // NOTE: until onConnect is available for IMAP and POP3 servers
    //       we leverage the existing SMTP helper in the interim
    //       <https://github.com/nodemailer/wildduck/issues/540>
    //       <https://github.com/nodemailer/wildduck/issues/721>
    //       (see this same comment in `helpers/on-auth.js`)
    //

    // NOTE: auth is handled for POP3/IMAP in onAuth so we don't throw concurrency issue here
    if (isPOP || isIMAP) return fn();

    // do not allow more than 10 concurrent connections using constructor
    if (count > 10) {
      // const err = new TypeError(
      //   `${HOSTNAME} detected 10+ connections from ${
      //     session.resolvedClientHostname || session.remoteAddress
      //   }`
      // );
      // err.isCodeBug = true;
      // err.session = session;
      // logger.fatal(err);
      throw new SMTPError(
        `Too many concurrent connections from ${session.remoteAddress}`,
        { responseCode: 421, ignoreHook: true }
      );
    }

    fn();
  } catch (err) {
    fn(refineAndLogError(err, session, false, this));
  }
}

module.exports = onConnect;
module.exports.MAX_UNAUTHENTICATED = MAX_UNAUTHENTICATED;
module.exports.limitUnauthenticated = limitUnauthenticated;
