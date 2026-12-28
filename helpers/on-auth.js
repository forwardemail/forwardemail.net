/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const crypto = require('node:crypto');
const punycode = require('node:punycode');
const { setTimeout: delay } = require('node:timers/promises');

const POP3Server = require('@zone-eu/wildduck/lib/pop3/server');
const argon2 = require('@node-rs/argon2');
const isSANB = require('is-string-and-not-blank');
const ms = require('ms');
const pify = require('pify');
const safeStringify = require('fast-safe-stringify');
const { IMAPServer } = require('@zone-eu/wildduck/imap-core');

const SMTPError = require('./smtp-error');
const ServerShutdownError = require('./server-shutdown-error');
const SocketError = require('./socket-error');
const email = require('./email');
const parseRootDomain = require('./parse-root-domain');
const isRetryableError = require('./is-retryable-error');
const isTimeoutError = require('./is-timeout-error');
const refineAndLogError = require('./refine-and-log-error');
const validateAlias = require('./validate-alias');
const validateDomain = require('./validate-domain');
const getUsernameVariants = require('#helpers/get-username-variants');
const { requestDailyBackup } = require('#helpers/acquire-backup-dedup');
const _ = require('#helpers/lodash');
const isEmail = require('#helpers/is-email');

const Aliases = require('#models/aliases');
const analytics = require('#helpers/analytics');
const { recordSignIn } = require('#helpers/alias-sign-ins');
const Domains = require('#models/domains');
const config = require('#config');
const env = require('#config/env');
const getQueryResponse = require('#helpers/get-query-response');
const i18n = require('#helpers/i18n');
const isValidPassword = require('#helpers/is-valid-password');
const onConnect = require('#helpers/on-connect');
const { encrypt } = require('#helpers/encrypt-decrypt');
const {
  getRedisTime,
  getSubjects,
  isRevokedSince
} = require('#helpers/credential-revocation');
const logger = require('#helpers/logger');
const getIpBucket = require('#helpers/get-ip-bucket');
const { getRekeyLockKey } = require('#helpers/rekey-lock');
const { checkAndSendAlerts } = require('#helpers/imap/send-imap-alert');

const onConnectPromise = pify(onConnect);

//
// Alias enumeration hardening for the pre-authentication path.
//
// Before a client has proven anything, the LOGIN/AUTH response must not
// reveal whether an alias exists, is disabled, or belongs to a banned user:
// distinct messages ("Alias does not exist, go to ... and add the alias",
// "Alias is disabled", "Invalid password, ...") let an unauthenticated
// client enumerate a domain's private aliases and their state one guess at
// a time. Every such failure therefore returns the same message (which still
// points the user at "Generate Password", as the invalid password message
// always did); the specific reason is kept on the error as
// `authFailureReason` for server-side logs only.
//
// Two side channels are closed alongside the message:
//
// - Timing: when the alias does not exist (or is disabled/banned) no argon2
//   verify would otherwise run, making the failure measurably faster than a
//   wrong password. A dummy hash generated with the same argon2 parameters
//   as real alias tokens is verified instead whenever no real verification
//   ran, so every failure path costs the same.
//
// - The per-IP failed-attempt limiter: a wrong password on an existing alias
//   counts toward `config.smtpLimitAuth` while a non-existent alias did not,
//   so the eventual "exceeded the maximum number of failed authentication
//   attempts" response revealed existence. Every uniform failure now counts
//   (once per distinct password, as before).
//
const UNIFORM_AUTH_FAILURE_MESSAGE = 'Invalid username or password';

//
// The longest username that is looked up: an address is some hundred
// characters long, with what may follow a "+" in it.  The length was not
// looked at (nor is it by the check for an address below): the domain of a
// username of a megabyte, which ManageSieve reads in a line before
// authentication, was looked up in the settings and in the DNS, and written
// out in the answer, which took a second.
//
const MAX_USERNAME_LENGTH = 4096;

function getUniformAuthFailureMessage(domainName) {
  return `${UNIFORM_AUTH_FAILURE_MESSAGE}, please try again or go to ${
    config.urls.web
  }/my-account/domains/${punycode.toASCII(
    domainName
  )}/aliases and click "Generate Password"`;
}

let dummyArgon2HashPromise;
function getDummyArgon2Hash() {
  if (!dummyArgon2HashPromise)
    dummyArgon2HashPromise = argon2
      .hash(crypto.randomBytes(32).toString('hex'), config.argon2)
      .catch(() => null);
  return dummyArgon2HashPromise;
}

async function equalizeAuthFailureTiming(password) {
  const hash = await getDummyArgon2Hash();
  if (!hash || typeof password !== 'string' || password.length === 0) return;
  try {
    await argon2.verify(hash, password);
  } catch {}
}

//
// Redis-backed auth cache shared by ALL protocols and ALL processes
// (IMAP, POP3, SMTP, CalDAV, CardDAV, API, ManageSieve).
//
// The cache avoids re-running the expensive onAuth pipeline
// (DNS TXT lookup + MongoDB aggregation + argon2 password validation)
// on every request.  This is critical for CalDAV/CardDAV where HTTP
// Basic Auth sends credentials on every single request, but it also
// helps IMAP/POP3/SMTP on rapid reconnects.
//
// Redis key:  `auth_cache:<normalized_username>:<sha256_16chars>`
// Redis value: JSON-serialized user object
// TTL: 60 seconds (native Redis expiry via PX)
//
// Invalidation:
//   - TTL-based: entries expire after AUTH_CACHE_TTL (60 s)
//   - Explicit: `clearAuthCache(client, aliasId)` deletes all keys
//     matching the alias via a companion index key
//     `auth_cache_alias:<alias_id>` that stores associated cache keys
//   - Cross-process: Redis is shared, so invalidation in any process
//     (IMAP, POP3, etc.) is immediately visible to all others
//
const AUTH_CACHE_PREFIX = 'auth_cache:';
const AUTH_CACHE_ALIAS_PREFIX = 'auth_cache_alias:';
const AUTH_CACHE_TTL = ms('1m');

// How long attempts with the same login wait for the one verifying it (see
// onAuth), and how many may wait (the others are verified as usual).  The
// wait ends before the 10s WebSocket sign-in timeout, and the key outlives
// a slow verification (it is removed once verified, the TTL only matters if
// the process dies first).
const AUTH_VERIFY_TTL = ms('30s');
const AUTH_VERIFY_WAIT = ms('8s');
const AUTH_VERIFY_MAX_WAITING = 20;

// The most failed passwords remembered for a client (their digests, so that
// each one is counted once, see `uniformAuthFailure`)
const MAX_FAILED_PASSWORDS = 100;

// How a cached login was verified (`auth_via` in the cached value)
const AUTH_VIA_ALIAS_TOKEN = 'alias_token';
const AUTH_VIA_DOMAIN_TOKEN = 'domain_token';

//
// Digest of a password for Redis keys and values (the auth cache key, and
// the failed attempts already counted).  Keyed with a server secret, so the
// contents of Redis alone cannot be used to test password guesses offline.
//
function getPasswordDigest(password, length = 16) {
  return crypto
    .createHmac('sha256', env.HELPER_ENCRYPTION_KEY)
    .update(password)
    .digest('hex')
    .slice(0, length);
}

function getAuthCacheKey(username, password) {
  return `${AUTH_CACHE_PREFIX}${username
    .trim()
    .toLowerCase()}:${getPasswordDigest(password)}`;
}

//
// Clear all cached auth entries for a given alias ID.
// Called from sqlite_auth_reset handlers in IMAP/POP3.
// Because Redis is shared, this invalidates across all processes.
//
async function clearAuthCache(client, aliasId) {
  if (!client || typeof aliasId !== 'string' || !aliasId) return;
  try {
    const indexKey = `${AUTH_CACHE_ALIAS_PREFIX}${aliasId}`;
    const cachedKeys = await client.smembers(indexKey);
    await (cachedKeys.length > 0
      ? client.del([indexKey, ...cachedKeys])
      : client.del(indexKey));
  } catch (err) {
    // Cache invalidation is best-effort; TTL is the safety net
    logger.debug('clearAuthCache error', { err });
  }
}

//
// Decrement a counter without letting it go below zero or recreating it
// (without a TTL) once it has expired.
//
const ACQUIRE_INFLIGHT_SCRIPT = `
local value = redis.call('INCR', KEYS[1])
if value == 1 or redis.call('PTTL', KEYS[1]) < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return value
`;

const RELEASE_INFLIGHT_SCRIPT = `
local value = tonumber(redis.call('GET', KEYS[1]) or '0')
if value > 0 then return redis.call('DECR', KEYS[1]) end
return 0
`;

// Seconds until a limit (a key's remaining TTL in ms) is lifted, for the
// `Retry-After` of a refused HTTP sign-in
function getRetryAfter(pttl, duration) {
  return Math.ceil((pttl > 0 ? pttl : duration) / 1000);
}

//
// NOTE: this connection rate limiting is ONLY applied for IMAP
//       (see `imap-notifier.js`'s releaseConnection function)
//       (and `onClose` handler of SMTP)
//
// ensure we don't have more than 60 connections per alias
// (or per domain if we're using a catch-all)
//
// NOTE: this is only for IMAP servers
//       <https://github.com/zone-eu/wildduck/issues/629#issuecomment-1956910918>
//
// (every sign-in is counted, also one answered from the auth cache)
//
// Each connection has an entry of its own, with the time it was last active
// (a sign-in or a FETCH, see helpers/imap/on-fetch.js), and is not counted
// after `config.socketTimeout` without either: one that was never released (a
// worker was killed, or the client left during the sign-in) does not count
// for as long as others of the alias are active.
//
async function countConnection(session, { id, name, to, locale, adminExists }) {
  const key = `connections_imap_${config.env}:${id}`;
  const now = Date.now();
  const expired = now - config.socketTimeout;
  const count = await this.client.zcount(key, `(${expired}`, '+inf');
  if (!adminExists && count > 60) {
    // alert owner by email
    this.client
      .get(`concurrent_check:${id}`)
      .then(async (cache) => {
        if (cache) return;
        try {
          await this.client.set(`concurrent_check:${id}`, true, 'PX', ms('7d'));
          await email({
            template: 'alert',
            message: {
              to,
              // bcc: config.email.message.from,
              subject: i18n.translate(
                'CONCURRENCY_EXCEEDED_SUBJECT',
                locale,
                name
              )
            },
            locals: {
              message: i18n.translate(
                'CONCURRENCY_EXCEEDED_MESSAGE',
                locale,
                name
              ),
              locale
            }
          });
        } catch (err) {
          this.logger.fatal(err, { session, resolver: this.resolver });
          // backoff for 30m for the next retry
          this.client
            .set(`concurrent_check:${id}`, true, 'PX', ms('30m'))
            .then()
            .catch((err) =>
              this.logger.fatal(err, { session, resolver: this.resolver })
            );
        }
      })
      .catch((err) =>
        this.logger.fatal(err, { session, resolver: this.resolver })
      );
    throw new SMTPError('Too many concurrent connections', {
      responseCode: 421
    });
  }

  await this.client
    .pipeline()
    .zremrangebyscore(key, '-inf', expired)
    .zadd(key, now, session.id)
    .pexpire(key, config.socketTimeout)
    .exec();
}

async function onAuth(auth, session, fn) {
  this.logger.debug('AUTH', { auth, session });

  //
  // Attempts from one client (IP address, or /64 for IPv6) that are being
  // verified right now.  Failures are only counted once verified, so without
  // this bound a client could run any number of password guesses in parallel
  // (each one also an argon2 verification) past the failed-attempt limit.
  // The slot is released when onAuth answers, whatever the answer.
  //
  let inflightKey = null;
  // (the same login being verified by this attempt, see below)
  let verifyingKey = null;
  const callback = fn;
  fn = (...args) => {
    if (inflightKey) {
      const key = inflightKey;
      inflightKey = null;
      this.client
        .eval(RELEASE_INFLIGHT_SCRIPT, 1, key)
        .catch((err) => this.logger.debug(err));
    }

    // (a successful login removes it as it is cached instead)
    if (verifyingKey) {
      const key = verifyingKey;
      verifyingKey = null;
      this.client.del(key).catch((err) => this.logger.debug(err));
    }

    return callback(...args);
  };

  // TODO: credit system + domain billing rules (assigned billing manager -> person who gets credits deducted)
  // TODO: salt/hash/deprecate legacy API token + remove from API docs page
  // TODO: replace usage of config.recordPrefix with config.paidPrefix and config.freePrefix

  try {
    // Cache server type checks for performance (conditional logic simplification)
    const isIMAPServer = this.server instanceof IMAPServer;
    const isPOP3Server = this.server instanceof POP3Server;
    const isIMAPorPOP3 = isIMAPServer || isPOP3Server;
    const isCalDAV = this?.constructor?.name === 'CalDAV';
    const isCardDAV = this?.constructor?.name === 'CardDAV';
    const isAPI = this?.constructor?.name === 'API';
    const isIMAP = this?.constructor?.name === 'IMAP';
    const isPOP3 = this?.constructor?.name === 'POP3';
    const isManageSieve = this?.constructor?.name === 'ManageSieveServer';
    // the SMTP submission server (outbound mail), the only server that
    // accepts a domain-wide catch-all password (see `domain.tokens` below)
    const isSMTP = this?.constructor?.name === 'SMTP';
    // (the service a sign-in is recorded for, see helpers/alias-sign-ins.js)
    const getSignInService = () =>
      isIMAP
        ? 'imap'
        : isPOP3
        ? 'pop3'
        : isCalDAV
        ? 'caldav'
        : isCardDAV
        ? 'carddav'
        : isAPI
        ? 'api'
        : isManageSieve
        ? 'managesieve'
        : isSMTP
        ? 'smtp'
        : undefined;
    // `POST /v1/emails` also accepts one, but only to send: the login it
    // returns has no alias, so it cannot open a mailbox (see
    // `helpers/setup-auth-session.js` and `routes/api/v1/index.js`)
    const isCatchallSend = isAPI && session?.allowCatchallSend === true;
    const allowDomainToken = isSMTP || isCatchallSend;
    // (the API routes that need no IMAP storage: the outbound email ones,
    // which send and list sent mail as SMTP does, and the account ones, which
    // read and change the alias's settings) (routes match in any case)
    const isOutboundAPI =
      isAPI &&
      typeof session?.request?.path === 'string' &&
      /^\/v1\/(?:emails|account)(?:\/|$)/i.test(session.request.path);
    // (per address, or per /64 for IPv6, see helpers/get-ip-bucket.js)
    const ipBucket = getIpBucket(session.remoteAddress);
    const authLimitKey = `auth_limit_${config.env}:${ipBucket}`;
    const attemptsKey = `auth_attempts_${config.env}:${ipBucket}`;

    //
    // NOTE: until onConnect is available for IMAP and POP3 servers
    //       we leverage the existing SMTP helper in the interim
    //       <https://github.com/nodemailer/wildduck/issues/540>
    //       <https://github.com/nodemailer/wildduck/issues/721>
    //       (see this same comment in `helpers/on-connect.js`)
    //
    if (isIMAPorPOP3) await onConnectPromise.call(this, session);

    // check if server is in the process of shutting down
    if (this.isClosing) throw new ServerShutdownError();

    // NOTE: WildDuck POP3 server uses naming of `_closingTimeout` instead of `_closeTimeout`
    if (this.server._closingTimeout) throw new ServerShutdownError();

    // NOTE: WildDuck POP3 doesn't expose socket on session yet (also see similar comment in onAuth helper)
    // check if socket is still connected (only applicable for IMAP and POP3 servers)
    if (isIMAPServer) {
      const socket =
        (session.socket && session.socket._parent) || session.socket;
      if (!socket || socket?.destroyed || socket?.readyState !== 'open')
        throw new SocketError();
    }

    // NOTE: this is only required for WildDuck servers (IMAP/POP3)
    // override session.getQueryResponse (safeguard)
    if (isIMAPorPOP3) session.getQueryResponse = getQueryResponse;

    // username must be a valid email address
    if (
      typeof auth.username !== 'string' ||
      !isSANB(auth.username) ||
      auth.username.length > MAX_USERNAME_LENGTH ||
      !isEmail(auth.username.trim()) ||
      // <https://react.email/docs/integrations/nodemailer>
      auth.username === 'my_user' ||
      // <https://nodemailer.com/about/#example>
      auth.username === 'REPLACE-WITH-YOUR-ALIAS@YOURDOMAIN.COM'
    )
      throw new SMTPError(
        `Invalid username, please enter a valid email address (e.g. "alias@example.com"); use one of your domain's aliases at ${config.urls.web}/my-account/domains`,
        {
          responseCode: 535,
          ignoreHook: true
        }
      );

    let [name, domainName] = auth.username.trim().toLowerCase().split('@');

    // allow users to send/receive using "+" filter
    if (name && name.includes('+')) name = name.split('+')[0];

    //
    // the alias named exactly as given, as before, or else one named with
    // another form of the name (Unicode or punycode, composed or decomposed:
    // "fællestest" for "xn--fllestest-g3a", see #619), in that order
    //
    const usernameVariants = isSANB(name) ? getUsernameVariants(name) : [];
    const aliasNames = isSANB(name)
      ? [
          ...new Set([
            name,
            ...getUsernameVariants.getQueryNames(usernameVariants)
          ])
        ]
      : [];

    domainName = punycode.toUnicode(domainName);

    // password must be valid
    if (
      typeof auth.password !== 'string' ||
      !isSANB(auth.password) ||
      auth.password.length > 128 ||
      // <https://react.email/docs/integrations/nodemailer>
      auth.password === 'my_password' ||
      // <https://nodemailer.com/about/#example>
      auth.password === 'REPLACE-WITH-YOUR-GENERATED-PASSWORD'
    )
      throw new SMTPError(
        `Invalid password, please try again or go to ${
          config.urls.web
        }/my-account/domains/${punycode.toASCII(
          domainName
        )}/aliases and click "Generate Password"`,
        {
          responseCode: 535,
          ignoreHook: true
        }
      );

    // trim password in-memory
    auth.password = auth.password.trim();

    // The distinct wrong passwords of this username from this client. Unlike
    // the count of the client, which any successful sign-in resets, only a
    // sign-in to this alias removes them. (Counted under one form of the name,
    // as the alias is found with any of them, see `aliasNames` above.)
    const canonicalName = getUsernameVariants.toASCIIUsername(
      usernameVariants[usernameVariants.length - 1] || name
    );
    const aliasAttemptsKey = `${attemptsKey}:${getPasswordDigest(
      `${canonicalName}@${domainName}`
    )}`;

    //
    // rate limiting (checks if we have had more than X failed auth attempts in Y time period)
    // smtpLimitAuth = X (10)
    // smtpLimitAuthDuration = Y (1 day)
    //
    // NOTE: this must come BEFORE we do `isValidPassword` check otherwise brute-force attempts can occur
    //       we also put it before other CPU expensive and DB operations to prevent brute-force DDoS attacks
    //
    // NOTE: attackers could spam from shared IP address space (e.g. Gmail)
    //       and cause other Gmail users to get locked out of using the service
    //       so far nobody has complained about this, but if they do, then we will need to implement higher limits
    //       (e.g. for truth sources/ISP's or just the relevant services, e.g. Gmail)
    //
    //
    // OPTIMIZATION: Batch Redis operations to reduce round-trips
    // Fetch both authLimitKey count and previousPasswordHashes in one pipeline
    // This reduces 2 sequential Redis calls to 1, saving ~10-20ms per auth
    //
    let count = 0;
    let previousPasswordHashesRaw = null;
    let isRateLimited = false;

    if (
      // do not rate limit IP addresses corresponding to our servers
      // (basically ANYONE but our servers gets rate limited by IP)
      !session.resolvedClientHostname ||
      parseRootDomain(session.resolvedClientHostname) !== env.WEB_HOST
    ) {
      // Batch both Redis reads in one pipeline
      const results = await this.client
        .pipeline()
        // (a read: `incrby` by 0 created a key with no expiry for every
        // address that ever signed in)
        .get(authLimitKey)
        .get(attemptsKey)
        .pttl(authLimitKey)
        .scard(aliasAttemptsKey)
        .pttl(aliasAttemptsKey)
        .exec();

      // Extract results from pipeline
      // Pipeline returns [[err, result], [err, result], ...]
      count = Number(results[0][1]) || 0;
      previousPasswordHashesRaw = results[1][1];
      isRateLimited = true;

      // (keys created that way are still around: give them an expiry)
      if (results[2][1] === -1)
        this.client
          .pexpire(authLimitKey, config.smtpLimitAuthDuration)
          .catch((err) => this.logger.debug(err));

      const isAliasLimited =
        (Number(results[3][1]) || 0) >= config.smtpLimitAuth;

      if (count >= config.smtpLimitAuth || isAliasLimited) {
        const err = new SMTPError(
          `You have exceeded the maximum number of failed authentication attempts. Please try again later or contact us at ${config.supportEmail}`,
          // { ignoreHook: true },
          {
            imapResponse: 'CONTACTADMIN'
          }
        );
        // (a limit, not wrong credentials: HTTP callers answer 429)
        err.isRateLimited = true;
        err.retryAfter = getRetryAfter(
          isAliasLimited
            ? Math.max(results[2][1], results[4][1])
            : results[2][1],
          config.smtpLimitAuthDuration
        );
        throw err;
      }
    }

    //
    // `POST /v1/emails` checks every catch-all password of the domain (up to
    // 10 argon2 verifications), is not rate limited, and the limit above only
    // counts distinct passwords: the same wrong password, with any username
    // on the domain, could be sent again and again. After a few failures from
    // this address it is refused without being checked. (Keyed on the
    // password, not the username, which a catch-all login may choose freely;
    // other passwords from this address are not affected.)
    //
    const catchallRepeatKey = isCatchallSend
      ? `auth_catchall_repeat_${config.env}:${ipBucket}:${getPasswordDigest(
          auth.password
        )}`
      : null;
    if (catchallRepeatKey) {
      const [[, value], [, pttl]] = await this.client
        .pipeline()
        .get(catchallRepeatKey)
        .pttl(catchallRepeatKey)
        .exec();
      const repeats = Number(value) || 0;
      if (repeats >= config.apiCatchallAuthRepeatLimit) {
        const err = new SMTPError(
          `You have exceeded the maximum number of failed authentication attempts. Please try again later or contact us at ${config.supportEmail}`,
          { ignoreHook: true }
        );
        err.isRateLimited = true;
        err.retryAfter = getRetryAfter(
          pttl,
          config.apiCatchallAuthRepeatDuration
        );
        throw err;
      }
    }

    //
    // Auth cache: check if we have a valid cached result for this
    // username + password combination.  On hit we skip DNS, MongoDB,
    // and argon2 entirely.
    //
    const authCacheKey = getAuthCacheKey(auth.username, auth.password);
    {
      let cachedJson;
      try {
        cachedJson = await this.client.get(authCacheKey);
      } catch (err) {
        this.logger.debug('auth cache read error', { err });
      }

      //
      // Mail clients open several connections at once, and DAV and API
      // clients send their credentials with every request, so the same login
      // often arrives many times before the first one is cached.  Only one of
      // them (per client) is verified: the others wait for its result in the
      // cache instead of each taking a slot below and running argon2.  A
      // wrong password is never cached, so those then go on as usual (each
      // one checked and counted).
      //
      if (!cachedJson) {
        const digest = getPasswordDigest(
          `${auth.username.trim().toLowerCase()}\0${auth.password}`
        );
        const key = `auth_verifying_${config.env}:${ipBucket}:${digest}`;
        try {
          const acquire = () =>
            this.client.eval(ACQUIRE_INFLIGHT_SCRIPT, 1, key, AUTH_VERIFY_TTL);
          const waiting = await acquire();
          if (waiting === 1) {
            verifyingKey = key;
          } else if (waiting <= AUTH_VERIFY_MAX_WAITING) {
            const until = Date.now() + AUTH_VERIFY_WAIT;
            // (checked less often the longer it takes, as each waiting
            // attempt costs Redis calls)
            let interval = 100;
            while (!cachedJson && Date.now() < until) {
              await delay(interval);
              interval = Math.min(interval * 2, 500);
              // (the result is cached before the key is removed)
              const [[, verifying], [, cached]] = await this.client
                .pipeline()
                .exists(key)
                .get(authCacheKey)
                .exec();
              cachedJson = cached;
              if (!verifying) break;
            }

            // not verified in time (or it failed): verified here, and as the
            // only one if no other attempt took over in the meantime
            if (!cachedJson && (await acquire()) === 1) verifyingKey = key;
          }
        } catch (err) {
          this.logger.debug('auth verifying error', { err });
        }
      }

      if (cachedJson) {
        let user;
        try {
          user = JSON.parse(cachedJson);
        } catch (err) {
          this.logger.debug('auth cache parse error', { err });
        }

        let isRekeying = false;
        if (user?.alias_id) {
          try {
            // Password rotations must invalidate cache hits for every service,
            // including HTTP DAV/API processes that do not use Redis Pub/Sub.
            // So must a change made after this login was checked: a new
            // password, a disabled alias, a banned owner (the cache hit skips
            // those checks; see helpers/credential-revocation.js).
            const [rekeyLock, revoked] = await Promise.all([
              this.client.get(getRekeyLockKey(user.alias_id)),
              isRevokedSince(
                this.client,
                getSubjects({
                  aliasIds: [user.alias_id],
                  accountIds: [user.alias_user_id]
                }),
                user.auth_at
              )
            ]);
            isRekeying = Boolean(rekeyLock) || revoked;
          } catch (err) {
            // A failed cache safeguard must not grant access. Continue through
            // the normal MongoDB authorization path, which checks is_rekey.
            this.logger.debug('rekey lock cache read error', { err });
            isRekeying = true;
          }
        }

        if (
          user &&
          typeof user === 'object' &&
          user.id &&
          user.domain_id &&
          user.domain_name &&
          // IMAP/POP3 sessions require alias_id; SMTP catch-all logins
          // cache a user object without one — skip cache for those.
          (!isIMAPorPOP3 || user.alias_id) &&
          // A login that only a domain-wide catch-all password verified is
          // valid for SMTP only; every other server must check the alias
          // password itself, so it treats anything but a verified alias
          // password (including entries written without this field) as a miss.
          // A send-only login cached by `POST /v1/emails` is only for it
          // (the send checks again that the password is still valid).
          (user.catchall_send_only === true
            ? isCatchallSend
            : isSMTP ||
              (user.alias_id && user.auth_via === AUTH_VIA_ALIAS_TOKEN)) &&
          // An alias without IMAP may only send mail (SMTP).  Its SMTP login
          // is cached like any other: IMAP and POP3 sign it in to an empty
          // INBOX that is never stored (see helpers/imap/index.js), and
          // every other server treats it as a miss and refuses it below (a
          // phone that sent mail and then checked for new mail opened the
          // mailbox, and a new one after each hourly cleanup, see
          // jobs/cleanup-sqlite.js).
          // (as the API routes that need no IMAP storage do, see below)
          (isSMTP || isOutboundAPI || isIMAPorPOP3 || user.alias_has_imap) &&
          !isRekeying
        ) {
          // when the credentials were really checked (a revocation check
          // by the caller must start from there, not from this cache hit)
          const authAt = user.auth_at;
          // (which password verified it, for the sign-in history below)
          const authVia = user.auth_via;
          delete user.auth_at;
          delete user.auth_via;
          const adminExists = user.admin_exists;
          delete user.admin_exists;

          if (isIMAP && this.server)
            await countConnection.call(this, session, {
              id: user.id,
              name: user.username,
              to: user.owner_full_email,
              locale: user.locale,
              adminExists
            });

          // Re-encrypt the current request's password (same password since
          // the cache key includes the password hash) so the session has
          // the encrypted password available without storing it in Redis.
          user.password = encrypt(auth.password);

          //
          // IMAP ALERT: Send diagnostic alerts on cache hit path too.
          // Uses the cached user data to check domain/alias state.
          //
          if (isIMAPServer && auth.connection) {
            checkAndSendAlerts({
              connection: auth.connection,
              client: this.client,
              session,
              // Reconstruct minimal domain/alias objects from cached user.
              // NOTE: domain.members is not cached (too large / contains user docs),
              // so payment grace period alerts will only fire on fresh auth, not cache hit.
              domain: {
                id: user.domain_id,
                _id: user.domain_id,
                name: user.domain_name,
                has_smtp: user.domain_has_smtp
              },
              alias: user.alias_id
                ? {
                    id: user.alias_id,
                    _id: user.alias_id,
                    domain: user.domain_id,
                    has_imap: user.alias_has_imap
                  }
                : null
            }).catch((err) => this.logger.debug('IMAP ALERT error', { err }));
          }

          fn(null, { user, authAt });

          // (shown to the alias's owner, see helpers/alias-sign-ins.js, but
          // not a sign-in with a domain-wide catch-all password)
          if (user.alias_id && authVia === AUTH_VIA_ALIAS_TOKEN)
            recordSignIn(
              this.client,
              user.alias_id,
              getSignInService(),
              session.remoteAddress
            );

          //
          // Still run side effects (analytics, sync) on cache hit
          // so that deduplication and background sync continue to work.
          //
          // NOTE: we intentionally skip the email alerts (CalDAV SMTP check,
          // IMAP-not-enabled check) on cache hit because those are weekly
          // courtesy checks that already have their own Redis-based dedup.
          //

          // Track successful authentication for analytics (with deduplication)
          {
            let service = 'smtp';
            if (isIMAP) service = 'imap';
            else if (isPOP3) service = 'pop3';
            else if (isCalDAV) service = 'caldav';
            else if (isCardDAV) service = 'carddav';
            else if (isAPI) service = 'api';

            let ua = '';
            if (isIMAP && session.clientId) {
              ua = analytics.parseIMAPClientId(session.clientId);
            } else if ((isCalDAV || isCardDAV || isAPI) && session.request) {
              ua = session.request.get?.('user-agent') || '';
            } else if (session.hostNameAppearsAs) {
              ua = session.hostNameAppearsAs;
            } else if (session.clientHostname) {
              ua = session.clientHostname;
            }

            const sessionHash = analytics.generateSessionHash(
              session.remoteAddress,
              ua
            );
            const dedupKey = `analytics_auth_dedup:${sessionHash}:${service}`;

            this.client
              .get(dedupKey)
              .then(async (exists) => {
                if (!exists) {
                  await this.client.set(dedupKey, '1', 'PX', ms('1h'));
                  analytics.trackAuth({
                    service,
                    ip: session.remoteAddress,
                    ua,
                    user_id: user.id,
                    domain_id: user.domain_id,
                    success: true
                  });
                }
              })
              .catch((err) => {
                this.logger.debug('Analytics dedup check error', { err });
              });
          }

          // Sync messages if applicable (IMAP, POP3, CalDAV, API)
          // Rate-limited: only fire sync once per alias every 30 seconds.
          // With tmp delivery caching in place, 30s is sufficient to pick up
          // queued messages without flooding the sqlite server with sync calls.
          if (
            user.alias_id &&
            user.alias_has_imap &&
            (isIMAPorPOP3 || isCalDAV || isAPI) &&
            this.wsp
          ) {
            const syncKey = `sync_dedup:${user.alias_id}`;
            this.client
              .set(syncKey, '1', 'PX', ms('30s'), 'NX')
              .then((locked) => {
                if (!locked) return;
                return this.wsp
                  .request(
                    {
                      action: 'sync',
                      session: { user }
                    },
                    0
                  )
                  .then((sync) => {
                    this.logger.debug('tmp db sync complete', {
                      sync,
                      session
                    });
                  });
              })
              .catch((err) =>
                this.logger.fatal(err, { session, resolver: this.resolver })
              );

            // daily backup (run in background)
            // Rate-limited: only fire backup once per alias per day
            // (not while sqlite-worker is busy, see helpers/acquire-backup-dedup)
            requestDailyBackup(this, user, session);
          }

          return;
        }
      }
    }

    // When this login is checked (Redis time), so the cached result can be
    // refused after a later credential change (see the cache hit above).
    // Without it the result is not cached.
    let authStartedAt = null;
    try {
      authStartedAt = await getRedisTime(this.client);
    } catch (err) {
      this.logger.debug('auth time read error', { err });
    }

    //
    // Only verifications count as in progress: a cached login above answers
    // at once, so parallel clients (DAV sync, users behind one NAT) with
    // valid credentials are never limited here.
    //
    // The TTL guards against a process dying mid-attempt (its slots are never
    // released).  It is only set when the key is created: refreshing it on
    // every attempt kept a busy client's key alive forever, so slots leaked
    // by crashed workers added up until every login from it was refused.
    //
    if (isRateLimited) {
      const key = `auth_inflight_${config.env}:${ipBucket}`;
      const inflight = await this.client.eval(
        ACQUIRE_INFLIGHT_SCRIPT,
        1,
        key,
        ms('2m')
      );
      inflightKey = key;
      if (inflight > config.smtpLimitAuth) {
        const err = new SMTPError(
          `Too many authentication attempts in progress. Please try again later or contact us at ${config.supportEmail}`,
          { responseCode: 421, imapResponse: 'UNAVAILABLE' }
        );
        err.isRateLimited = true;
        // (an attempt in progress takes a second or so)
        err.retryAfter = 5;
        throw err;
      }
    }

    // Verify DNS records
    const verifications = [];
    try {
      const records = await this.resolver.resolveTxt(domainName);
      for (const record_ of records) {
        const record = record_.join('').trim(); // join chunks together
        if (record.startsWith(config.paidPrefix))
          verifications.push(record.replace(config.paidPrefix, '').trim());
      }
    } catch (err) {
      this.logger.debug(err, { session, resolver: this.resolver });
      // A lookup that got no answer (the resolver timed out or failed) says
      // nothing about the record: the client is told to try again later,
      // and not that the domain is not verified, which mail apps take for a
      // wrong password and senders for a final answer.  (Not stored: any
      // client can cause it with a domain whose DNS does not answer.)
      if (isRetryableError.isTemporaryDnsError(err)) {
        err.ignoreHook = true;
        throw err;
      }
    }

    if (verifications.length === 0)
      throw new SMTPError(
        `Domain is missing TXT verification record, go to ${
          config.urls.web
        }/my-account/domains/${punycode.toASCII(
          domainName
        )} and click "Verify"`,
        {
          responseCode: 535,
          ignoreHook: true
        }
      );

    if (verifications.length > 1)
      throw new SMTPError(
        `Domain has more than one TXT verification record, go to ${
          config.urls.web
        }/my-account/domains/${punycode.toASCII(
          domainName
        )} and click "Verify"`,
        {
          responseCode: 535,
          ignoreHook: true
        }
      );

    //
    // OPTIMIZATION: Combined domain and alias query using aggregation pipeline
    // This reduces two separate database queries into one
    //

    const results = await Domains.aggregate([
      {
        $match: {
          name: domainName,
          verification_record: verifications[0],
          plan: { $in: ['enhanced_protection', 'team'] }
        }
      },
      {
        $lookup: {
          from: 'aliases',
          localField: '_id',
          foreignField: 'domain',
          let: { domainId: '$_id' },
          pipeline: [
            {
              $match: {
                name: { $in: aliasNames },
                $expr: { $eq: ['$domain', '$$domainId'] }
              }
            },
            {
              $addFields: {
                // (as text: in an expression a name such as "$" or "$$x"
                // would be read as a field path or a variable and fail)
                _name_rank: {
                  $indexOfArray: [{ $literal: aliasNames }, '$name']
                }
              }
            },
            { $sort: { _name_rank: 1 } },
            { $limit: 1 },
            { $project: { _name_rank: 0 } },
            {
              $lookup: {
                from: 'users',
                localField: 'user',
                foreignField: '_id',
                // (not the PDF of an enterprise account, see `enterprise_agreement` in
                // the user model: it is large and never needed here)
                pipeline: [{ $project: { 'enterprise_agreement.data': 0 } }],
                as: 'user'
              }
            },
            {
              $unwind: {
                path: '$user',
                preserveNullAndEmptyArrays: true
              }
            },
            {
              $addFields: {
                user: {
                  _id: '$user._id',
                  id: '$user.id',
                  [config.userFields
                    .isBanned]: `$user.${config.userFields.isBanned}`,
                  [config.userFields
                    .smtpLimit]: `$user.${config.userFields.smtpLimit}`,
                  email: '$user.email',
                  [config.lastLocaleField]: `$user.${config.lastLocaleField}`,
                  timezone: '$user.timezone'
                }
              }
            }
          ],
          as: 'alias'
        }
      },
      //
      // Only the accounts of the admins are read below (who pays for the
      // plan, who is emailed, the time zone), so only those are looked up:
      // a team domain has up to thousands of members, and the account of
      // every one of them was loaded for each sign-in, wrong passwords
      // included.  (A member that is not an admin keeps the id of its
      // account as its `user`, as one whose account no longer exists does.)
      //
      {
        $addFields: {
          adminUserIds: {
            $map: {
              input: {
                $filter: {
                  input: '$members',
                  as: 'member',
                  cond: { $eq: ['$$member.group', 'admin'] }
                }
              },
              as: 'member',
              in: '$$member.user'
            }
          }
        }
      },
      {
        $lookup: {
          from: 'users',
          localField: 'adminUserIds',
          foreignField: '_id',
          // (not the PDF of an enterprise account, see `enterprise_agreement` in
          // the user model: it is large and never needed here)
          pipeline: [{ $project: { 'enterprise_agreement.data': 0 } }],
          as: 'memberUsers'
        }
      },
      {
        $addFields: {
          members: {
            $map: {
              input: '$members',
              as: 'member',
              in: {
                $mergeObjects: [
                  '$$member',
                  {
                    user: {
                      $arrayElemAt: [
                        {
                          $filter: {
                            input: '$memberUsers',
                            as: 'u',
                            cond: { $eq: ['$$u._id', '$$member.user'] }
                          }
                        },
                        0
                      ]
                    }
                  }
                ]
              }
            }
          }
        }
      },
      {
        $project: {
          memberUsers: 0,
          adminUserIds: 0,
          'members.user.password': 0,
          'members.user.api_token': 0,
          'members.user.api_token_hash': 0,
          'members.user.otp_token': 0,
          'members.user.otp_recovery_keys': 0,
          'members.user.otp_enabled': 0,
          'members.user.reset_token_expires_at': 0,
          'members.user.reset_token': 0
        }
      },
      {
        $addFields: {
          alias: {
            $cond: {
              if: { $gt: [{ $size: '$alias' }, 0] },
              // eslint-disable-next-line unicorn/no-thenable
              then: { $arrayElemAt: ['$alias', 0] },
              else: null
            }
          }
        }
      }
    ]);

    const result = results[0];
    if (!result) {
      throw new SMTPError(
        `Domain not found or does not have a valid plan, go to ${
          config.urls.web
        }/my-account/domains/${punycode.toASCII(
          domainName
        )} and click "Verify"`,
        {
          responseCode: 535,
          ignoreHook: true
        }
      );
    }

    const domain = result;
    let alias = name === '*' ? null : result.alias;

    //
    // Uniform pre-auth failure (see the note near the top of this file).
    // Records the attempt against the per-IP limiter (once per distinct
    // password) and, unless a real password verification already ran on
    // this path, spends the equivalent argon2 cost before responding.
    //
    const uniformAuthFailure = async (reason, verified = false) => {
      if (!verified) await equalizeAuthFailureTiming(auth.password);

      // increase failed counter by 1 iff new password was used
      const hash = getPasswordDigest(auth.password);

      // OPTIMIZATION: Use previousPasswordHashesRaw from earlier pipeline if available
      // This avoids a duplicate Redis call
      let previousPasswordHashes =
        previousPasswordHashesRaw || (await this.client.get(attemptsKey));
      if (isSANB(previousPasswordHashes)) {
        try {
          previousPasswordHashes = JSON.parse(previousPasswordHashes);
        } catch (err) {
          this.logger.fatal(err, { session, resolver: this.resolver });
        }
      }

      if (!Array.isArray(previousPasswordHashes)) previousPasswordHashes = [];

      // (only another wrong password renews it: a device that retries an old
      //  one would otherwise keep the others counted for good)
      if (await this.client.sadd(aliasAttemptsKey, hash))
        await this.client.pexpire(
          aliasAttemptsKey,
          config.smtpLimitAuthDuration
        );

      if (catchallRepeatKey)
        await this.client
          .pipeline()
          .incr(catchallRepeatKey)
          .pexpire(catchallRepeatKey, config.apiCatchallAuthRepeatDuration)
          .exec();

      if (!previousPasswordHashes.includes(hash)) {
        previousPasswordHashes.push(hash);
        await this.client
          .pipeline()
          .incrby(authLimitKey, 1)
          .pexpire(authLimitKey, config.smtpLimitAuthDuration)
          .set(
            attemptsKey,
            // (the latest ones: a successful sign-in resets the count but
            // not this list, so on an address many sign in from it grew with
            // every wrong password, and it is read on every sign-in)
            safeStringify(previousPasswordHashes.slice(-MAX_FAILED_PASSWORDS)),
            'PX',
            config.smtpLimitAuthDuration
          )
          .exec();
      }

      const isReasonError = reason instanceof Error;
      const err = new SMTPError(getUniformAuthFailureMessage(domainName), {
        responseCode: 535,
        imapResponse: 'AUTHENTICATIONFAILED',
        // keep the upstream logging behavior of the underlying reason
        ignoreHook: isReasonError ? reason.ignoreHook === true : true
      });
      // preserve the real reason for server-side logs without exposing it
      err.authFailureReason = isReasonError ? reason.message : reason;
      this.logger.debug(err.authFailureReason, {
        session,
        resolver: this.resolver
      });
      return err;
    };

    // validate domain (its messages describe domain-level state that is
    // public via DNS and guide the user, so they are intentionally distinct)
    validateDomain(domain, domainName);

    // validate alias (will throw an error if !alias)
    if (alias || isIMAPorPOP3 || isManageSieve) {
      try {
        validateAlias(alias, domain.name, name);
      } catch (err) {
        // pre-auth: do not reveal alias existence/state
        throw await uniformAuthFailure(err);
      }
    }

    //
    // validate the `auth.password` provided
    //

    // Never authenticate an alias while its SQLite password is being rekeyed.
    // This applies to SMTP too: its optional domain-wide token fallback must
    // not bypass the rekey lock and allow an inconsistent mailbox session.
    if (alias && typeof alias.is_rekey === 'boolean' && alias.is_rekey === true)
      throw new SMTPError(
        'Alias is undergoing a rekey operation, please try again once completed',
        {
          responseCode: 535,
          ignoreHook: true,
          // (temporary, not wrong credentials: clients retry instead of
          // asking for the password, and HTTP callers answer 503)
          imapResponse: 'UNAVAILABLE'
        }
      );

    // IMAP/POP3/CalDAV/CardDAV/API/ManageSieve servers can only validate against aliases
    if (
      isIMAPorPOP3 ||
      isManageSieve ||
      (alias && isCalDAV) ||
      (alias && isCardDAV) ||
      (alias && isAPI && !isCatchallSend)
    ) {
      if (
        (alias && !Array.isArray(alias.tokens)) ||
        alias?.tokens?.length === 0
      )
        // pre-auth: do not reveal that the alias exists
        // (the uniform message still points at "Generate Password")
        throw await uniformAuthFailure(
          'Alias does not have a generated password yet'
        );
    } else if (
      alias &&
      ((!Array.isArray(alias.tokens) && !Array.isArray(domain.tokens)) ||
        (alias?.tokens?.length === 0 && domain?.tokens?.length === 0))
    )
      // SMTP servers can validate against both alias and domain-wide tokens
      // pre-auth: do not reveal that the alias exists
      throw await uniformAuthFailure(
        'Alias does not have a generated password yet'
      );

    // ensure that the token is valid
    // (`verified` tracks whether a real password verification ran, so the
    //  uniform failure only spends the dummy argon2 cost when none did)
    let isValid = false;
    let verified = false;
    let authVia = null;
    // (which catch-all password matched, so a send-only API login does not
    // check every one of them again, see `helpers/get-catchall-token-user.js`)
    let domainTokenId;
    if (alias && Array.isArray(alias.tokens) && alias.tokens.length > 0) {
      verified = true;
      isValid = await isValidPassword(alias.tokens, auth.password, alias);
      if (isValid) authVia = AUTH_VIA_ALIAS_TOKEN;
    }

    //
    // NOTE: this is only applicable to SMTP servers (outbound mail)
    //       we allow users to use a generated token for the domain
    //
    //       Any other server (IMAP, POP3, ManageSieve, CalDAV, CardDAV, API)
    //       opens the alias mailbox, which a domain-wide password must never
    //       unlock, so it only accepts the alias's own password. The one
    //       exception is `POST /v1/emails`, which only sends, and whose
    //       catch-all login has no alias (see `isCatchallSendLogin` below).
    //
    if (
      allowDomainToken &&
      !isValid &&
      Array.isArray(domain.tokens) &&
      domain.tokens.length > 0
    ) {
      verified = true;
      isValid = await isValidPassword(domain.tokens, auth.password, domain, {
        onMatch(token) {
          domainTokenId = token._id;
        }
      });
      if (isValid) authVia = AUTH_VIA_DOMAIN_TOKEN;
    }

    if (!isValid) throw await uniformAuthFailure('Invalid password', verified);

    //
    // A catch-all password on the API is a send-only login: drop the alias
    // so the session has no `alias_id` and can never open its mailbox, even
    // when the username is an existing alias (it sends like an SMTP
    // catch-all login, from any address on the domain)
    //
    const isCatchallSendLogin =
      isCatchallSend && authVia === AUTH_VIA_DOMAIN_TOKEN;
    if (isCatchallSendLogin) alias = null;

    //
    // OPTIMIZATION: Parallelize independent async operations
    // Clear auth limit and get locale info can run in parallel
    //
    const [, obj] = await Promise.all([
      // Clear authentication limit for this IP address (and this alias)
      this.client.del(authLimitKey, aliasAttemptsKey),
      // this also ensures that at least one admin has a verified email address
      Domains.getToAndMajorityLocaleByDomain(domain)
    ]);

    const to = [];

    // set default locale for translation for the session
    let locale = i18n.config.defaultLocale;
    locale =
      alias && alias.user[config.lastLocaleField]
        ? alias.user[config.lastLocaleField]
        : obj.locale;

    if (alias && alias.user.email) {
      to.push(alias.user.email);
    } else {
      to.push(...obj.to);
    }

    //
    // if we're on CalDAV server then as a weekly courtesy
    // if the user does not have SMTP enabled on the domain then
    // alert them by email to inform them they need to enable SMTP
    // (otherwise calendar invites will not be sent out automatically)
    //
    if (alias && isCalDAV && !domain.has_smtp) {
      this.client
        .get(`caldav_smtp_check:${domain.id}`)
        .then(async (cache) => {
          if (cache) return;
          try {
            await this.client.set(
              `caldav_smtp_check:${domain.id}`,
              true,
              'PX',
              ms('7d')
            );
            await email({
              template: 'alert',
              message: {
                to,
                // bcc: config.email.message.from,
                subject: i18n.translate(
                  'CALDAV_SMTP_NOT_ENABLED_SUBJECT',
                  locale,
                  domain.name
                )
              },
              locals: {
                message: i18n.translate(
                  'CALDAV_SMTP_NOT_ENABLED_MESSAGE',
                  locale,
                  `${
                    config.urls.web
                  }/${locale}/my-account/domains/${punycode.toASCII(
                    domain.name
                  )}/verify-smtp`,
                  domain.name
                ),
                locale
              }
            });
          } catch (err) {
            this.logger.fatal(err, { session, resolver: this.resolver });
            // backoff for 30m for the next retry
            this.client
              .set(`caldav_smtp_check:${domain.id}`, true, 'PX', ms('30m'))
              .then()
              .catch((err) =>
                this.logger.fatal(err, { session, resolver: this.resolver })
              );
          }
        })
        .catch((err) =>
          this.logger.fatal(err, { session, resolver: this.resolver })
        );
    }

    //
    // if we're on IMAP/POP3/CalDAV/CardDAV/API server then as a weekly courtesy
    // if the user does not have IMAP storage enabled then
    // alert them by email to inform them they need to enable IMAP
    // (otherwise they're not going to have any mail received)
    //
    // (the email is sent once) (sending mail with the API, as with SMTP,
    // needs no IMAP)
    //
    // Mail apps such as Apple Mail need an incoming server to send mail, and
    // a refused login is an error on every check for new mail, so IMAP and
    // POP3 sign in to an empty INBOX that is never stored (see
    // helpers/imap/index.js); CalDAV, CardDAV and the API refuse every time.
    //
    if (
      alias &&
      !alias.has_imap &&
      !isOutboundAPI &&
      (isIMAPorPOP3 || isCalDAV || isCardDAV || isAPI || isIMAP || isPOP3)
    ) {
      if (!_.isDate(alias.imap_not_enabled_sent_at))
        this.client
          .get(`imap_check:${alias.id}`)
          .then(async (cache) => {
            try {
              // TODO: we can remove imap_check cache check in future
              //       (this is for legacy compat for those that were sent in past 7d)
              if (cache) {
                await Aliases.findByIdAndUpdate(alias._id, {
                  $set: {
                    imap_not_enabled_sent_at: new Date()
                  }
                });
                return;
              }

              await this.client.set(
                `imap_check:${alias.id}`,
                true,
                'PX',
                ms('7d')
              );

              await email({
                template: 'alert',
                message: {
                  to,
                  subject: i18n.translate(
                    'IMAP_NOT_ENABLED_SUBJECT',
                    locale,
                    `${alias.name}@${domain.name}`
                  )
                },
                locals: {
                  message: i18n.translate(
                    'IMAP_NOT_ENABLED_MESSAGE',
                    locale,
                    `${alias.name}@${domain.name}`,
                    `${config.urls.web}/${locale}/my-account/domains/${
                      domain.name
                    }/aliases?q=${encodeURIComponent(
                      `${alias.name}@${domain.name}`
                    )}`,
                    `${alias.name}@${domain.name}`
                  ),
                  locale
                }
              });

              await Aliases.findByIdAndUpdate(alias._id, {
                $set: {
                  imap_not_enabled_sent_at: new Date()
                }
              });
            } catch (err) {
              this.logger.fatal(err, { session, resolver: this.resolver });
              // backoff for 30m for the next retry
              this.client
                .set(`imap_check:${alias.id}`, true, 'PX', ms('30m'))
                .then()
                .catch((err) =>
                  this.logger.fatal(err, { session, resolver: this.resolver })
                );
            }
          })
          .catch((err) =>
            this.logger.fatal(err, { session, resolver: this.resolver })
          );

      if (!isIMAPorPOP3)
        throw new SMTPError(
          `Alias does not have IMAP enabled, go to ${
            config.urls.web
          }/my-account/domains/${punycode.toASCII(
            domain.name
          )}/aliases and click "Edit" to enable IMAP storage`,
          {
            responseCode: 535,
            ignoreHook: true,
            // (the password was right, and this will not change until IMAP
            // is enabled: a failed attempt locked out others on the same
            // address, see api-websocket-handler.js)
            isForbidden: true
          }
        );
    }

    // if any of the domain admins are admins then don't rate limit concurrent connections
    const adminExists = domain.members.some((m) => {
      return m.group === 'admin' && m?.user?.group === 'admin';
    });

    // (see `countConnection`)
    if (isIMAP && this.server)
      await countConnection.call(this, session, {
        id: alias ? alias.id : domain.id,
        name: alias ? `${alias.name}@${domain.name}` : domain.name,
        to,
        locale,
        adminExists
      });

    // prepare user object for `session.user`
    // <https://github.com/nodemailer/wildduck/issues/510>
    let timeZone = 'America/Chicago';
    if (alias?.user?.timezone) {
      timeZone = alias.user.timezone;
    } else {
      const adminMember = domain.members.find(
        (m) => m.group === 'admin' && m?.user?.timezone
      );
      if (adminMember) timeZone = adminMember.user.timezone;
    }

    const user = {
      // support domain-wide catch-all by conditionally checking `alias` below:
      id: alias ? alias.id : domain.id,
      username: alias
        ? `${alias.name}@${domain.name}`
        : auth.username.trim().toLowerCase(),
      ...(alias
        ? {
            alias_id: alias.id,
            alias_name: alias.name,
            // (an alias stored without the field has no IMAP: the
            // aggregation above applies no schema defaults)
            alias_has_imap: alias.has_imap === true,
            storage_location: alias.storage_location,
            alias_user_id: alias.user.id
          }
        : {}),
      [config.lastLocaleField]:
        alias && alias.user && alias.user[config.lastLocaleField]
          ? alias.user[config.lastLocaleField]
          : i18n.config.defaultLocale,
      domain_id: domain.id,
      domain_name: domain.name,
      // IMAP ALERT: cache domain SMTP status for alert checks on cache hit
      domain_has_smtp: Boolean(domain.has_smtp),
      // safeguard to encrypt in-memory
      password: encrypt(auth.password),
      //
      // NOTE: if `has_pgp` or `public_key` gets updated then
      //       they will be refreshed automatically via websockets
      //       (see update alias controller)
      //
      // NOTE: these fields will refresh in `refreshSession` helper
      //
      // pgp support
      ...(alias && alias.has_pgp
        ? {
            alias_has_pgp: alias.has_pgp,
            alias_public_key: alias.public_key
          }
        : {}),
      // s/mime support
      ...(alias && alias.has_smime
        ? {
            alias_has_smime: alias.has_smime,
            alias_smime_certificate: alias.smime_certificate
          }
        : {}),
      // NOTE: this field will refresh in `refreshSession` helper
      locale,
      // NOTE: this field will refresh in `refreshSession` helper
      owner_full_email: to,
      // NOTE: this gets updated every time user logs in a browser and loads a page
      timezone: timeZone,
      ...(isCatchallSendLogin
        ? {
            catchall_send_only: true,
            ...(domainTokenId
              ? { catchall_token_id: String(domainTokenId) }
              : {})
          }
        : {})
    };

    //
    // Store in Redis auth cache for subsequent requests.
    // Use a pipeline to atomically set the cache entry and update
    // the alias index (for efficient invalidation on password change).
    //
    //
    // (a send-only login from `POST /v1/emails` is cached too, but a cache
    // hit only gives it to that route again, see above)
    //
    try {
      // Strip the encrypted password before storing in Redis —
      // we re-encrypt from the request on cache hit instead.
      const { password: _pw, ...userWithoutPassword } = user;
      if (!authStartedAt) throw new Error('Authentication time missing');
      const cacheValue = safeStringify({
        ...userWithoutPassword,
        auth_at: authStartedAt,
        // which password verified this login (see the cache hit above)
        auth_via: authVia,
        // (for the connection limit, see `countConnection`)
        admin_exists: adminExists
      });
      const pipeline = this.client.pipeline();
      pipeline.set(authCacheKey, cacheValue, 'PX', AUTH_CACHE_TTL);
      // (only once it is cached, for attempts waiting on this one)
      if (verifyingKey) {
        pipeline.del(verifyingKey);
        verifyingKey = null;
      }

      if (user.alias_id) {
        const indexKey = `${AUTH_CACHE_ALIAS_PREFIX}${user.alias_id}`;
        pipeline.sadd(indexKey, authCacheKey);
        pipeline.pexpire(indexKey, AUTH_CACHE_TTL + ms('10s'));
      }

      pipeline.exec().catch((err) => {
        this.logger.debug('auth cache write error', { err });
      });
    } catch (err) {
      this.logger.debug('auth cache serialize error', { err });
    }

    // this response object sets `session.user` to have `domain` and `alias`
    // <https://github.com/nodemailer/smtp-server/blob/a570d0164e4b4ef463eeedd80cadb37d5280e9da/lib/sasl.js#L235>

    //
    // IMAP ALERT: Send diagnostic alerts to the client BEFORE the tagged OK
    // response. Per RFC 3501 Section 7.1, untagged `* OK [ALERT]` responses
    // trigger popup dialogs in clients (Thunderbird, Apple Mail, Outlook).
    // This runs asynchronously in the background so it does not block auth.
    //
    if (isIMAPServer && auth.connection) {
      checkAndSendAlerts({
        connection: auth.connection,
        client: this.client,
        session,
        domain,
        alias
      }).catch((err) => this.logger.debug('IMAP ALERT error', { err }));
    }

    fn(null, { user, authAt: authStartedAt });

    // (shown to the alias's owner, see helpers/alias-sign-ins.js, but not a
    // sign-in with a domain-wide catch-all password)
    if (user.alias_id && authVia === AUTH_VIA_ALIAS_TOKEN)
      recordSignIn(
        this.client,
        user.alias_id,
        getSignInService(),
        session.remoteAddress
      );

    // Track successful authentication for analytics (with deduplication)
    // Privacy-focused: IP used for session hash only, not stored
    // Deduplication prevents email clients that reconnect frequently from
    // flooding the analytics database (e.g., IMAP IDLE reconnects every few minutes)
    {
      let service = 'smtp';
      if (isIMAP) service = 'imap';
      else if (isPOP3) service = 'pop3';
      else if (isCalDAV) service = 'caldav';
      else if (isCardDAV) service = 'carddav';
      else if (isAPI) service = 'api';

      // Determine User-Agent based on service type:
      // - IMAP: Use session.clientId (from IMAP ID command, RFC 2971)
      // - POP3: No standard client identification (protocol limitation)
      // - CalDAV/CardDAV/API: Use HTTP User-Agent header from session.request
      // - SMTP: Use session.hostNameAppearsAs (EHLO/HELO hostname sent by client)
      let ua = '';
      if (isIMAP && session.clientId) {
        // IMAP ID command provides client identification (RFC 2971)
        ua = analytics.parseIMAPClientId(session.clientId);
      } else if ((isCalDAV || isCardDAV || isAPI) && session.request) {
        // HTTP-based protocols have User-Agent header
        ua = session.request.get?.('user-agent') || '';
      } else if (session.hostNameAppearsAs) {
        // SMTP uses EHLO/HELO hostname (what client sends, not resolved hostname)
        ua = session.hostNameAppearsAs;
      } else if (session.clientHostname) {
        // Fallback to resolved hostname if EHLO/HELO not available
        ua = session.clientHostname;
      }
      // Note: POP3 has no standard client identification mechanism

      // Generate session hash for deduplication
      const sessionHash = analytics.generateSessionHash(
        session.remoteAddress,
        ua
      );
      const dedupKey = `analytics_auth_dedup:${sessionHash}:${service}`;

      // Only track one auth event per session/service per hour
      this.client
        .get(dedupKey)
        .then(async (exists) => {
          if (!exists) {
            // Set dedup key with 1 hour TTL before tracking
            await this.client.set(dedupKey, '1', 'PX', ms('1h'));
            analytics.trackAuth({
              service,
              ip: session.remoteAddress,
              ua,
              user_id: user.id,
              domain_id: user.domain_id,
              success: true
            });
          }
        })
        .catch((err) => {
          // Don't let analytics dedup errors affect authentication
          this.logger.debug('Analytics dedup check error', { err });
        });
    }

    //
    // if we're on IMAP, POP3, CalDAV, or API server then sync messages with user
    // Rate-limited: only fire sync once per alias every 30 seconds.
    // With tmp delivery caching in place, 30s is sufficient to pick up
    // queued messages without flooding the sqlite server with sync calls.
    //
    if (
      alias &&
      alias.has_imap &&
      (isIMAPorPOP3 || isCalDAV || isAPI) &&
      this.wsp
    ) {
      const syncKey = `sync_dedup:${user.alias_id}`;
      this.client
        .set(syncKey, '1', 'PX', ms('30s'), 'NX')
        .then((locked) => {
          if (!locked) return;
          return this.wsp
            .request(
              {
                action: 'sync',
                session: { user }
              },
              0
            )
            .then((sync) => {
              this.logger.debug('tmp db sync complete', { sync, session });
            });
        })
        .catch((err) =>
          this.logger.fatal(err, { session, resolver: this.resolver })
        );

      // daily backup (run in background)
      // Rate-limited: only fire backup once per alias per day
      // (not while sqlite-worker is busy, see helpers/acquire-backup-dedup)
      requestDailyBackup(this, user, session);
    }
  } catch (err) {
    //
    // NOTE: if err.response === 'NO' then WildDuck POP3 will return error message too
    //       similarly if `error.response` is set then IMAP will return that instead of TEMPFAIL
    //
    // NOTE: we should actually share error message if it was not a code bug
    //       (otherwise it won't be intuitive to users if they're late on payment)
    //       (and we now do this via "ALERT" `imapResponse` code set in refineAndLogError
    //
    // <https://github.com/nodemailer/smtp-server/blob/a570d0164e4b4ef463eeedd80cadb37d5280e9da/lib/sasl.js#L189-L222>
    // <https://github.com/nodemailer/wildduck/issues/726>
    // (the code set here, not one refineAndLogError picks for any 5xx)
    const { imapResponse } = err;
    const error = refineAndLogError(
      err,
      session,
      this.server instanceof IMAPServer,
      this
    );

    //
    // Differentiate transient infrastructure errors (MongoDB/Redis down,
    // timeouts, server shutting down) from actual authentication failures.
    //
    // For transient errors:
    // - IMAP: respond with NO [UNAVAILABLE] (RFC 5530) so clients know
    //   this is a temporary server issue and don't prompt for password.
    // - POP3: don't set response='NO' so WildDuck calls next(err) which
    //   closes the connection cleanly; client auto-reconnects without
    //   prompting for password re-entry.
    //
    const isTransient =
      isRetryableError(err) ||
      isTimeoutError(err) ||
      err instanceof ServerShutdownError ||
      err.isCodeBug;

    if (isTransient) {
      if (this.server instanceof IMAPServer) {
        error.response = 'NO';
        error.message = '[UNAVAILABLE] ' + error.message;
      }
      // For POP3/CalDAV/API: leave error.response unset so the
      // connection closes and the client retries automatically
    } else {
      error.response = 'NO';
      // WildDuck sends the message as is (it ignores `imapResponse`), and
      // clients take a refusal without a response code for a wrong password
      // and ask for it again (RFC 5530)
      if (this.server instanceof IMAPServer && imapResponse)
        error.message = `[${imapResponse}] ${error.message}`;
    }

    fn(error);
  }
}

module.exports = onAuth;
module.exports.clearAuthCache = clearAuthCache;
module.exports.getAuthCacheKey = getAuthCacheKey;
