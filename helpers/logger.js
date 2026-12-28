/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const Axe = require('axe');
const parseErr = require('parse-err');
const safeStringify = require('fast-safe-stringify');

//
// NOTE: we can't use `rfdc` because it's really not much faster than what we're doing
//       <https://github.com/davidmarkclements/rfdc/issues/50>
//
//
// NOTE: we can't use `structuredClone` or `@ungap/structured-clone` since they throw `DataCloneError`
//

// this package is ignored in `browser` config in `package.json`
// in order to make the client-side payload less kb

// this package is ignored in `browser` config in `package.json`
// in order to make the client-side payload less kb
const mongoose = require('mongoose');

const loggerConfig = require('../config/logger');
const sanitizeLogPayload = require('./sanitize-log-payload');

const _ = require('./lodash');
const isCodeBug = require('./is-code-bug');
const isErrorConstructorName = require('./is-error-constructor-name');
const isMongoError = require('./is-mongo-error');
const isSSLErrorModule = require('./is-ssl-error');
const isSocketErrorModule = require('./is-socket-error');
const isTLSErrorModule = require('./is-tls-error');

// These three are stubbed out of the browser bundle (package.json "browser"
// field maps them to false, so require() returns an empty object there), and
// this logger is bundled into client JS via assets/js/logger.js. Calling them
// unguarded threw "isSocketError is not a function" from the logger itself
// whenever a client-side error was logged, masking the original error.
const orFalse = (fn) => (typeof fn === 'function' ? fn : () => false);
const isSSLError = orFalse(isSSLErrorModule);
const isSocketError = orFalse(isSocketErrorModule);
const isTLSError = orFalse(isTLSErrorModule);

const silentSymbol = Symbol.for('axe.silent');
const connectionNameSymbol = Symbol.for('connection.name');

// wrapper for browser condition
const hasMixin = mongoose && _ && _.mixin;

if (hasMixin) {
  // <https://stackoverflow.com/a/41978063>
  _.mixin(_, {
    deeply(map) {
      // <https://stackoverflow.com/a/48032359>
      const deeplyArray = function (obj, fn) {
        return obj.map(function (x) {
          return _.isPlainObject(x) ? _.deeply(map)(x, fn) : x;
        });
      };

      return function (obj, fn) {
        if (_.isArray(obj)) return deeplyArray(obj, fn);

        return map(
          _.mapValues(obj, function (v) {
            return _.isPlainObject(v)
              ? _.deeply(map)(v, fn)
              : _.isArray(v)
              ? deeplyArray(v, fn)
              : v;
          }),
          fn
        );
      };
    }
  });
}

const logger = new Axe(loggerConfig);

//
// Axe takes a message with a format specifier (`%s`, `%d`, `%i`, `%f`, `%j`,
// `%o`, `%O` or `%%`) and an object as a format string and its argument: the
// object is written into the message and is no longer the metadata.  A message
// with text from outside in it (e.g. a request URL such as `/no/%o`, or a
// lowercase percent-encoded path such as `/ru/%d0%bf`) lost its metadata
// (request, user, domains) that way, so such a call is passed in the Bunyan
// order (meta, message), in which Axe keeps the message as it is.  A format
// string with a number or a string (e.g. `logger.info('%d sent', count)`) is
// formatted as before.
//
const FORMAT_SPECIFIER = /%[%Odfijos]/;
const LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);
function isMessageAndMeta(message, meta) {
  return (
    typeof message === 'string' &&
    FORMAT_SPECIFIER.test(message) &&
    typeof meta === 'object' &&
    meta !== null &&
    !Array.isArray(meta) &&
    !(meta instanceof Error)
  );
}

const { log } = logger;
logger.log = function (...args) {
  // `logger.info(message, meta)` calls `log('info', message, meta)`
  if (
    args.length === 3 &&
    LEVELS.has(args[0]) &&
    isMessageAndMeta(args[1], args[2])
  )
    return log(args[0], args[2], args[1]);
  // `logger.log(message, meta)`
  if (args.length === 2 && isMessageAndMeta(args[0], args[1]))
    return log(args[1], args[0]);
  return log(...args);
};

const REDACTED_FIELDS = new Set([
  'body',
  'data',
  'password',
  'new_password',
  'pass',
  'passkeys',
  'token',
  'tokens',
  'hash',
  'hashes',
  'salt',
  'tls',
  'ssl',
  'key',
  'cert',
  'ca',
  'dhparam',
  'private_key',
  'dkim_private_key',
  'raw',

  // IMAP/POP3 specific
  'socket',
  'writeStream',
  'formatResponse',
  'getQueryResponse',
  'matchSearchQuery',
  'isUTF8Enabled',
  'db',
  'stream',

  // application specific
  'otp_recovery_keys',
  'api_token',
  'otp_token',
  'verification_pin',
  'reset_token',
  'change_email_token',

  // redis object specific
  'auth',

  // http specific
  //
  // NOTE: request logging only masks the `authorization` header, but the
  //       `cookie` header (and the `cookies` object parsed from it) carry the
  //       session cookie and its signature, which would otherwise be stored
  //       in plain text with every error/fatal log of a signed-in request
  //
  // NOTE: a logged API session also carries the Koa request, whose
  //       `authorization` header holds the alias password (Basic auth)
  'authorization',
  'proxy-authorization',
  'cookie',
  'cookies',
  'set-cookie',

  // oauth specific
  'google_access_token',
  'google_refresh_token',
  'github_access_token'
]);

//
// A Buffer in the error or meta (e.g. the raw message on a payload) is walked
// one key per byte by `safeStringify` and cloned as an array of numbers, and a
// socket or database handle (e.g. on an IMAP session) is walked with all that
// it points to: a 10 MB message blocked the event loop for six seconds.  The
// redaction in the hook below replaces these once cloned, so they are left
// out of the clone instead (the plain objects and arrays on the way to them
// are copied, so that what the caller passed is not mutated).
//
function omitHeavy(obj, ancestors = []) {
  if (!hasMixin || !(Array.isArray(obj) || _.isPlainObject(obj))) return obj;
  let copy;
  ancestors.push(obj);
  for (const key of Array.isArray(obj) ? obj.keys() : Object.keys(obj)) {
    const val = obj[key];
    if (typeof val !== 'object' || val === null) continue;
    let light;
    // (as `safeStringify` writes it, since the copy would not be the ancestor)
    if (ancestors.includes(val)) light = '[Circular]';
    else if (REDACTED_FIELDS.has(key)) light = 'REDACTED';
    else if (ArrayBuffer.isView(val))
      light = { type: 'Buffer', data: 'REDACTED' };
    // (what `safeStringify` writes for it, without walking all that it
    //  points to first, e.g. the app and config of a Koa request on a
    //  CalDAV, CardDAV or API session)
    else if (typeof val.toJSON === 'function')
      light = omitHeavy(val.toJSON(key), ancestors);
    else light = omitHeavy(val, ancestors);
    if (light === val) continue;
    if (!copy) copy = _.clone(obj);
    copy[key] = light;
  }

  ancestors.pop();
  return copy || obj;
}

//
// NOTE: if you update the two constants below,
//       then also update `app/models/log.js` similar usage
//
const IGNORED_CONTENT_TYPES = [
  'application/javascript; charset=utf-8',
  'application/manifest+json',
  'font',
  'image',
  'text/css'
];
// const NODEMAILER_LOGGER_COMPONENTS = new Set([
//   'smtp-transport',
//   'sendmail',
//   'OAuth2',
//   'smtp-connection',
//   'stream-transport',
//   'json-transport',
//   'mail',
//   'ses-transport',
//   'smtp-pool'
// ]);

// <https://github.com/cabinjs/axe/#send-logs-to-http-endpoint>
//
// Throttle log saves to prevent MongoDB connection pool exhaustion.
// Under DDoS/spam conditions, hundreds of errors per second trigger
// log.save() which runs parseLog() pre-save hook that does
// Domains.findOne() on MONGO_URI - this exhausts the connection pool
// and causes the SMTP queue to freeze.
//
const LOG_HOOK_MAX_CONCURRENT = 10; // max concurrent log saves
const LOG_HOOK_MAX_PENDING = 50; // max queued log saves before dropping
let logHookActive = 0;
// (saves waiting for one of the `LOG_HOOK_MAX_CONCURRENT`, oldest first)
const logHookQueue = [];

// (a save, or an analytics event's, ended: the next waiting starts)
function releaseLogSave() {
  logHookActive--;
  const next = logHookQueue.shift();
  if (next) runLogSave(next);
}

// (start a save now, or once one of those running ends; false: dropped)
function runLogSave(save) {
  if (logHookActive >= LOG_HOOK_MAX_CONCURRENT) {
    if (logHookQueue.length >= LOG_HOOK_MAX_PENDING) return false;
    logHookQueue.push(save);
    return true;
  }

  logHookActive++;
  Promise.resolve()
    .then(save)
    .catch(() => {})
    .finally(releaseLogSave);
  return true;
}

//
// The hashes of logs this process stored (or is storing), see
// `getQueryHash` in `app/models/logs.js`: a log with one of them is a
// duplicate, dropped at once without a lookup (e.g. a client that sends the
// same refused message again and again).  Most name their hour, so the
// oldest are let go first.
//
// (no numeric separator: see the log hook below)
const LOG_HASHES_MAX = 10 * 1000;
const logHashes = new Set();

function isStoredHash(hash) {
  if (logHashes.has(hash)) return true;
  logHashes.add(hash);
  if (logHashes.size > LOG_HASHES_MAX)
    logHashes.delete(logHashes.values().next().value);
  return false;
}

async function hook(err, message, meta) {
  //
  // if it was not `error` or `fatal` then we must have the symbol set
  // in order for this log to get saved and stored
  //
  if (
    meta.level !== 'error' &&
    meta.level !== 'fatal' &&
    typeof meta.ignore_hook !== 'boolean'
  )
    return;

  // silent messages should be ignored from sending upstream
  if (meta[silentSymbol]) return;

  //
  // return early if we wish to ignore this
  // (this prevents recursion; see end of this fn)
  //
  if (meta.ignore_hook === true || (err && err.ignoreHook === true)) return;

  // return early on WS unknown error
  if (
    err &&
    ((err._message &&
      err._message.startsWith('WebSocket closed with reason: undefined')) ||
      (err.message &&
        err.message.startsWith('WebSocket closed with reason: undefined')))
  )
    // 1000 + 1006
    return;

  //
  // if it was a duplicate error then ignore it
  //
  if (err && err.is_duplicate_log) return;

  // write ECONNRESET
  // read ECONNRESET
  if (err && err.message === 'write ECONNRESET') return;
  if (err && err.message === 'read ECONNRESET') return;

  // EPIPE
  if (err && err.message === 'write EPIPE') return;

  // read/write ETIMEDOUT
  if (err && err.message === 'read ETIMEDOUT') return;
  if (err && err.message === 'write ETIMEDOUT') return;

  // Premature close (client disconnected mid-stream)
  if (err && err.message === 'Premature close') return;

  // unique hash (already exists)
  //
  // NOTE: `err` may be undefined here (e.g. a plain `logger.error(message)`
  // or an HTTP/analytics-level log with no error object). Every other check
  // in this hook is null-safe via `err && ...`; this line was missing that
  // guard, so a logless error would throw a TypeError INSIDE the hook and
  // abort it before the log was ever persisted — silently dropping the log
  // from Admin > Logs. Guard `err` the same way the surrounding checks do.
  if (err && err.message === 'Hash is not unique.') return;

  // Suppress transient socket/network errors unconditionally
  // (even when MongoDB is unavailable and the mongoose block below is skipped)
  if (err && isSocketError(err)) return;

  // wrapper for non-browser condition
  if (mongoose && hasMixin) {
    // if it was SSL/TLS/socket error then ignore it
    if (isTLSError(err) || isSSLError(err) || isSocketError(err)) return;

    try {
      const conn = mongoose.connections.find(
        (conn) => conn[connectionNameSymbol] === 'LOGS_URI'
      );
      if (!conn) throw new Error('Mongoose connection does not exist');
      if (!conn.models || !conn.models.Logs || !conn.models.Logs.create)
        throw new Error('Mongoose logs model not yet initialized');

      //
      // if there is a `meta.resolver` property
      // (which is a shared tangerine resolver instance)
      // then leverage that as the `resolver` property and delete it from `meta`
      //
      let resolver;
      if (
        meta.resolver &&
        meta.resolver.constructor &&
        meta.resolver.constructor.name === 'Tangerine'
      ) {
        resolver = meta.resolver;
        delete meta.resolver;
      }

      // Check if this is an analytics event
      if (message === 'analytics:event' && meta.analytics) {
        //
        // Analytics events are written on every API request, so they share
        // the log save throttle (without the pending allowance, so error logs
        // keep priority) and are dropped while the logs database is not
        // connected. Otherwise a slow or unreachable logs database queues
        // one write per request until the process runs out of memory.
        //
        if (
          !conn.models.AnalyticsEvents ||
          conn.readyState !== mongoose.ConnectionStates.connected ||
          logHookActive >= LOG_HOOK_MAX_CONCURRENT
        )
          return;

        logHookActive++;
        return conn.models.AnalyticsEvents.create(meta.analytics)
          .then()
          .catch((analyticsErr) => {
            // Don't let analytics errors affect the main application
            console.error('Analytics save error:', analyticsErr.message);
          })
          .finally(releaseLogSave);
      }

      //
      // Sanitize the payload before constructing the Logs document
      // to prevent oversized documents from reaching BSON serialization.
      //
      const sanitized = sanitizeLogPayload({ err, message, meta });
      err = sanitized.err;
      message = sanitized.message;
      meta = sanitized.meta;

      const log = new conn.models.Logs({ err, message, meta });
      if (resolver) log.resolver = resolver;

      if (typeof log.meta === 'object') {
        // user
        if (
          typeof log.meta.user === 'object' &&
          typeof log.meta.user.id === 'string' &&
          mongoose.isObjectIdOrHexString(log.meta.user.id)
        )
          log.user = new mongoose.Types.ObjectId(log.meta.user.id);
        else if (
          typeof log.meta.user === 'object' &&
          mongoose.isObjectIdOrHexString(log.meta.user)
        )
          log.user = log.meta.user;

        // domains
        if (Array.isArray(log.meta.domains)) {
          const domains = [];
          for (const d of log.meta.domains) {
            if (typeof d === 'object' && mongoose.isObjectIdOrHexString(d))
              domains.push(d);
          }

          if (domains.length > 0) log.domains = domains;
        }

        // email
        if (
          typeof log.meta.email === 'object' &&
          typeof log.meta.email.id === 'string' &&
          mongoose.isObjectIdOrHexString(log.meta.email.id)
        )
          log.email = new mongoose.Types.ObjectId(log.meta.email.id);
        else if (
          typeof log.meta.email === 'object' &&
          mongoose.isObjectIdOrHexString(log.meta.email)
        )
          log.email = log.meta.email;
      }

      //
      // NOTE: if we get a cyclic dependency error here
      //       it means that whatever object we're storing here
      //       has a cyclic dependency inside of it, which
      //       typically only happens on `log.err` e.g. `log.err.bounces`
      //       therefore we use this as a way to convert to [Circular] if needed
      //
      // this should never happen but it's a conditional safeguard
      if (_.isError(log.err)) log.err = JSON.parse(safeStringify(log.err));

      //
      // Its hash, as the model would make it: one this process stored is a
      // duplicate, and dropped here before any work (one it cannot hash,
      // e.g. an ignored HTTP response, the model would refuse too)
      //
      // (not one unique by itself, `ignore_hook: false`, which never repeats)
      //
      // (no optional chaining or catch binding: this file is also bundled
      //  for the browser, whose bundler parses ES2017 only)
      //
      let hash;
      if (!log.meta || log.meta.ignore_hook !== false) {
        hash = _.attempt(() => conn.models.Logs.getQueryHash(log));
        if (_.isError(hash)) return;
        if (isStoredHash(hash)) return;
        log.hash = hash;
      }

      //
      // Throttle: at most `LOG_HOOK_MAX_CONCURRENT` saves at once, and
      // `LOG_HOOK_MAX_PENDING` waiting, to prevent MongoDB connection pool
      // exhaustion during error storms; past that a log is dropped
      //
      const queued = runLogSave(() =>
        log
          .save() // log.save() ensures pre-validate and pre-save hooks fire
          .then()
          .catch((saveErr) => {
            // (stored by none: a log with its hash may be stored again; not
            //  one stored already, or refused for what it is, which a log
            //  with its hash would be too, e.g. a refusal to domains none of
            //  which is ours)
            if (
              hash &&
              !saveErr.is_duplicate_log &&
              !saveErr.is_denylist_without_domains &&
              saveErr.code !== 11000 &&
              saveErr.message !== 'Hash is not unique.'
            )
              logHashes.delete(hash);
            //
            // Recovery: if the save fails with a BSON overflow or RangeError,
            // retry with a minimal sanitized log so we don't lose visibility
            // and the buggy bson@4.7.2 validateOffset crash never bubbles up.
            //
            const isBsonOverflow =
              (saveErr.name === 'RangeError' &&
                saveErr.code === 'ERR_OUT_OF_RANGE') ||
              saveErr.codeName === 'BSONObjectTooLarge' ||
              (saveErr.message &&
                saveErr.message.includes('BSONObjectTooLarge')) ||
              (saveErr.message &&
                saveErr.message.includes('object size') &&
                saveErr.message.includes('bytes'));

            if (isBsonOverflow) {
              // Retry with a minimal log document
              const minimalLog = new conn.models.Logs({
                err: {
                  message:
                    err && err.message
                      ? String(err.message).slice(0, 1000)
                      : 'Unknown error',
                  name: err && err.name ? String(err.name) : 'Error',
                  code: err && err.code,
                  responseCode: err && err.responseCode,
                  _bson_overflow_recovery: true
                },
                message:
                  typeof message === 'string' ? message.slice(0, 500) : message,
                meta: {
                  level: meta && meta.level,
                  app:
                    meta && meta.app
                      ? { hostname: meta.app.hostname, name: meta.app.name }
                      : undefined,
                  _sanitized: true,
                  _original_save_error: saveErr.message
                }
              });
              if (resolver) minimalLog.resolver = resolver;
              return minimalLog
                .save()
                .then()
                .catch((retryErr) => {
                  console.error(
                    'BSON overflow recovery also failed:',
                    retryErr
                  );
                });
            }

            // return early if it was a duplicate log being created
            if (saveErr.is_duplicate_log) return;
            //
            // when tests close the connection closes so logs don't write
            //
            if (
              // eslint-disable-next-line n/prefer-global/process
              process.env.NODE_ENV === 'test' &&
              (isErrorConstructorName(saveErr, 'MongoNotConnectedError') ||
                isErrorConstructorName(saveErr, 'MongooseError') ||
                (isErrorConstructorName(saveErr, 'ValidationError') &&
                  isMongoError(saveErr)))
            ) {
              return;
            }

            // unique hash (already exists)
            if (
              saveErr.code === 11000 ||
              saveErr.message === 'Hash is not unique.'
            )
              return;
            // duplicate denylist log
            if (saveErr.is_denylist_without_domains) return;
            //
            // NOTE: this allows us to log mongodb timeout issues (e.g. due to slow queries)
            //
            // we should try to create and log the error that occurred
            // but we should indicate that we should ignore the next log hook
            console.error(saveErr);
            if (meta.ignore_next_hook)
              logger.error(saveErr, { ignore_hook: true });
            else logger.error(saveErr, { ignore_next_hook: true });
          })
      );
      // (dropped: a log with its hash may be stored later)
      if (!queued && hash) logHashes.delete(hash);
    } catch (err) {
      logger.error(err, { ignore_hook: true });
    }
  }
}

//
// set the silent symbol in axe to true for successful asset responses
//
for (const level of logger.config.levels) {
  logger.pre(level, function (err, message, meta) {
    //
    // NOTE: we delete `err.response` from object since PayPal adds it
    // (otherwise we get a cyclic dependency BSONError error)
    //
    // node_modules/.pnpm/paypal-rest-sdk@1.8.1/node_modules/paypal-rest-sdk/lib/client.js
    // 122-                    name: 'Invalid JSON Response Received, JSON Parse Error.'
    // 123-                };
    // 124:                err.response = response;
    // 125-                err.httpStatusCode = res.statusCode;
    // 126-                response = null;
    // --
    // 131-                // response contains the full json description of the error
    // 132-                // that PayPal returns and information link
    // 133:                err.response = response;
    // 134-                if (process.env.PAYPAL_DEBUG) {
    // 135-                    err.response_stringified = JSON.stringify(response);
    //
    if (err && err.httpStatusCode) delete err.response;

    // clone the data so that we don't mutate it
    if (typeof isCodeBug === 'function' && typeof err === 'object') {
      //
      // A request to a server that could not be reached is a "TypeError:
      // fetch failed", with the reason as its cause: not a bug of ours that
      // admins are to be alerted to (unless it was marked as one,
      // or what we asked for was invalid)
      //
      const isUnreachable =
        err &&
        err.message === 'fetch failed' &&
        err.isCodeBug !== true &&
        !/INVALID|NOT_SUPPORTED|MISMATCH/.test(err.cause && err.cause.code) &&
        // (required here, as it needs the config, which needs the logger)
        require('./is-retryable-error')(err);
      err = JSON.parse(safeStringify(omitHeavy(parseErr(err))));
      if (isUnreachable) err.isCodeBug = false;
      // add `isCodeBug` parsing here to `err` (safeguard)
      err.isCodeBug = isCodeBug(err);
    }

    //
    // NOTE: we can't use `superjson` because they don't export CJS right now
    //       <https://github.com/blitz-js/superjson/issues/268#issuecomment-1863659516>
    //
    // clone the data so that we don't mutate it
    if (typeof message === 'object')
      message = JSON.parse(safeStringify(message));

    //
    // clone the data so that we don't mutate it
    //
    // NOTE: we preserve `resolver` on the meta object
    //
    if (typeof meta === 'object') {
      let resolver;
      if (
        meta.resolver &&
        meta.resolver.constructor &&
        meta.resolver.constructor.name === 'Tangerine'
      )
        resolver = meta.resolver;

      meta = JSON.parse(safeStringify(omitHeavy(meta)));
      if (resolver) meta.resolver = resolver;
    }

    //
    // TODO: merge this into axe
    //
    // safeguard to redact sensitive fields
    //
    // wrapper for browser condition
    if (mongoose && hasMixin) {
      err = _.deeply(_.mapValues)(err, function (val, key) {
        if (REDACTED_FIELDS.has(key)) {
          return 'REDACTED';
        }

        return val;
      });
    }

    const hash = meta && meta.app && meta.app.hash;
    // wrapper for browser condition
    if (mongoose && hasMixin) {
      meta = _.deeply(_.mapValues)(meta, function (val, key) {
        if (REDACTED_FIELDS.has(key)) {
          return 'REDACTED';
        }

        return val;
      });
    }

    if (hash) meta.app.hash = hash;

    if (
      (meta && meta.tnx) ||
      (typeof message === 'string' && message.includes(" tnx: '")) ||
      (meta && meta.ignore_hook === true) ||
      (err && err.is_duplicate_log === true) ||
      (err && err.ignoreHook === true)
    )
      meta[silentSymbol] = true;

    if (
      meta.is_http &&
      meta.response &&
      meta.response.status_code &&
      // ignore common assets for successful requests
      // (we want to see in the console the ones that errored, e.g. 5xx)
      meta.response.status_code < 400 &&
      // ignore common assets that were not modified (cached)
      (meta.response.status_code === 304 ||
        // ignore common assets like images and fonts
        (meta.response.headers &&
          meta.response.headers['content-type'] &&
          IGNORED_CONTENT_TYPES.some((c) =>
            meta.response.headers['content-type'].startsWith(c)
          )) ||
        // ignore JavaScript and CSS source map files
        (meta.request &&
          meta.request.url &&
          meta.response.headers &&
          meta.response.headers['content-type'] &&
          meta.response.headers['content-type'].startsWith(
            'application/json'
          ) &&
          (meta.request.url.endsWith('.css.map') ||
            meta.request.url.endsWith('.js.map'))))
    )
      meta[silentSymbol] = true;
    //
    // TODO: we want to ignore nodemailer transport shared logger
    // note that this list of constants was found from using ripgrep
    // (e.g. we ran `rg "component" node_modules/nodemailer` to get the list)
    // <https://github.com/nodemailer/nodemailer/issues/1489>
    //
    // if (
    //   isSANB(meta.component) &&
    //   NODEMAILER_LOGGER_COMPONENTS.has(meta.component)
    // )
    //   meta[silentSymbol] = true;

    return [err, message, meta];
  });

  logger.post(level, hook);
}

logger.post('info', function (err, message, meta) {
  if (
    meta &&
    meta.is_http &&
    meta.response &&
    meta.response.duration &&
    meta.request &&
    meta.request.url &&
    meta.response.duration >= 10000 &&
    meta.request.method
  ) {
    const err = new TypeError(
      `${meta.request.method} ${meta.request.url} took longer than 10s`
    );
    // NOTE: do not set isCodeBug=true here as slow requests are transient
    //       under load and should not trigger alert emails
    err.isCodeBug = false;
    err.meta = meta;
    logger.error(err);
  }
});

module.exports = logger;
