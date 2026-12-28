/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const process = require('node:process');
const fs = require('node:fs');
const os = require('node:os');
const punycode = require('node:punycode');
const { Buffer } = require('node:buffer');
const { isIP } = require('node:net');
const { pipeline } = require('node:stream');
const { randomUUID } = require('node:crypto');

const { boolean } = require('boolean');
const { Headers, Splitter, Joiner } = require('mailsplit');

const MimeNode = require('nodemailer/lib/mime-node');
const bytes = require('@forwardemail/bytes');
const dayjs = require('dayjs-with-plugins');
const getStream = require('get-stream');
const intoStream = require('into-stream');
const ip = require('ip');
const isFQDN = require('is-fqdn');
const isSANB = require('is-string-and-not-blank');
const mongoose = require('mongoose');
const ms = require('ms');
// const pEvent = require('p-event');
const pMap = require('p-map');
const parseErr = require('parse-err');
const pify = require('pify');
const revHash = require('rev-hash');
const safeStringify = require('fast-safe-stringify');
const { Iconv } = require('iconv');
const Boom = require('@hapi/boom');
const { simpleParser } = require('mailparser');
const { readKey } = require('openpgp');
const addressParser = require('nodemailer/lib/addressparser');
const _ = require('#helpers/lodash');
const isEmail = require('#helpers/is-email');

const Aliases = require('#models/aliases');
const Domains = require('#models/domains');
const Mailboxes = require('#models/mailboxes');
const { Emails, SieveScripts } = require('#models');
const SMTPError = require('#helpers/smtp-error');
const TemporaryMessages = require('#models/temporary-messages');
const config = require('#config');
const checkDiskSpace = require('#helpers/check-disk-space');
const deriveLabelsFromFlags = require('#helpers/derive-labels-from-flags');
const email = require('#helpers/email');
const encryptMessage = require('#helpers/encrypt-message');
const encryptMessageSMIME = require('#helpers/encrypt-message-smime');
const env = require('#config/env');
const { getPrimaryApiSecret } = require('#helpers/api-secrets');
const closeDatabase = require('#helpers/close-database');
const getDatabase = require('#helpers/get-database');
const resetMailbox = require('#helpers/reset-mailbox');
const { assertRekeyDiskSpace } = require('#helpers/rekey-disk-space');
const getCloneQuota = require('#helpers/get-clone-quota');
const getFingerprint = require('#helpers/get-fingerprint');
const getHeaders = require('#helpers/get-headers');
const getPathToDatabase = require('#helpers/get-path-to-database');
const getTemporaryDatabase = require('#helpers/get-temporary-database');
const i18n = require('#helpers/i18n');
const isAllowlisted = require('#helpers/is-allowlisted');
const createSession = require('#helpers/create-session');
const isCodeBug = require('#helpers/is-code-bug');
const isForwardConfirmedRdns = require('#helpers/is-forward-confirmed-rdns');
const isRetryableError = require('#helpers/is-retryable-error');
const logger = require('#helpers/logger');
const reserveAutoReply = require('#helpers/reserve-auto-reply');

const { isAddressedTo, reserveAutoReplyFor } = reserveAutoReply;
const parseRootDomain = require('#helpers/parse-root-domain');
const recursivelyParse = require('#helpers/recursively-parse');
const stmtTimers = require('#helpers/stmt-timers');
const sendApn = require('#helpers/send-apn');
const sendNotification = require('#helpers/send-notification');
const ServerShutdownError = require('#helpers/server-shutdown-error');
const syncTemporaryMailbox = require('#helpers/sync-temporary-mailbox');
const updateStorageUsed = require('#helpers/update-storage-used');
const { encoder, decoder } = require('#helpers/encoder-decoder');
const { enqueueCloneJob } = require('#helpers/clone-queue');
const { encrypt } = require('#helpers/encrypt-decrypt');
const { finalizeRekey } = require('#helpers/rekey-recovery');
const { getRekeyLockKey, releaseRekeyLock } = require('#helpers/rekey-lock');
const { createSieveIntegration, parseMimeEntity } = require('#helpers/sieve');
const { checkAndProcessImipMessage } = require('#helpers/process-imip-reply');

const onAppend = require('#helpers/imap/on-append');
const onCopy = require('#helpers/imap/on-copy');
const onCreate = require('#helpers/imap/on-create');
const onDelete = require('#helpers/imap/on-delete');
const onExpunge = require('#helpers/imap/on-expunge');
const onFetch = require('#helpers/imap/on-fetch');
const onGetQuotaRoot = require('#helpers/imap/on-get-quota-root');
const onGetQuota = require('#helpers/imap/on-get-quota');
const onList = require('#helpers/imap/on-list');
const onLsub = require('#helpers/imap/on-lsub');
const onMove = require('#helpers/imap/on-move');
const onOpen = require('#helpers/imap/on-open');
const onRename = require('#helpers/imap/on-rename');
const onSearch = require('#helpers/imap/on-search');
const onStatus = require('#helpers/imap/on-status');
const onStore = require('#helpers/imap/on-store');
const onSubscribe = require('#helpers/imap/on-subscribe');
const onUnsubscribe = require('#helpers/imap/on-unsubscribe');

const onAppendPromise = pify(onAppend, { multiArgs: true });
const onCopyPromise = pify(onCopy, { multiArgs: true });
const onCreatePromise = pify(onCreate, { multiArgs: true });
const onDeletePromise = pify(onDelete, { multiArgs: true });
const onExpungePromise = pify(onExpunge, { multiArgs: true });
const onFetchPromise = pify(onFetch, { multiArgs: true });
const onGetQuotaRootPromise = pify(onGetQuotaRoot, { multiArgs: true });
const onGetQuotaPromise = pify(onGetQuota, { multiArgs: true });
const onListPromise = pify(onList, { multiArgs: true });
const onLsubPromise = pify(onLsub, { multiArgs: true });
const onMovePromise = pify(onMove, { multiArgs: true });
const onOpenPromise = pify(onOpen);
const onRenamePromise = pify(onRename, { multiArgs: true });
const onSearchPromise = pify(onSearch, { multiArgs: true });
const onStatusPromise = pify(onStatus, { multiArgs: true });
const onStorePromise = pify(onStore, { multiArgs: true });
const onSubscribePromise = pify(onSubscribe, { multiArgs: true });
const onUnsubscribePromise = pify(onUnsubscribe, { multiArgs: true });

// Concurrency for tmp action balances throughput vs event loop pressure.
// Most per-alias work is I/O-bound (Redis, MongoDB, SQLite fsync), but
// SQLCipher key derivation is CPU-bound (~100-200ms per open). Capping at 4
// keeps the pipeline saturated without starving IMAP handlers of CPU time.
const concurrency = Math.min(4, os.cpus().length);

// In-memory cache for checkDiskSpace results (keyed by storage_location).
// Avoids repeated statvfs syscalls when processing 50-100 aliases that
// share the same storage volume. TTL = 10 seconds.
const DISK_SPACE_CACHE_TTL_MS = 10_000;
const diskSpaceCache = new Map();

//
// The message a Sieve redirect sends (RFC 5228 section 4.2): it is sent as the
// alias, as a forward is (see `rewriteFriendlyFrom` in `on-data-mx.js`), with
// the From of the alias, the address it came from as the From's name, in
// X-Original-From, and in Reply-To unless it has one (and no Sender, which a
// mail client shows as who sent it on whose behalf).  The outbound queue
// takes only a From of the alias and signs with its domain (DKIM), so the From
// a message came with, sent on as it is, would be a message from anyone of
// that domain (e.g. its admins) that they did not send, with what the script
// changed in it (`editheader`, `replace`), signed as theirs.
//
async function getRedirectMessage(raw, aliasAddress) {
  const splitter = new Splitter();
  const joiner = new Joiner();
  splitter.on('data', (data) => {
    if (data.type !== 'node' || data.root !== true) return;
    const { headers } = data;
    headers.remove('Sender');
    // (the From field as it was sent, see `getHeaderAsSent`)
    const [from] = addressParser(
      getHeaders.getHeaderAsSent(headers, 'from') || '',
      { flatten: true }
    );
    // (an address in a quoted name, so no quote, backslash or line break)
    const original =
      typeof from?.address === 'string'
        ? from.address.replace(/["\\\r\n]/g, '').trim()
        : '';
    if (original) {
      headers.update('From', `"${original}" <${aliasAddress}>`);
      headers.update('X-Original-From', original);
      if (!getHeaders(headers, 'reply-to'))
        headers.update('Reply-To', original);
    } else {
      headers.update('From', aliasAddress);
      headers.remove('X-Original-From');
    }
  });
  // (with pipeline an error of any stream, such as mailsplit refusing a
  //  header over 1 MB, rejects: with pipe it was uncaught and this never
  //  settled)
  return getStream.buffer(
    pipeline(intoStream(raw), splitter, joiner, () => {})
  );
}

function getCachedDiskSpace(storagePath, storageLocation) {
  const now = Date.now();
  const cached = diskSpaceCache.get(storageLocation);
  if (cached && now - cached.ts < DISK_SPACE_CACHE_TTL_MS) {
    return cached.value;
  }

  return null;
}

function setCachedDiskSpace(storageLocation, value) {
  diskSpaceCache.set(storageLocation, { ts: Date.now(), value });
}

// NOTE: Attachment hash cache removed — it was byte-unbounded and caused OOM.
// Bodies >1MB cached across 500 aliases x 2000 entries exhausted heap (4GB+).
// SQLite reads attachments fast enough via the BLOB page chain.

const CHECKPOINTS = ['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE'];

const HOSTNAME = os.hostname();
const IP_ADDRESS = ip.address();

//
// The mailbox Forward Email creates with each special-use, for a Sieve
// fileinto :specialuse while the alias's mailboxes cannot be read (see
// helpers/ensure-default-mailboxes.js)
//
const SPECIAL_USE_PATHS = {
  '\\archive': 'Archive',
  '\\drafts': 'Drafts',
  '\\junk': 'Spam',
  '\\sent': 'Sent Mail',
  '\\trash': 'Trash'
};

const PAYLOAD_ACTIONS = new Set([
  'sync', // no db
  'tmp', // no db
  'setup', // no db
  'vacuum', // no db
  'size', // no db
  'stmt', // db required
  'backup', // no db
  'clone', // no db
  'rekey', // no db
  'reset', // no db

  // NOTE: 'copy_messages' removed — not yet implemented (no case handler)

  // none of these require db
  // (because they all have `refreshSession` calls)
  'append',
  'copy',
  'create',
  'delete',
  'expunge',
  'fetch',
  'get_quota_root',
  'get_quota',
  'list',
  'lsub',
  'move',
  'open',
  'rename',
  'search',
  'status',
  'store',
  'subscribe',
  'unsubscribe'
]);
const STATEMENT_OPERATIONS = new Set(['prepare', 'run', 'get', 'all', 'pluck']);

// Statements a `stmt` request may not prepare: they read or write other
// files (ATTACH of any path, VACUUM INTO one) or change how the mailbox, or
// every mailbox of this process, is stored (PRAGMA key, temp_store_directory),
// which no client asks for (the worker vacuums and rekeys mailboxes itself)
const FILE_STATEMENTS = /^(?:attach|detach|vacuum|pragma)\b/i;

// The start of a statement after what SQLite skips before it: white space,
// comments and empty statements (so "/* x */ ATTACH" is an ATTACH)
function statementStart(sql) {
  let i = 0;
  for (;;) {
    while (i < sql.length && /[\s;]/.test(sql[i])) i++;
    let end;
    if (sql.startsWith('--', i)) end = sql.indexOf('\n', i);
    else if (sql.startsWith('/*', i)) {
      end = sql.indexOf('*/', i + 2);
      if (end !== -1) end++;
    } else return sql.slice(i, i + 16);
    if (end === -1) return '';
    i = end + 1;
  }
}

//
// Actions that are still served while the alias' password is being rotated:
// `size` only stats the file, `tmp` writes inbound mail to the separate
// temporary mailbox (keyed with the API secret, never the alias password),
// `rekey` is the request that queues the rotation in the first place, and
// `reset` performs one (it proves that it belongs to the rotation in
// progress, see `assertResetAllowed`).
//
const REKEY_EXEMPT_ACTIONS = new Set(['size', 'tmp', 'rekey', 'reset']);

// rekey operation IDs are UUIDs minted by the controller
const REKEY_ID_REGEX = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

const SIXTY_FOUR_MB_IN_BYTES = bytes('64MB');

//
// Refuse to touch a mailbox whose password is being rotated.
//
// The sqlite-worker rekeys a VACUUM INTO copy of the mailbox and then
// renames it over the live file, so every write that lands on the live file
// in the meantime is lost with the swap.  Authentication is already refused
// while `is_rekey` is set and existing IMAP/POP3 sessions are closed, but a
// request that was already in flight (or a client that raced the session
// close) still reaches this server; the operation-scoped rekey lock (set by
// the controller before the job is queued, released when the alias is
// finalized or rolled back) covers the whole rotation.
//
// The lock has no TTL, so it is verified against the authoritative flag in
// MongoDB before a request is refused: a lock left behind by a failed
// release is removed instead of locking the mailbox out forever.
//
// A negative answer ("not rekeying", by far the common case) is remembered
// per alias for a moment so the check costs one Redis round-trip per alias
// and a couple of seconds, not one per request.  The entry is dropped the
// moment a rotation announces itself (`sqlite_auth_reset` / `db_cache_evict`,
// see sqlite-server.js), and the worker only takes its snapshot well after
// that announcement, so a stale negative answer cannot let a write slip
// past the rotation (a commit that does race the snapshot is detected by
// the worker and makes it start over, see helpers/worker.js).
//
// When the answer cannot be determined, `assumeOnError` decides for a
// caller that can fall back to the temporary mailbox (it assumes "yes", so
// a write can never land in a live file that is about to be replaced).  The
// gate itself assumes "no" when the lock cannot be read (without Redis the
// worker cannot swap files either), but refuses the request with a
// retryable error when a lock exists and MongoDB cannot confirm it: the
// rotation may well be running.
//
const REKEY_GATE_CACHE_TTL = ms('2s');
const REKEY_GATE_CACHE_MAX_SIZE = 10_000;
// alias ID -> time until which the alias is known NOT to be rekeying
const rekeyGateCache = new Map();

function rememberNotRekeying(aliasId) {
  if (rekeyGateCache.size >= REKEY_GATE_CACHE_MAX_SIZE) {
    const now = Date.now();
    for (const [key, expiresAt] of rekeyGateCache) {
      if (expiresAt <= now) rekeyGateCache.delete(key);
    }

    if (rekeyGateCache.size >= REKEY_GATE_CACHE_MAX_SIZE)
      rekeyGateCache.clear();
  }

  rekeyGateCache.set(String(aliasId), Date.now() + REKEY_GATE_CACHE_TTL);
}

// a rotation announced itself (or ended): re-check on the next request
function forgetRekeyState(aliasId) {
  rekeyGateCache.delete(String(aliasId));
}

function createRekeyGateError(aliasId, verified = true) {
  const err = new Error(
    verified
      ? `Mailbox for alias ${aliasId} is undergoing a rekey operation, please try again once completed`
      : `Mailbox for alias ${aliasId} may be undergoing a rekey operation and its state could not be verified, please try again later`
  );
  err.code = 'SQLITE_BUSY';
  err.responseCode = 421;
  err.isRekeying = true;
  err.ignoreHook = true;
  return err;
}

async function isAliasRekeying(
  client,
  aliasId,
  { assumeOnError = false, cache = true } = {}
) {
  if (cache) {
    const expiresAt = rekeyGateCache.get(String(aliasId));
    if (expiresAt !== undefined) {
      if (expiresAt > Date.now()) return false;
      rekeyGateCache.delete(String(aliasId));
    }
  }

  let rekeyId;
  try {
    rekeyId = await client.get(getRekeyLockKey(aliasId));
  } catch (err) {
    logger.debug('rekey lock read error', { err, alias_id: aliasId });
    return assumeOnError;
  }

  if (!rekeyId) {
    rememberNotRekeying(aliasId);
    return false;
  }

  let alias;
  try {
    alias = await Aliases.findById(aliasId).select('is_rekey').lean().exec();
  } catch (err) {
    logger.debug('rekey state read error', { err, alias_id: aliasId });
    if (assumeOnError) return true;
    throw createRekeyGateError(aliasId, false);
  }

  if (alias && alias.is_rekey === true) {
    forgetRekeyState(aliasId);
    return true;
  }

  // stale lock (compare-and-delete: a newer rotation's lock is left alone)
  logger.warn('Releasing stale rekey lock', { alias_id: aliasId, rekeyId });
  await releaseRekeyLock(client, aliasId, rekeyId).catch((err) =>
    logger.debug(err)
  );
  rememberNotRekeying(aliasId);
  return false;
}

async function assertAliasNotRekeying(client, aliasId) {
  if (!(await isAliasRekeying(client, aliasId))) return;
  throw createRekeyGateError(aliasId);
}

//
// A mailbox reset replaces the live file, so it is only allowed when the
// rotation in progress is the reset's own (the controller sets `is_rekey`
// and the rekey lock to the operation ID before sending the request), or
// when no rotation is in progress at all (a caller without an operation ID).
//
async function assertResetAllowed(client, aliasId, rekeyId) {
  let lockValue;
  try {
    lockValue = await client.get(getRekeyLockKey(aliasId));
  } catch (err) {
    logger.debug('rekey lock read error', { err, alias_id: aliasId });
    // a reset that is part of a rotation cannot prove it: try again later
    if (rekeyId) {
      const busy = new Error(
        `Mailbox reset of alias ${aliasId} could not verify its rotation, please try again later`
      );
      busy.code = 'SQLITE_BUSY';
      busy.isResetRetryable = true;
      busy.ignoreHook = true;
      throw busy;
    }

    return;
  }

  if (lockValue) {
    if (rekeyId && lockValue === rekeyId) return;
    throw createRekeyGateError(aliasId);
  }

  // the controller's lock is gone: the rotation was rolled back meanwhile
  if (rekeyId) {
    const err = new Error(
      `Mailbox reset aborted, alias ${aliasId} no longer owns rekey operation ${rekeyId}`
    );
    err.isRekeySuperseded = true;
    err.responseCode = 409;
    err.ignoreHook = true;
    throw err;
  }
}

//
// Rate limiting constants.
//
// Burst limit: max messages per sender+domain per minute (fixed window).
const BURST_LIMIT_PER_MINUTE = 50;
const BURST_LIMIT_TTL_MS = 60_000; // 1 minute

// Per-recipient mailbox daily cap (prevents flooding a single mailbox
// from multiple senders). Gmail allows ~86,400/day; we use 100,000 as a
// generous default that is higher than Gmail while still preventing abuse.
const RECIPIENT_DAILY_LIMIT = 100_000;

//
// Lua script: atomic increment with fixed-window TTL.
// Only sets PEXPIRE when the counter transitions from 0→1 (first message
// in the window). Subsequent increments within the window do NOT extend
// the TTL, ensuring a true fixed-window burst limiter.
//
const BURST_INCR_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return count
`;

//
// Lua script: safe decrement that floors at zero.
// Prevents counters from going negative when keys expire between
// the original increment and a subsequent failure-triggered decrement.
//
const SAFE_DECR_SCRIPT = `
local v = redis.call('GET', KEYS[1])
if v and tonumber(v) > 0 then
  return redis.call('DECR', KEYS[1])
end
return 0
`;

const SAFE_DECRBY_SCRIPT = `
local v = redis.call('GET', KEYS[1])
if v and tonumber(v) >= tonumber(ARGV[1]) then
  return redis.call('DECRBY', KEYS[1], ARGV[1])
end
return 0
`;

//
// Atomic rate-limit increment.
// Increments daily counters (global size, global count, specific size,
// specific count), the per-minute burst counter (fixed window via Lua),
// and the per-recipient daily counter in a single call.
// Returns the new counter values so the caller can check limits
// immediately — eliminating the TOCTOU race where concurrent requests
// all read count=0 and all pass.
//
// eslint-disable-next-line max-params
async function atomicRateLimitIncrement(
  client,
  date,
  sender,
  root,
  byteLength,
  aliasId
) {
  const sizeKey = `imap_limit_size_${config.env}:${date}:${sender}`;
  const countKey = `imap_limit_count_${config.env}:${date}:${sender}`;
  const specificSizeKey = `imap_limit_size_${config.env}:${date}:${sender}:${root}`;
  const specificCountKey = `imap_limit_count_${config.env}:${date}:${sender}:${root}`;
  const rcptKey = `imap_rcpt_count_${config.env}:${date}:${aliasId}`;

  // Burst counter uses Lua script for fixed-window semantics:
  // TTL is only set on the first increment (count==1), not on every message.
  // (first, as it is never given back, so a failure here leaves nothing
  // counted, see `giveBack` in `parsePayload`)
  const burstKey = `imap_burst_${config.env}:${sender}:${root}`;
  const burstCount = await client.eval(
    BURST_INCR_SCRIPT,
    1,
    burstKey,
    BURST_LIMIT_TTL_MS
  );

  // Pipeline for daily counters (TTL always refreshed to 1d)
  const results = await client
    .pipeline()
    .incrby(sizeKey, byteLength) // [0] global size
    .incr(countKey) // [1] global count
    .incrby(specificSizeKey, byteLength) // [2] specific size
    .incr(specificCountKey) // [3] specific count
    .incr(rcptKey) // [4] recipient daily count
    // TODO: all ansible servers should be set to use utc timezone
    .pexpire(sizeKey, ms('1d'))
    .pexpire(countKey, ms('1d'))
    .pexpire(specificSizeKey, ms('1d'))
    .pexpire(specificCountKey, ms('1d'))
    .pexpire(rcptKey, ms('1d'))
    .exec();

  return {
    size: results[0][1],
    count: results[1][1],
    specificSize: results[2][1],
    specificCount: results[3][1],
    rcptCount: results[4][1],
    burstCount
  };
}

//
// Decrement rate-limit counters when storage fails after increment.
// Uses Lua scripts to prevent counters from going negative (which would
// give senders "credit" for future messages). The burst counter is NOT
// decremented because it expires in 60s and decrementing it could allow
// burst-limit bypass.
//
// eslint-disable-next-line max-params
async function decrementRateLimiting(client, date, sender, root, byteLength) {
  const sizeKey = `imap_limit_size_${config.env}:${date}:${sender}`;
  const countKey = `imap_limit_count_${config.env}:${date}:${sender}`;
  const specificSizeKey = `imap_limit_size_${config.env}:${date}:${sender}:${root}`;
  const specificCountKey = `imap_limit_count_${config.env}:${date}:${sender}:${root}`;
  // Use safe decrement scripts to prevent negative values
  // (four independent atomic decrements; this only runs for a message that
  //  could not be stored)
  await Promise.all([
    client.eval(SAFE_DECRBY_SCRIPT, 1, sizeKey, byteLength),
    client.eval(SAFE_DECR_SCRIPT, 1, countKey),
    client.eval(SAFE_DECRBY_SCRIPT, 1, specificSizeKey, byteLength),
    client.eval(SAFE_DECR_SCRIPT, 1, specificCountKey)
    // NOTE: burst counter is intentionally NOT decremented.
    // It expires in 60s and decrementing could allow burst-limit bypass.
    // NOTE: recipient counter is intentionally NOT decremented.
    // It protects the mailbox from flooding regardless of delivery outcome.
  ]);
}

// runs the handler inside a per-request timing store when
// SQLITE_STMT_TIMERS=true (a plain call otherwise)
function parsePayload(data, ws) {
  return stmtTimers.runRequest(() => handlePayload.call(this, data, ws));
}

async function handlePayload(data, ws) {
  const now = Date.now();
  const debugTimers = boolean(env.SQLITE_DEBUG_TIMERS);

  let db;
  let payload;
  let response;
  try {
    if (!data) throw new TypeError('Data missing');

    // request.socket.remoteAddress
    payload = ws ? recursivelyParse(decoder.unpack(data)) : data;

    // if it took more than 10s to be received then we should alert admins
    if (payload.sent_at && now - payload.sent_at >= 10000) {
      const err = new TypeError(`Payload took >= 10s to be received`);
      // (without the message: the logger copies what it is given, which for
      //  a Buffer of megabytes blocks this process for seconds, and requests
      //  only arrive late when it is already behind)
      err.payload = _.omit(payload, 'raw');
      logger.fatal(err);
    }

    //
    // validate payload
    // - id (uuid)
    // - action (str, enum)
    // - session = {}
    // - session.user = {}
    // - session.user.domain_id (bson object id, validated with helper)
    // - session.user.domain_name (string, fqdn)
    // - session.user.alias_id (bson object id, validated with helper)
    // - session.user.alias_name (string)
    // - session.user.password (valid password for alias)
    //
    if (!_.isPlainObject(payload))
      throw new TypeError('Payload must be plain Object');

    // id
    // <https://github.com/nodejs/node/issues/46748>
    if (ws && !isSANB(payload.id)) throw new TypeError('Payload id missing');

    if (!isSANB(payload.id)) payload.id = randomUUID();

    // prevent path traversal via payload.id (used in backup file paths)
    if (/[/\\\0]/.test(payload.id))
      throw new TypeError('Payload id contains invalid characters');

    // action
    if (!isSANB(payload.action) || !PAYLOAD_ACTIONS.has(payload.action))
      throw new TypeError('Payload action missing or invalid');

    // if checkpoint was passed then ensure it's valid
    if (payload.checkpoint && typeof payload.checkpoint !== 'string')
      throw new TypeError('checkpoint is reserved for WAL_CHECKPOINT');

    if (
      typeof payload.checkpoint === 'string' &&
      !CHECKPOINTS.includes(payload.checkpoint)
    )
      throw new TypeError(
        `checkpoint was "${
          payload.checkpoint
        }" but must be one of: ${CHECKPOINTS.join(', ')}`
      );

    //
    // neither size/tmp actions require session payload
    // (since it just uses `fs.stat` or writes to tmpDb - see below)
    //
    if (payload.action !== 'size' && payload.action !== 'tmp') {
      // session
      if (!_.isPlainObject(payload.session))
        throw new TypeError('Payload session must be plain Object');

      // session.user
      if (!_.isPlainObject(payload.session.user))
        throw new TypeError('Payload session user must be plain Object');

      // session.user.domain_id
      if (!mongoose.isObjectIdOrHexString(payload.session.user.domain_id)) {
        throw new TypeError(
          'Payload domain ID missing or invalid BSON ObjectId'
        );
      }

      // session.user.domain name
      if (
        !isSANB(payload.session.user.domain_name) ||
        !isFQDN(payload.session.user.domain_name)
      )
        throw new TypeError('Payload domain name missing or invalid FQDN');

      // session.user.alias_id
      if (!mongoose.isObjectIdOrHexString(payload.session.user.alias_id))
        throw new TypeError(
          'Payload alias ID missing or invalid BSON ObjectId'
        );

      // session.user.alias_name
      if (!isSANB(payload.session.user.alias_name))
        throw new TypeError('Payload alias name missing');

      // password
      if (!isSANB(payload.session.user.password))
        throw new TypeError('Payload password missing');

      // storage location
      if (!isSANB(payload.session.user.storage_location))
        throw new TypeError('Payload storage location missing');
    }

    //
    // The socket the request arrived on: a handler that streams part of its
    // response (`wss.broadcast`, see sqlite-server.js) writes it there and
    // nowhere else.  Non-enumerable, so the session still serializes into
    // logs, errors and responses as before.
    //
    if (ws && _.isPlainObject(payload.session))
      Object.defineProperty(payload.session, 'ws', {
        value: ws,
        enumerable: false,
        configurable: true,
        writable: true
      });

    // clear migrate check cache if necessary
    if (
      payload.migrate_check === true &&
      isSANB(payload?.session?.user?.alias_id)
    )
      await this.client.del(`migrate_check:${payload.session.user.alias_id}`);

    //
    // TODO: payload.storage_location should not be used as source of truth
    //       instead the latest from Aliases database should be used
    //       (e.g. `const alias = await Aliases.findOne(...)` and `alias.storage_location`
    //

    // Reject new work immediately when the server is shutting down.
    // This prevents new requests from acquiring database handles during drain.
    if (this.isClosing) throw new ServerShutdownError();

    // Reject mailbox operations while the alias' password is being rotated
    // (see `assertAliasNotRekeying` above)
    if (!REKEY_EXEMPT_ACTIONS.has(payload.action))
      await assertAliasNotRekeying(this.client, payload.session.user.alias_id);

    // handle action
    switch (payload.action) {
      // append
      case 'append': {
        const t0 = debugTimers ? Date.now() : 0;
        const data = await onAppendPromise.call(
          this,
          payload.path,
          payload.flags,
          payload.date
            ? _.isDate(payload.date)
              ? payload.date
              : new Date(payload.date)
            : false,
          payload.raw,
          payload.session
        );
        if (debugTimers) {
          console.log('parsePayload onAppend (append)', {
            duration_ms: Date.now() - t0,
            alias_id: payload.session?.user?.alias_id
          });
        }

        response = {
          id: payload.id,
          data
        };
        break;
      }

      // copy
      case 'copy': {
        const data = await onCopyPromise.call(
          this,
          null,
          payload.mailboxId,
          payload.update,
          payload.session
        );
        response = {
          id: payload.id,
          data
        };
        break;
      }

      // create
      case 'create': {
        const data = await onCreatePromise.call(
          this,
          payload.path,
          payload.session
        );
        response = {
          id: payload.id,
          data
        };
        break;
      }

      // delete
      case 'delete': {
        const data = await onDeletePromise.call(
          this,
          payload.path,
          payload.session
        );
        response = {
          id: payload.id,
          data
        };
        break;
      }

      // expunge
      case 'expunge': {
        const data = await onExpungePromise.call(
          this,
          payload.mailboxId,
          payload.update,
          payload.session
        );
        response = {
          id: payload.id,
          data
        };
        break;
      }

      // fetch
      case 'fetch': {
        const data = await onFetchPromise.call(
          this,
          payload.mailboxId,
          payload.options,
          payload.session
        );
        response = {
          id: payload.id,
          data
        };
        break;
      }

      // get_quota_root
      case 'get_quota_root': {
        const data = await onGetQuotaRootPromise.call(
          this,
          payload.path,
          payload.session
        );
        response = {
          id: payload.id,
          data
        };
        break;
      }

      // get_quota
      case 'get_quota': {
        const data = await onGetQuotaPromise.call(
          this,
          payload.path,
          payload.session
        );
        response = {
          id: payload.id,
          data
        };
        break;
      }

      // list
      case 'list': {
        const data = await onListPromise.call(
          this,
          payload.query,
          payload.session
        );
        response = {
          id: payload.id,
          data
        };
        break;
      }

      // lsub
      case 'lsub': {
        const data = await onLsubPromise.call(
          this,
          payload.query,
          payload.session
        );
        response = {
          id: payload.id,
          data
        };
        break;
      }

      // move
      case 'move': {
        const data = await onMovePromise.call(
          this,
          payload.mailboxId,
          payload.update,
          payload.session
        );
        response = {
          id: payload.id,
          data
        };
        break;
      }

      // open
      case 'open': {
        const data = await onOpenPromise.call(
          this,
          payload.path,
          payload.session
        );
        response = {
          id: payload.id,
          data
        };
        break;
      }

      // rename
      case 'rename': {
        const data = await onRenamePromise.call(
          this,
          payload.path,
          payload.newPath,
          payload.session
        );
        response = {
          id: payload.id,
          data
        };
        break;
      }

      // search
      case 'search': {
        const data = await onSearchPromise.call(
          this,
          payload.mailboxId,
          payload.options,
          payload.session
        );
        response = {
          id: payload.id,
          data
        };
        break;
      }

      // status
      case 'status': {
        const data = await onStatusPromise.call(
          this,
          payload.path,
          payload.session
        );
        response = {
          id: payload.id,
          data
        };
        break;
      }

      // store
      case 'store': {
        const data = await onStorePromise.call(
          this,
          payload.mailboxId,
          payload.update,
          payload.session
        );
        response = {
          id: payload.id,
          data
        };
        break;
      }

      // subscribe
      case 'subscribe': {
        const data = await onSubscribePromise.call(
          this,
          payload.path,
          payload.session
        );
        response = {
          id: payload.id,
          data
        };
        break;
      }

      // unsubscribe
      case 'unsubscribe': {
        const data = await onUnsubscribePromise.call(
          this,
          payload.path,
          payload.session
        );
        response = {
          id: payload.id,
          data
        };
        break;
      }

      // sync the user's temp mailbox to their current
      case 'sync': {
        const deleted = await syncTemporaryMailbox.call(this, payload.session);
        response = {
          id: payload.id,
          data: deleted
        };
        break;
      }

      // store an inbound message from MX server
      // into temporary encrypted sqlite db
      case 'tmp': {
        // ensure payload.date is a string and valid date
        if (payload.date === undefined)
          throw new TypeError('Payload date missing');

        if (!_.isDate(new Date(payload.date)))
          throw new TypeError('Payload date is invalid');

        // ensure payload.raw is a buffer
        if (!Buffer.isBuffer(payload.raw))
          throw new TypeError('Payload raw is not a Buffer');

        // do not allow messages larger than 64 MB
        const byteLength = Buffer.byteLength(payload.raw);
        if (byteLength > SIXTY_FOUR_MB_IN_BYTES)
          throw i18n.translateError('IMAP_MESSAGE_SIZE_EXCEEDED');

        // ensure remote address is an IP
        if (
          typeof payload.remoteAddress !== 'string' ||
          !isIP(payload.remoteAddress)
        )
          throw new TypeError('Payload remote address must be an IP');

        if (!_.isArray(payload.aliases) || payload.aliases.length === 0)
          throw new TypeError('Aliases missing');

        if (
          payload.aliases.some(
            (a) =>
              typeof a !== 'object' ||
              a.id === undefined ||
              !mongoose.isObjectIdOrHexString(a.id) ||
              typeof a.address !== 'string' ||
              !isEmail(a.address)
          )
        )
          throw new TypeError('Invalid aliases');

        if (
          _.uniqBy(payload.aliases, (a) => `${a.address}:${a.id}`).length !==
          payload.aliases.length
        )
          throw new TypeError('Duplicate aliases passed');

        // create the temporary message for each alias
        const errors = {};

        //
        // rate limit the payload.remoteAddress from
        // sending more than 1 GB per day or 1000 messages per day
        // but attempt to use the reverse PTR root domain of the remoteAddress
        //
        // NOTE: resolvedClientHostname is already resolved during on-connect
        //       via Tangerine (which has built-in Redis-backed DNS caching)
        //       and is only set when the reverse hostname forward-confirmed.
        //       Fall back to a reverse lookup if it wasn't set (e.g. direct WS call),
        //       with the same FCrDNS requirement so a spoofed PTR cannot be used
        //       to share (and exhaust) another sender's rate limit bucket.
        //
        let sender = payload.remoteAddress;
        if (
          payload.resolvedClientHostname &&
          isFQDN(payload.resolvedClientHostname)
        ) {
          sender = parseRootDomain(payload.resolvedClientHostname);
        } else {
          // Fallback: attempt reverse lookup via Tangerine (cached)
          try {
            const [hostname] = await this.resolver.reverse(
              payload.remoteAddress
            );
            if (
              hostname &&
              isFQDN(hostname) &&
              (await isForwardConfirmedRdns(
                this.resolver,
                hostname,
                payload.remoteAddress
              ))
            ) {
              sender = parseRootDomain(hostname);
            }
          } catch {
            // PTR record not found — use raw IP as sender
          }
        }

        const date = new Date().toISOString().split('T')[0];

        //
        // parse headers from message
        //
        const splitter = new Splitter();
        const joiner = new Joiner();
        let headers;
        let err;
        splitter.on('data', (data) => {
          if (data.type !== 'node' || data.root !== true) return;
          const headerLines = Buffer.concat(
            data._headersLines,
            data._headerlen
          );
          headers = new Headers(headerLines, { Iconv });
        });
        // (mailsplit refusing e.g. a part's header over 1 MB was an uncaught
        //  exception and this never settled; the message's own header is
        //  read before its parts, see `getRawHeaders`)
        splitter.on('error', (_err) => {
          err = _err;
          joiner.end();
        });
        await getStream(intoStream(payload.raw).pipe(splitter).pipe(joiner));
        if (err && !headers) throw err;

        //
        // get fingerprint (somewhat CPU intensive since we're using raw message)
        // (arguments = `session`, `headers`, `body`, `useSender`)
        //
        const fingerprint = getFingerprint({}, headers, payload.raw);

        //
        // Extract From and Subject from parsed headers for notifications.
        // Uses getHeaders which MIME-decodes RFC 2047 encoded words so
        // "=?UTF-8?Q?John?= <j@x.com>" becomes "John <j@x.com>".
        // Falls back to the SMTP envelope sender if header extraction fails.
        //
        const headerFrom = headers
          ? getHeaders(headers, 'from') || payload.sender || ''
          : payload.sender || '';
        const headerSubject = headers
          ? getHeaders(headers, 'subject') || ''
          : '';

        //
        // Batch alias pre-fetch: single MongoDB query instead of N
        // individual findById calls inside the pMap loop.
        // Saves (N-1) MongoDB round-trips for messages delivered to
        // multiple aliases (common for mailing lists, catch-all forwards).
        //
        const aliasIds = payload.aliases.map((a) => a.id);
        const aliasesList = await Aliases.find({ _id: { $in: aliasIds } })
          .populate('domain', 'id name')
          .populate(
            'user',
            `id email ${config.userFields.isBanned} ${config.lastLocaleField}`
          )
          .select(
            'id has_imap has_pgp public_key has_smime smime_certificate storage_location user is_enabled name domain max_quota'
          )
          .lean()
          .exec();
        // Build lookup map by alias ID for O(1) access in the loop
        const aliasMap = new Map();
        for (const a of aliasesList) {
          aliasMap.set(a._id.toString(), a);
        }

        //
        // Detect whether this message might contain iMIP calendar data.
        // If the top-level Content-Type does NOT indicate multipart or
        // calendar content, we can skip the expensive simpleParser call
        // (20-100ms per alias) for the 99%+ of messages that are plain
        // text/html without calendar attachments.
        //
        // NOTE: iMIP can be in multipart attachments, so we only skip
        // for simple text/plain or text/html messages without multipart.
        //
        const contentType = headers
          ? (headers.getFirst('content-type') || '').toLowerCase()
          : '';
        const mayHaveCalendar =
          contentType.includes('multipart') ||
          contentType.includes('text/calendar') ||
          contentType.includes('application/ics');

        //
        // Hoist simpleParser BEFORE the pMap loop so we parse the raw
        // message at most once (instead of N times for N aliases).
        // simpleParser is 20-100ms for a typical message; for 50 aliases
        // that was 1-5 seconds of redundant CPU work eliminated.
        //
        let parsedEmailForImip = null;
        if (mayHaveCalendar) {
          try {
            parsedEmailForImip = await simpleParser(payload.raw, {
              skipHtmlToText: true,
              skipTextLinks: true,
              skipTextToHtml: true,
              skipImageLinks: true
            });
          } catch (parseErr) {
            logger.warn('Pre-pMap simpleParser failed', {
              error: parseErr.message
            });
          }
        }

        await pMap(
          payload.aliases,

          async (obj) => {
            // yield event loop between aliases so other WS requests aren't starved

            await new Promise(setImmediate);

            // the cached live handle this delivery borrowed, if any
            let borrowedDb;
            let borrowedAliasId;

            //
            // what the message counted against the sender's daily limits (see
            // `atomicRateLimitIncrement`), given back once if it is not stored
            // or was already stored (e.g. a retry after we timed out waiting
            // for it), so a failure on our side never counts against the sender
            //
            let countedRoot;
            const giveBack = () => {
              if (countedRoot === undefined) return;
              const root = countedRoot;
              countedRoot = undefined;
              decrementRateLimiting(
                this.client,
                date,
                sender,
                root,
                byteLength
              ).catch((err) => logger.fatal(err));
            };

            try {
              const alias = aliasMap.get(obj.id.toString()) || null;

              if (!alias) throw new TypeError('Alias does not exist');

              if (!alias.user) throw new TypeError('User does not exist');

              // alias must not have banned user
              if (alias.user[config.userFields.isBanned])
                throw new TypeError('Alias user is banned');

              // alias must be enabled
              if (!alias.is_enabled) throw new TypeError('Alias is disabled');

              // alias must not be catch-all
              if (alias.name === '*')
                throw new TypeError('Alias cannot be a catch-all');

              // alias cannot be regex
              if (alias.name.startsWith('/'))
                throw new TypeError('Alias cannot be a regex');

              // alias must have IMAP
              if (!alias.has_imap)
                throw new TypeError('Alias does not have IMAP');

              // alias must have domain
              if (!alias.domain || !alias.domain.name)
                throw new TypeError('Alias does not have domain');

              const root = parseRootDomain(alias.domain.name);

              const session = {
                user: {
                  id: alias.id,
                  username: `${alias.name}@${alias.domain.name}`,
                  alias_id: alias.id,
                  alias_name: alias.name,
                  alias_user_id: alias.user.id,
                  domain_id: alias.domain.id,
                  domain_name: alias.domain.name,
                  password: encrypt(getPrimaryApiSecret()),
                  storage_location: alias.storage_location,
                  alias_has_pgp: alias.has_pgp,
                  alias_public_key: alias.public_key,
                  alias_has_smime: alias.has_smime,
                  alias_smime_certificate: alias.smime_certificate,
                  locale: alias.user[config.lastLocaleField],
                  owner_full_email: alias.user.email
                }
              };

              // check quota
              const { isOverQuota, storageUsed, maxQuotaPerAlias } =
                await Aliases.isOverQuota(alias, 0, this.client);

              if (isOverQuota) {
                const err = new Error(
                  `${session.user.username} has exceeded quota with ${bytes(
                    storageUsed
                  )} storage used`
                );
                err.payload = _.omit(payload, 'raw');
                logger.fatal(err);
                throw new SMTPError(
                  i18n.translate(
                    'IMAP_MAILBOX_MESSAGE_EXCEEDS_QUOTA',
                    session.user.locale || i18n.config.defaultLocale,
                    // (the address the sender wrote to, not the mailbox it
                    // forwards into, which is not theirs to know)
                    obj.address
                  ),
                  {
                    responseCode: 421,
                    mailboxIssue: 'quota'
                  }
                );
              }

              const exceedsQuota = storageUsed + byteLength > maxQuotaPerAlias;

              if (exceedsQuota) {
                const err = new Error(
                  `${session.user.username} has exceeded quota with ${bytes(
                    storageUsed
                  )} storage used`
                );
                err.payload = _.omit(payload, 'raw');
                logger.fatal(err); // send alert to admins
                throw new SMTPError(
                  i18n.translate(
                    'IMAP_MAILBOX_MESSAGE_EXCEEDS_QUOTA',
                    session.user.locale || i18n.config.defaultLocale,
                    // (the address the sender wrote to, not the mailbox it
                    // forwards into, which is not theirs to know)
                    obj.address
                  ),
                  {
                    responseCode: 421,
                    mailboxIssue: 'quota'
                  }
                );
              }

              //
              // Atomic rate limiting: increment counters BEFORE storage
              // to eliminate TOCTOU race condition where concurrent requests
              // all read count=0 and all pass the check simultaneously.
              // (see `giveBack` above)
              //
              if (
                payload.remoteAddress !== IP_ADDRESS &&
                sender !== env.WEB_HOST
              ) {
                //
                // TODO: this rate limiting logic needs to get moved to the MX server
                //       (but we should keep parity with key names and such)
                //       (moving it to MX server would prevent an unnecessary websocket request)
                //
                // Rate limiting is tiered by sender trust level:
                //
                // Tier 1 - Truth sources (gmail.com, microsoft.com, apple.com, etc.):
                //   - Global daily limit: 100 GB
                //   - Per-domain limit: EXEMPT (only global applies)
                //   - Burst limit: EXEMPT
                //
                // Tier 2 - Allowlisted senders:
                //   - Global daily limit: 10 GB
                //   - Per-domain limit: EXEMPT (only global applies)
                //   - Burst limit: EXEMPT
                //
                // Tier 3 - All other senders:
                //   - Global daily limit: 1 GB and/or 1000 messages
                //   - Per-domain limit: 1 GB and/or 1000 messages
                //   - Burst limit: 50 messages/min per sender+domain (fixed window)
                //
                // Per-recipient mailbox cap (applies to ALL tiers):
                //   - 10,000 messages/day per recipient alias
                //

                // Determine sender trust tier upfront
                let senderTier = 3; // default: untrusted
                if (isFQDN(sender) && config.truthSources.has(sender)) {
                  senderTier = 1;
                } else if (
                  payload.allowlistValue ||
                  (isFQDN(sender) &&
                    (await isAllowlisted(sender, this.client, this.resolver)))
                ) {
                  senderTier = 2;
                }

                // Atomically increment all counters and get new values
                const {
                  size,
                  count,
                  specificSize,
                  specificCount,
                  rcptCount,
                  burstCount
                } = await atomicRateLimitIncrement(
                  this.client,
                  date,
                  sender,
                  root,
                  byteLength,
                  alias.id
                );
                countedRoot = root;

                // Per-recipient mailbox daily cap (all tiers)
                if (rcptCount > RECIPIENT_DAILY_LIMIT) {
                  // Flood attack logging (minimal data)
                  console.log(
                    '[FLOOD]',
                    JSON.stringify({
                      sender,
                      subject: (payload.subject || '').slice(0, 50),
                      rcpt: alias.name + '@' + root,
                      ip: payload.remoteAddress,
                      rcptCount
                    })
                  );
                  const err = new SMTPError(
                    `Mailbox limited to ${RECIPIENT_DAILY_LIMIT} messages/day (current: ${rcptCount})`,
                    { responseCode: 421, mailboxIssue: 'recipient_rate_limit' }
                  );
                  err.payload = payload;
                  throw err;
                }

                // Tier 3 only: burst limit and per-domain limit
                if (senderTier === 3) {
                  // Burst limit: reject if more than 50 messages/min
                  if (burstCount > BURST_LIMIT_PER_MINUTE) {
                    // Flood attack logging (minimal data)
                    console.log(
                      '[FLOOD]',
                      JSON.stringify({
                        sender,
                        subject: (payload.subject || '').slice(0, 50),
                        rcpt: alias.name + '@' + root,
                        ip: payload.remoteAddress,
                        burst: burstCount
                      })
                    );
                    const err = new SMTPError(
                      `${sender} burst limited to ${BURST_LIMIT_PER_MINUTE} messages/min (current: ${burstCount})`,
                      {
                        responseCode: 421,
                        mailboxIssue: 'sender_rate_limit',
                        limitedSender: sender
                      }
                    );
                    err.payload = payload;
                    throw err;
                  }

                  // Per sender+domain: 1 GB and/or 1000 messages daily
                  if (specificSize > bytes('1GB') || specificCount > 1000) {
                    const err = new SMTPError(
                      `${sender} limited with current of ${bytes(
                        specificSize
                      )} from ${specificCount} messages to this domain`,
                      {
                        responseCode: 421,
                        mailboxIssue: 'sender_rate_limit',
                        limitedSender: sender
                      }
                    );
                    err.payload = payload;
                    throw err;
                  }
                }

                // Global daily limits (tiered)
                if (senderTier === 1) {
                  // Truth sources: 100 GB/day
                  if (size > bytes('100GB')) {
                    const err = new SMTPError(
                      `${sender} limited to 100 GB with current of ${bytes(
                        size
                      )} from ${count} messages`,
                      {
                        responseCode: 421,
                        mailboxIssue: 'sender_rate_limit',
                        limitedSender: sender
                      }
                    );
                    err.payload = payload;
                    throw err;
                  }
                } else if (senderTier === 2) {
                  // Allowlisted: 10 GB/day
                  if (size > bytes('10GB')) {
                    const err = new SMTPError(
                      `${sender} limited to 10 GB with current of ${bytes(
                        size
                      )} from ${count} messages`,
                      {
                        responseCode: 421,
                        mailboxIssue: 'sender_rate_limit',
                        limitedSender: sender
                      }
                    );
                    err.payload = payload;
                    throw err;
                  }
                } else if (size > bytes('1GB') || count > 1000) {
                  // Tier 3: 1 GB and/or 1000 messages/day
                  const err = new SMTPError(
                    `${sender} limited with current of ${bytes(
                      size
                    )} from ${count} messages`,
                    {
                      responseCode: 421,
                      mailboxIssue: 'sender_rate_limit',
                      limitedSender: sender
                    }
                  );
                  err.payload = payload;
                  throw err;
                }
              }

              // check that we have available space
              const storagePath = getPathToDatabase({
                id: alias.id,
                storage_location: alias.storage_location
              });
              const spaceRequired = byteLength * 2; // 2x to account for syncing
              // Use cached disk space check (10s TTL) to avoid repeated
              // statvfs syscalls for aliases on the same storage volume.
              let diskSpace = getCachedDiskSpace(
                storagePath,
                alias.storage_location
              );
              if (!diskSpace) {
                diskSpace = await checkDiskSpace(storagePath);
                setCachedDiskSpace(alias.storage_location, diskSpace);
              }

              if (diskSpace.free < spaceRequired)
                throw new TypeError(
                  `Needed ${bytes(spaceRequired)} but only ${bytes(
                    diskSpace.free
                  )} was available`
                );

              //
              // Only write straight into the live mailbox when a cached
              // handle exists (an IMAP session is open) AND the mailbox is
              // not being rekeyed: the rekey swaps a copy over the live
              // file, and anything appended to the live file in the
              // meantime is lost with the swap.  While rekeying, inbound
              // mail goes to the temporary mailbox (keyed with the API
              // secret) and is synced in by the next IMAP session.
              //
              const rekeying = await isAliasRekeying(
                this.client,
                session.user.alias_id,
                // when in doubt, the temporary mailbox is always safe
                { assumeOnError: true }
              );
              //
              // The handle is borrowed with a reference: an eviction that
              // arrives while this delivery is half-way through (a rotation
              // starting right now) then closes it once the delivery is done
              // instead of underneath it.
              //
              if (!rekeying && this.databaseMap) {
                const cachedDb = this.databaseMap.get(session.user.alias_id);
                if (
                  cachedDb &&
                  cachedDb.open === true &&
                  this.databaseMap.acquire(session.user.alias_id, cachedDb)
                ) {
                  borrowedDb = cachedDb;
                  borrowedAliasId = session.user.alias_id;
                  session.db = cachedDb;
                }
              }

              //
              // Sieve filtering - process message through user's Sieve script
              //
              let sieveResult = {
                action: 'keep',
                deliveries: [
                  {
                    folder: 'INBOX',
                    flags: [],
                    create: false,
                    specialuse: null
                  }
                ],
                reject: null,
                redirects: [],
                vacation: null,
                modifiedRaw: null
              };

              //
              // The mailboxes of the alias, for the mailboxexists and
              // specialuse_exists tests and fileinto :specialuse (RFC 5490 and
              // RFC 8579), only while its database is open here (null
              // otherwise); special-use attributes are case-insensitive, and
              // the mailboxes are also kept by path, as a script can look up
              // thousands of names
              //
              let sieveMailboxes;
              let sieveMailboxesByPath;
              const getSieveMailboxes = async () => {
                if (!session.db) return null;
                if (!sieveMailboxes) {
                  // (no retries, so the message is stored without delay)
                  sieveMailboxes = await Mailboxes.find(
                    this,
                    { ...session, retries: 0 },
                    {}
                  );
                  sieveMailboxesByPath = new Map(
                    sieveMailboxes.map((m) => [m.path, m])
                  );
                }

                return sieveMailboxes;
              };

              const withSpecialUse = (mailboxes, attribute) =>
                mailboxes.filter(
                  (mailbox) =>
                    typeof mailbox.specialUse === 'string' &&
                    mailbox.specialUse.toLowerCase() ===
                      String(attribute).toLowerCase()
                );

              try {
                // Create Sieve integration instance
                const sieveIntegration = createSieveIntegration({
                  store: SieveScripts,
                  client: this.client,
                  resolver: this.resolver
                });

                // Process message through Sieve script
                sieveResult = await sieveIntegration.processMessage({
                  aliasId: session.user.alias_id,
                  aliasAddress: session.user.username,
                  raw: payload.raw,
                  // (the null reverse-path is '', and the recipient is the
                  // address the message was sent to, with any +detail)
                  envelope: payload.envelope || {
                    from: payload.sender || '',
                    to: [
                      isSANB(obj.address) ? obj.address : session.user.username
                    ]
                  },
                  session: {
                    remoteAddress: payload.remoteAddress,
                    resolvedClientHostname: payload.resolvedClientHostname
                  },
                  ...(session.db
                    ? {
                        async mailboxExists(name) {
                          await getSieveMailboxes();
                          const path =
                            String(name).toUpperCase() === 'INBOX'
                              ? 'INBOX'
                              : name;
                          return sieveMailboxesByPath.has(path);
                        },
                        async specialUseExists(attributes, mailbox) {
                          let mailboxes = await getSieveMailboxes();
                          if (mailbox !== null && mailbox !== undefined)
                            mailboxes = sieveMailboxesByPath.has(mailbox)
                              ? [sieveMailboxesByPath.get(mailbox)]
                              : [];
                          return (
                            mailboxes.length > 0 &&
                            attributes.every(
                              (attribute) =>
                                withSpecialUse(mailboxes, attribute).length > 0
                            )
                          );
                        }
                      }
                    : {})
                });

                // Handle rejection - return SMTP error
                if (sieveResult.action === 'reject' && sieveResult.reject) {
                  throw new SMTPError(
                    sieveResult.reject.message || sieveResult.reject,
                    { responseCode: 550, mailboxIssue: 'sieve' }
                  );
                }

                // (the message as the script left it, with its header changes
                // and replaced parts, for redirects as for storage, RFC 5293
                // section 7)
                const sieveRaw = sieveResult.modifiedRaw
                  ? Buffer.from(sieveResult.modifiedRaw)
                  : payload.raw;

                //
                // Redirects, with :copy or not (RFC 5228 section 4.2).  A
                // message with an empty envelope sender is not redirected: the
                // redirect would need an empty one too, which Emails.queue
                // cannot send (a redirect ignored by policy, as RFC 5228
                // allows, and one that fails does not cancel the implicit keep)
                //
                let isRedirected = false;
                let isRedirectPending = false;
                for (const redirect of sieveResult.redirects || []) {
                  if (!isSANB(payload.sender)) {
                    logger.debug('sieve redirect of a null sender skipped', {
                      user: { id: session.user.alias_user_id },
                      ignore_hook: true
                    });
                    continue;
                  }

                  //
                  // Each redirect is sent once per message, as the copies of
                  // fileinto are (see `storeSieveCopies`): the script runs
                  // again when the delivery is tried again (e.g. the mailbox
                  // was full, or the request was sent again after its
                  // connection dropped), and a redirect is queued first.  The
                  // claim is "pending" until it is queued: a delivery that
                  // finds it so is deferred (the one sending it may still fail
                  // or die, and its claim then ends after 5 minutes), so the
                  // message is not lost, nor kept as if it were redirected
                  //
                  const redirectKey = `${
                    config.fingerprintPrefix
                  }:sieve:redirect:${revHash(
                    encoder.pack([
                      session.user.alias_id,
                      fingerprint,
                      redirect.address.toLowerCase()
                    ])
                  )}`;
                  let claimed = false;
                  try {
                    claimed =
                      (await this.client.set(
                        redirectKey,
                        'pending',
                        'PX',
                        ms('5m'),
                        'NX'
                      )) === 'OK';
                    if (!claimed) {
                      if ((await this.client.get(redirectKey)) !== 'sent') {
                        isRedirectPending = true;
                        break;
                      }

                      if (!redirect.copy) isRedirected = true;
                      continue;
                    }

                    //
                    // Sent by outbound SMTP as this alias (the envelope
                    // sender, which bounces return to, and the From, see
                    // `getRedirectMessage`), on a domain with outbound SMTP
                    //
                    await Emails.queue({
                      info: {
                        message: await getRedirectMessage(
                          sieveRaw,
                          session.user.username
                        ),
                        envelope: {
                          from: session.user.username,
                          to: [redirect.address]
                        }
                      },
                      alias: { _id: session.user.alias_id },
                      domain: session.user.domain_id,
                      user: { id: session.user.alias_user_id },
                      is_bounce: false
                    });
                    // (if this fails it is sent again once the claim ends: a
                    // duplicate rather than a lost message)
                    await this.client
                      .set(redirectKey, 'sent', 'PX', ms('30d'))
                      .catch((err) => logger.fatal(err, { session }));
                    if (!redirect.copy) isRedirected = true;
                  } catch (err) {
                    // (it is redirected when the message is delivered again)
                    if (claimed)
                      this.client
                        .del(redirectKey)
                        .catch((err) => logger.fatal(err, { session }));
                    logger.error('sieve redirect failed', {
                      user: { id: session.user.alias_user_id },
                      domains: [
                        new mongoose.Types.ObjectId(session.user.domain_id)
                      ],
                      session,
                      ignore_hook: false,
                      err,
                      redirect
                    });
                  }
                }

                if (isRedirectPending)
                  throw new SMTPError(
                    `Delivery to ${session.user.username} is still in progress, please try again later`,
                    { responseCode: 421, ignore_hook: true }
                  );

                if (sieveResult.isKeptIfNotRedirected && !isRedirected)
                  sieveResult.deliveries = [
                    {
                      folder: 'INBOX',
                      flags: sieveResult.keepFlags || [],
                      create: false,
                      specialuse: null
                    }
                  ];

                // Handle vacation auto-reply (similar to on-data-mx.js sendVacationResponder)
                if (sieveResult.vacation) {
                  let claimedKey;
                  try {
                    const { vacation } = sieveResult;
                    //
                    // Vacation auto-replies (RFC 5230) are addressed to the human
                    // sender (From header), not the envelope return-path (MAIL FROM),
                    // which can be any address: the MX sends the From address it
                    // authenticated (see `isAuthenticatedSender`), and whether the
                    // message can get an auto-reply at all (the same rules as
                    // vacation responders, see `shouldSendVacationOrBounce`)
                    //
                    const vacationTo =
                      typeof payload.autoReplyTo === 'string'
                        ? payload.autoReplyTo
                        : '';

                    //
                    // Check cache if we've already sent this vacation reply
                    // (RFC 5230 section 4.2: a response is told apart by its
                    // :handle, or else by its :subject, :from, :mime and
                    // reason, as written before variables are expanded)
                    //
                    const vacationKey = `${
                      config.fingerprintPrefix
                    }:vacation:${revHash(
                      encoder.pack([
                        session.user.alias_id,
                        vacationTo,
                        vacation.handle ??
                          vacation.tracking ?? [
                            vacation.subject ?? null,
                            vacation.from ?? null,
                            Boolean(vacation.mime),
                            vacation.message ?? null
                          ]
                      ])
                    )}`;

                    const vacationCache = await this.client.get(vacationKey);
                    // (only for mail with the alias, or one of the script's
                    // `:addresses`, as a recipient in its headers, RFC 5230)
                    const isEligible =
                      payload.canAutoReply === true &&
                      vacationTo !== '' &&
                      [
                        session.user.username,
                        ...(Array.isArray(vacation.addresses)
                          ? vacation.addresses
                          : [])
                      ].some((address) => isAddressedTo(headers, address));
                    if (!isEligible) {
                      logger.debug('sieve vacation not sent', {
                        user: { id: session.user.alias_user_id },
                        ignore_hook: true
                      });
                    } else if (
                      !vacationCache &&
                      // (only a reply that would be sent counts)
                      !(await sieveIntegration.isVacationAllowed(
                        session.user.alias_id
                      ))
                    ) {
                      logger.warn('sieve vacation rate limited', {
                        user: { id: session.user.alias_user_id },
                        domains: [
                          new mongoose.Types.ObjectId(session.user.domain_id)
                        ],
                        session,
                        ignore_hook: false
                      });
                    } else if (
                      !vacationCache &&
                      // (auto-replies are capped per user and per recipient
                      // per day)
                      !(await reserveAutoReplyFor({
                        client: this.client,
                        userId: session.user.alias_user_id,
                        to: vacationTo
                      }))
                    ) {
                      logger.warn('sieve vacation daily limit reached', {
                        user: { id: session.user.alias_user_id },
                        ignore_hook: true
                      });
                    } else if (!vacationCache) {
                      //
                      // The period a sender gets one response in: :seconds
                      // (RFC 6131, at least a minute) or :days (RFC 5230
                      // section 4.1, at least 1), at most 31 days, and 7 days
                      // without either
                      //
                      const vacationTtlMs = Math.min(
                        ms('31d'),
                        Number.isFinite(vacation.seconds)
                          ? Math.max(60, vacation.seconds) * 1000
                          : Number.isFinite(vacation.days)
                          ? Math.max(1, vacation.days) * ms('1d')
                          : ms('7d')
                      );

                      // Set cache with calculated TTL to prevent duplicate replies
                      await this.client.set(
                        vacationKey,
                        true,
                        'PX',
                        vacationTtlMs
                      );
                      claimedKey = vacationKey;

                      // Create proper MIME message like on-data-mx.js
                      const rootNode = new MimeNode(
                        'text/plain; charset=utf-8'
                      );
                      rootNode.setHeader('To', vacationTo);
                      // (a :from of the alias, see getOwnFrom in sieve/integration.js)
                      rootNode.setHeader(
                        'From',
                        vacation.from || session.user.username
                      );

                      // RFC 5230 section 5.3
                      rootNode.setHeader(
                        'Subject',
                        typeof vacation.subject === 'string'
                          ? vacation.subject
                          : isSANB(headerSubject)
                          ? `Auto: ${headerSubject}`
                          : 'Automated reply'
                      );
                      // Gmail sets Precedence to "bulk" and X-Autoreply to "yes"
                      rootNode.setHeader('Precedence', 'bulk');
                      rootNode.setHeader('X-Autoreply', 'yes');
                      rootNode.setHeader('Auto-Submitted', 'auto-replied');

                      // Set In-Reply-To and References if original message had Message-ID
                      const messageId = headers
                        ? getHeaders(headers, 'message-id')
                        : '';
                      if (isSANB(messageId)) {
                        rootNode.setHeader('In-Reply-To', messageId);
                        rootNode.setHeader('References', messageId);
                      }

                      rootNode.setHeader(
                        'X-Report-Abuse-To',
                        config.abuseEmail
                      );
                      rootNode.setHeader('X-Report-Abuse', config.abuseEmail);
                      rootNode.setHeader('X-Complaints-To', config.abuseEmail);
                      rootNode.setHeader(
                        'X-Forward-Email-Website',
                        config.urls.web
                      );
                      rootNode.setHeader(
                        'X-Forward-Email-Version',
                        config.pkg.version
                      );
                      rootNode.setHeader(
                        'X-Forward-Email-Sender',
                        `rfc822; ${[
                          punycode.toASCII(session.user.username),
                          HOSTNAME,
                          IP_ADDRESS
                        ].join(', ')}`
                      );

                      let vacationMessage;
                      if (vacation.mime) {
                        //
                        // RFC 5230 section 4.4: the reason is a MIME entity,
                        // its headers (without 8bit text, section 5) taking
                        // the place of the Content- ones (and only those,
                        // see `parseMimeEntity`)
                        //
                        const entity = parseMimeEntity(vacation.message);
                        if (!/^[\t\r\n -~]*$/.test(entity.head))
                          throw new TypeError(
                            'Sieve vacation :mime headers must not have 8bit text'
                          );
                        vacationMessage = Buffer.concat([
                          Buffer.from(
                            rootNode
                              .buildHeaders()
                              .split(/\r\n(?![ \t])/)
                              .filter(
                                (field) =>
                                  !/^content-(type|transfer-encoding)\s*:/i.test(
                                    field
                                  )
                              )
                              .join('\r\n') + '\r\n'
                          ),
                          Buffer.from(
                            `${entity.headers
                              .map((field) => `${field}\r\n`)
                              .join('')}\r\n${entity.body}`
                          )
                        ]);
                      } else {
                        rootNode.setContent(vacation.message || '');
                        vacationMessage = rootNode.createReadStream();
                      }

                      // Queue the email using Emails.queue like on-data-mx.js
                      const vacationEmail = await Emails.queue({
                        info: {
                          message: vacationMessage,
                          envelope: {
                            from: punycode.toASCII(session.user.username),
                            to: [vacationTo]
                          }
                        },
                        user: { id: session.user.alias_user_id },
                        is_bounce: true
                      });
                      claimedKey = null;

                      logger.info('sieve vacation email created', {
                        session: createSession(vacationEmail),
                        user: vacationEmail.user,
                        email: vacationEmail._id,
                        domains: [vacationEmail.domain],
                        ignore_hook: false
                      });
                    }
                  } catch (err) {
                    // (nothing was sent: the next message is answered)
                    if (claimedKey)
                      this.client
                        .del(claimedKey)
                        .catch((err) => logger.fatal(err, { session }));
                    logger.error('sieve vacation reply failed', {
                      user: { id: session.user.alias_user_id },
                      domains: [
                        new mongoose.Types.ObjectId(session.user.domain_id)
                      ],
                      session,
                      ignore_hook: false,
                      err
                    });
                  }
                }

                // Nothing to store (discarded, or only redirected)
                // (it still counts against the sender: the message was
                // accepted, and the alias owner's script chose to drop it)
                if (sieveResult.deliveries.length === 0) {
                  logger.info('sieve message not stored', {
                    user: { id: session.user.alias_user_id },
                    domains: [
                      new mongoose.Types.ObjectId(session.user.domain_id)
                    ],
                    session,
                    ignore_hook: false,
                    alias: session.user.username,
                    sender: payload.sender
                  });
                  return;
                }

                //
                // fileinto :specialuse (RFC 8579 section 4): the mailbox with
                // that special-use, the one named if it has it; while the
                // database is not open, the mailbox Forward Email creates with
                // it, and the one named for any other (each mailbox once)
                //
                const mailboxes = sieveResult.deliveries.some(
                  (delivery) => delivery.specialuse
                )
                  ? await getSieveMailboxes()
                  : null;
                const deliveries = new Map();
                for (const delivery of sieveResult.deliveries) {
                  if (delivery.specialuse) {
                    const found = mailboxes
                      ? withSpecialUse(mailboxes, delivery.specialuse)
                          .map((m) => m.path)
                          .sort()
                      : [
                          Object.hasOwn(
                            SPECIAL_USE_PATHS,
                            delivery.specialuse.toLowerCase()
                          )
                            ? SPECIAL_USE_PATHS[
                                delivery.specialuse.toLowerCase()
                              ]
                            : null
                        ].filter(Boolean);
                    if (found.length > 0 && !found.includes(delivery.folder))
                      delivery.folder = found[0];
                  }

                  deliveries.set(delivery.folder, delivery);
                }

                sieveResult.deliveries = [...deliveries.values()];
              } catch (err) {
                // If Sieve processing fails, log and continue with default delivery
                if (err instanceof SMTPError) throw err; // Re-throw SMTP errors (reject)
                logger.error('sieve processing error', {
                  user: { id: session.user.alias_user_id },
                  domains: [
                    new mongoose.Types.ObjectId(session.user.domain_id)
                  ],
                  session,
                  ignore_hook: false,
                  err,
                  alias: session.user.username
                });
              }

              //
              // Use Sieve-determined folder and flags (the first mailbox; the
              // message is copied to the others once stored, see below).  A
              // keep comes first: when only one mailbox can be stored (the
              // alias's database is not open here), it is the INBOX the user
              // expects, as with fileinto :copy.
              //
              const [sieveDelivery, ...sieveCopies] =
                sieveResult.deliveries.length > 0
                  ? _.sortBy(sieveResult.deliveries, (delivery) =>
                      delivery.folder === 'INBOX' ? 0 : 1
                    )
                  : [{ folder: 'INBOX', flags: [], create: false }];
              //
              // Spam (Spam Scanner, out of monitor mode: the MX server
              // passes `isSpam`, see `imap()` in on-data-mx.js) is filed in
              // the spam folder instead of INBOX, unless a Sieve script chose
              // where it goes with keep or fileinto (a user's own rules win,
              // see `isFiled`): "Spam", or the mailbox's other \Junk
              // folder ("Junk" in older mailboxes, see `getJunkMailbox`),
              // created as "Spam" if the user deleted it, as a Sieve
              // `fileinto` creates its folder (also when it is stored for
              // later in the temporary mailbox, see
              // `helpers/sync-temporary-mailbox.js`)
              //
              const isSpamFolder =
                payload.isSpam === true &&
                !sieveResult.isFiled &&
                sieveDelivery.folder === 'INBOX';
              const targetFolder = isSpamFolder
                ? 'Spam'
                : sieveDelivery.folder || 'INBOX';
              const targetFlags = sieveDelivery.flags || [];
              const createFolder =
                isSpamFolder || sieveDelivery.create || false;

              // Use modified raw message if header changes were applied (editheader extension)
              // NOTE: use a per-alias copy so encryption (S/MIME, PGP) below
              // does not mutate the shared payload.raw across concurrent aliases
              let messageRaw = sieveResult.modifiedRaw
                ? Buffer.from(sieveResult.modifiedRaw)
                : Buffer.from(payload.raw);

              //
              // The message in each other mailbox of the script, once it is in
              // the first one (from the temporary mailbox when it is stored
              // there, see helpers/sync-temporary-mailbox.js)
              //
              const copies = sieveCopies.map(({ folder, flags }) => ({
                folder,
                flags
              }));
              const storeSieveCopies = () =>
                syncTemporaryMailbox.storeSieveCopies.call(
                  this,
                  {
                    user: { ...session.user },
                    db: session.db,
                    remoteAddress: payload.remoteAddress,
                    resolvedRootClientHostname:
                      payload.resolvedRootClientHostname,
                    resolvedClientHostname: payload.resolvedClientHostname,
                    allowlistValue: payload.allowlistValue,
                    selected: false
                  },
                  {
                    copies,
                    fingerprint,
                    date: _.isDate(payload.date)
                      ? payload.date
                      : new Date(payload.date),
                    raw: messageRaw
                  }
                );

              // NOTE: onAppend sends its own APN ping and newMessage
              // notification, so only the tmp storage path below notifies
              let appendedToMainDb = false;

              if (session.db) {
                try {
                  // since we use onAppend it re-uses addEntries
                  // which notifies all connected imap users via EXISTS
                  const [, appended] = await onAppendPromise.call(
                    this,
                    targetFolder,
                    targetFlags,
                    _.isDate(payload.date)
                      ? payload.date
                      : new Date(payload.date),
                    messageRaw,
                    {
                      user: {
                        ...session.user
                        // NOTE: we don't have the password since we're using in-memory mapping
                        // password: user.password
                      },
                      db: session.db,
                      remoteAddress: payload.remoteAddress,
                      resolvedRootClientHostname:
                        payload.resolvedRootClientHostname,
                      resolvedClientHostname: payload.resolvedClientHostname,
                      allowlistValue: payload.allowlistValue,

                      // don't emit wss.broadcast
                      selected: false,

                      // don't append duplicate messages
                      checkForExisting: true,

                      // don't retry so we can timely store to tmp storage instead
                      retries: 0,

                      // Sieve fileinto :create flag - auto-create folder if it doesn't exist
                      // (and the spam folder, see `isSpamFolder`)
                      createFolder
                    }
                  );
                  appendedToMainDb = true;
                  // (a message it already has, see `giveBack`)
                  if (appended?.existing) giveBack();
                  await storeSieveCopies();
                } catch (_err) {
                  // in order to ensure tmp write still occurs
                  // (the counters stay: it is stored there instead)
                  delete session.db;

                  const err = Array.isArray(_err) ? _err[0] : _err;
                  if (isRetryableError(err)) {
                    err.payload = _.omit(payload, 'raw');
                    logger.warn(err);
                  } else {
                    err.isCodeBug = true;
                    err.payload = _.omit(payload, 'raw');
                    logger.error(err);
                  }
                }
              }

              //
              // sqlite_auth_request disabled — auth is handled directly
              //
              const fallback = true;

              //
              // fallback to writing to temporary database storage
              // First re-check databaseMap in case an IMAP session opened
              // the DB between the initial check and now (avoids unnecessary
              // tmp DB writes and the sync-back overhead they cause).
              //
              if (fallback && !session.db) {
                // the direct append above is over: give its handle back
                if (borrowedDb) {
                  this.databaseMap.release(borrowedAliasId, borrowedDb);
                  borrowedDb = undefined;
                }

                const recheckDb =
                  !rekeying &&
                  this.databaseMap &&
                  this.databaseMap.get(session.user.alias_id);
                if (
                  recheckDb &&
                  recheckDb.open === true &&
                  this.databaseMap.acquire(session.user.alias_id, recheckDb)
                ) {
                  borrowedDb = recheckDb;
                  borrowedAliasId = session.user.alias_id;
                  session.db = recheckDb;
                  try {
                    const [, appended] = await onAppendPromise.call(
                      this,
                      targetFolder,
                      targetFlags,
                      _.isDate(payload.date)
                        ? payload.date
                        : new Date(payload.date),
                      messageRaw,
                      {
                        user: {
                          ...session.user
                        },
                        db: session.db,
                        remoteAddress: payload.remoteAddress,
                        resolvedRootClientHostname:
                          payload.resolvedRootClientHostname,
                        resolvedClientHostname: payload.resolvedClientHostname,
                        allowlistValue: payload.allowlistValue,
                        selected: false,
                        checkForExisting: true,
                        retries: 0,
                        createFolder
                      }
                    );
                    // Successfully wrote to main DB, skip tmp fallback
                    // (onAppend already sent APN + newMessage notification)
                    // (a message it already has, see `giveBack`)
                    if (appended?.existing) giveBack();
                    await storeSieveCopies();

                    // Release per-alias raw buffer for GC
                    messageRaw = null;

                    // process iMIP (calendar scheduling) if applicable
                    // Uses the pre-parsed result from before the pMap loop
                    if (parsedEmailForImip) {
                      try {
                        await checkAndProcessImipMessage(parsedEmailForImip, {
                          messageId: parsedEmailForImip.messageId,
                          fromEmail: payload.sender,
                          authenticatedFromEmail: payload.authenticatedFrom,
                          spfAlignedFromEmail: payload.spfAlignedFrom,
                          toEmail: session.user.username,
                          client: this.client,
                          remoteAddress: payload.remoteAddress
                        });
                      } catch (imipErr) {
                        logger.warn('iMIP processing failed', {
                          session,
                          error: imipErr.message,
                          sender: payload.sender,
                          recipient: session.user.username
                        });
                      }
                    }

                    return;
                  } catch (_err) {
                    // Failed to write to main DB, fall through to tmp
                    delete session.db;
                    const err = Array.isArray(_err) ? _err[0] : _err;
                    logger.warn(err);
                  }
                }

                let err;

                try {
                  // (opening the temporary mailbox is part of storing the
                  //  message: a message that cannot be stored because the
                  //  mailbox cannot be opened is given back as well)
                  const tmpDb = await getTemporaryDatabase.call(this, session);

                  // check if fingerprint exists
                  const count = await TemporaryMessages.countDocuments(
                    this,
                    {
                      user: session.user,
                      db: tmpDb
                    },
                    {
                      fingerprint
                    }
                  );

                  // if already existed then return early (see `giveBack`)
                  if (count > 0) {
                    giveBack();
                    return;
                  }

                  //
                  // note we don't need to do this logic above if a session was found in IMAP
                  // because the APPEND logic already has this built-in
                  //

                  // S/MIME encryption support
                  if (
                    session.user.alias_has_smime &&
                    session.user.alias_smime_certificate
                  ) {
                    try {
                      // NOTE: encryptMessageSMIME won't encrypt message if it already is
                      messageRaw = await encryptMessageSMIME(
                        session.user.alias_smime_certificate,
                        messageRaw
                      );
                      // unset smime_error_sent_at if it was a date and more than 1h ago
                      Aliases.findOneAndUpdate(
                        {
                          _id: new mongoose.Types.ObjectId(
                            session.user.alias_id
                          ),
                          domain: new mongoose.Types.ObjectId(
                            session.user.domain_id
                          ),
                          smime_error_sent_at: {
                            $exists: true,
                            $lte: dayjs().subtract(1, 'hour').toDate()
                          }
                        },
                        {
                          $unset: {
                            smime_error_sent_at: 1
                          }
                        }
                      )
                        .then()
                        .catch((err) => this.logger.fatal(err));
                    } catch (err) {
                      err.isCodeBug = true;
                      err.payload = _.omit(payload, 'raw');
                      logger.fatal(err);
                      if (!isCodeBug(err)) {
                        // email alias user (only once a day as a reminder) if it was not a code bug
                        const now = new Date();
                        Aliases.findOneAndUpdate(
                          {
                            $and: [
                              {
                                _id: new mongoose.Types.ObjectId(
                                  session.user.alias_id
                                ),
                                domain: new mongoose.Types.ObjectId(
                                  session.user.domain_id
                                )
                              },
                              {
                                $or: [
                                  {
                                    smime_error_sent_at: {
                                      $exists: false
                                    }
                                  },
                                  {
                                    smime_error_sent_at: {
                                      $lte: dayjs().subtract(1, 'day').toDate()
                                    }
                                  }
                                ]
                              }
                            ]
                          },
                          {
                            $set: {
                              smime_error_sent_at: now
                            }
                          }
                        )
                          .then((alias) => {
                            if (!alias) return;
                            // send email here and if error occurred then unset
                            email({
                              template: 'alert',
                              message: {
                                to: session.user.owner_full_email,
                                subject: i18n.translate(
                                  'SMIME_ENCRYPTION_ERROR',
                                  session.user.locale
                                )
                              },
                              locals: {
                                message: `<strong>${session.user.username}</strong> &ndash; ${err.message}`,
                                locale: session.user.locale
                              }
                            })
                              .then(() => {
                                Aliases.findOneAndUpdate(alias._id, {
                                  $set: {
                                    smime_error_sent_at: new Date()
                                  }
                                })
                                  .then()
                                  .catch((err) => this.logger.fatal(err));
                              })
                              .catch((err) => {
                                this.logger.fatal(err);
                                Aliases.findOneAndUpdate(
                                  {
                                    _id: new mongoose.Types.ObjectId(
                                      session.user.alias_id
                                    ),
                                    domain: new mongoose.Types.ObjectId(
                                      session.user.domain_id
                                    ),
                                    smime_error_sent_at: now
                                  },
                                  {
                                    $unset: {
                                      smime_error_sent_at: 1
                                    }
                                  }
                                ).catch((err) => this.logger.fatal(err));
                              });
                          })
                          .catch((err) => this.logger.fatal(err));
                      }
                    }
                  }

                  // PGP encryption support
                  if (
                    session.user.alias_has_pgp &&
                    session.user.alias_public_key
                  ) {
                    try {
                      // NOTE: encryptMessage won't encrypt message if it already is
                      messageRaw = await encryptMessage(
                        session.user.alias_public_key,
                        messageRaw
                      );

                      // Notify user once (30d Redis cache) if their RSA key is < 2048 bits during grace period
                      if (encryptMessage.isGracePeriod()) {
                        try {
                          const keyObj = await readKey({
                            armoredKey: session.user.alias_public_key,
                            config: { ignoreMalformedPackets: true }
                          });
                          const algo = keyObj.getAlgorithmInfo();
                          if (
                            algo.algorithm === 'rsaEncryptSign' &&
                            algo.bits < 2048
                          ) {
                            const cacheKey = `pgp_weak_key_notified:${session.user.alias_id}`;
                            const cached = await this.client.get(cacheKey);
                            if (!cached) {
                              await this.client.set(
                                cacheKey,
                                'true',
                                'PX',
                                ms('30d')
                              );
                              email({
                                template: 'alert',
                                message: {
                                  to: session.user.owner_full_email,
                                  subject: i18n.translate(
                                    'PGP_WEAK_KEY_WARNING',
                                    session.user.locale
                                  )
                                },
                                locals: {
                                  message: i18n.translate(
                                    'PGP_WEAK_KEY_MESSAGE',
                                    session.user.locale,
                                    session.user.username,
                                    encryptMessage.MIN_RSA_BITS_ENFORCEMENT_DATE.format(
                                      'MMMM D, YYYY'
                                    )
                                  ),
                                  locale: session.user.locale
                                }
                              }).catch((err) => this.logger.fatal(err));
                            }
                          }
                        } catch (err) {
                          logger.debug(err);
                        }
                      }

                      // unset pgp_error_sent_at if it was a date and more than 1h ago
                      Aliases.findOneAndUpdate(
                        {
                          _id: new mongoose.Types.ObjectId(
                            session.user.alias_id
                          ),
                          domain: new mongoose.Types.ObjectId(
                            session.user.domain_id
                          ),
                          pgp_error_sent_at: {
                            $exists: true,
                            $lte: dayjs().subtract(1, 'hour').toDate()
                          }
                        },
                        {
                          $unset: {
                            pgp_error_sent_at: 1
                          }
                        }
                      )
                        .then()
                        .catch((err) => this.logger.fatal(err));
                    } catch (err) {
                      err.isCodeBug = true;
                      err.payload = _.omit(payload, 'raw');
                      logger.fatal(err);
                      if (!isCodeBug(err)) {
                        // email alias user (only once a day as a reminder) if it was not a code bug
                        const now = new Date();
                        Aliases.findOneAndUpdate(
                          {
                            $and: [
                              {
                                _id: new mongoose.Types.ObjectId(
                                  session.user.alias_id
                                ),
                                domain: new mongoose.Types.ObjectId(
                                  session.user.domain_id
                                )
                              },
                              {
                                $or: [
                                  {
                                    pgp_error_sent_at: {
                                      $exists: false
                                    }
                                  },
                                  {
                                    pgp_error_sent_at: {
                                      $lte: dayjs().subtract(1, 'day').toDate()
                                    }
                                  }
                                ]
                              }
                            ]
                          },
                          {
                            $set: {
                              pgp_error_sent_at: now
                            }
                          }
                        )
                          .then((alias) => {
                            if (!alias) return;
                            // send email here and if error occurred then unset
                            email({
                              template: 'alert',
                              message: {
                                to: session.user.owner_full_email,
                                // cc: config.alertsEmail,
                                subject: i18n.translate(
                                  'PGP_ENCRYPTION_ERROR',
                                  session.user.locale
                                )
                              },
                              locals: {
                                message: `<strong>${session.user.username}</strong> &ndash; ${err.message}`,
                                // message: `<pre><code>${encode(safeStringify(
                                //   parseErr(err),
                                //   null,
                                //   2
                                // ))}</code></pre>`,
                                locale: session.user.locale
                              }
                            })
                              .then(() => {
                                Aliases.findOneAndUpdate(alias._id, {
                                  $set: {
                                    pgp_error_sent_at: new Date()
                                  }
                                })
                                  .then()
                                  .catch((err) => this.logger.fatal(err));
                              })
                              .catch((err) => {
                                this.logger.fatal(err);
                                Aliases.findOneAndUpdate(
                                  {
                                    _id: new mongoose.Types.ObjectId(
                                      session.user.alias_id
                                    ),
                                    domain: new mongoose.Types.ObjectId(
                                      session.user.domain_id
                                    ),
                                    pgp_error_sent_at: now
                                  },
                                  {
                                    $unset: {
                                      pgp_error_sent_at: 1
                                    }
                                  }
                                ).catch((err) => this.logger.fatal(err));
                              });
                          })
                          .catch((err) => this.logger.fatal(err));
                      }
                    }
                  }

                  // store temp message with Sieve-determined folder and flags
                  await TemporaryMessages.create({
                    instance: this,
                    session: { user: session.user, db: tmpDb },
                    fingerprint,
                    date: _.isDate(payload.date)
                      ? payload.date
                      : new Date(payload.date),
                    raw: messageRaw,
                    remoteAddress: payload.remoteAddress,
                    // Sieve filtering results
                    mailbox: targetFolder,
                    flags: targetFlags,
                    ...(copies.length > 0 ? { copies } : {})
                  });

                  // update storage after temporary message created
                  try {
                    await updateStorageUsed(alias.id, this.client);
                  } catch (err) {
                    err.isCodeBug = true;
                    err.payload = _.omit(payload, 'raw');
                    logger.fatal(err);
                  }
                } catch (_err) {
                  err = _err;
                  err.isCodeBug = true;
                  err.payload = _.omit(payload, 'raw');
                  logger.fatal(err);
                }

                // NOTE: tmpDb lifecycle managed by temporaryDatabaseMap LRU

                if (err) throw err;
              }

              // only notify when the message went to tmp storage
              // (onAppend already notified for main DB writes above)
              if (!appendedToMainDb) {
                // send user push notification
                sendApn(this.client, alias.id, targetFolder || 'INBOX')
                  .then()
                  .catch((err) =>
                    logger.fatal(err, { session, resolver: this.resolver })
                  );

                // send websocket push notification
                // NOTE: do not include full eml here — it can be up to 50 MB,
                // which doubles memory (Buffer→String copy) and bloats Redis pub/sub.
                // Clients should fetch the message on demand via IMAP/API.
                sendNotification(this.client, alias.id, 'newMessage', {
                  mailbox: targetFolder || 'INBOX',
                  message: {
                    from: headerFrom,
                    subject: headerSubject,
                    folder_path: targetFolder || 'INBOX',
                    flags: targetFlags || [],
                    // (the labels the message gets once it is in the mailbox)
                    labels: deriveLabelsFromFlags(targetFlags || []),
                    is_unread: !(targetFlags || []).includes('\\Seen'),
                    is_flagged: (targetFlags || []).includes('\\Flagged'),
                    is_deleted: (targetFlags || []).includes('\\Deleted'),
                    is_draft: (targetFlags || []).includes('\\Draft'),
                    is_encrypted: false,
                    object: 'message'
                  }
                });

                //
                // ask an IMAP server with a session for this alias to sync the
                // temporary mailbox now (this process has no password to do
                // it), so clients in IDLE get EXISTS right away instead of on
                // their next login (see `sqlite_sync_request` in imap-server)
                //
                this.client
                  .publish('sqlite_sync_request', alias.id)
                  .catch((err) =>
                    logger.fatal(err, { session, resolver: this.resolver })
                  );
              }

              // Release per-alias raw buffer for GC (iMIP below uses payload.raw)
              messageRaw = null;

              //
              // Process iMIP messages (calendar scheduling via email)
              // Handles all iTIP methods: REPLY, REQUEST, CANCEL, ADD, REFRESH, COUNTER, DECLINECOUNTER
              //
              // SECURITY: DKIM/DMARC already validated by MX server (is-authenticated-message.js)
              // Additional checks: sender/attendee match and rate limiting
              //
              // Uses the pre-parsed result from before the pMap loop
              if (parsedEmailForImip) {
                try {
                  // Try the comprehensive handler first (handles all methods)
                  const imipResult = await checkAndProcessImipMessage(
                    parsedEmailForImip,
                    {
                      messageId: parsedEmailForImip.messageId,
                      fromEmail: payload.sender,
                      authenticatedFromEmail: payload.authenticatedFrom,
                      spfAlignedFromEmail: payload.spfAlignedFrom,
                      toEmail: session.user.username,
                      client: this.client,
                      remoteAddress: payload.remoteAddress
                    }
                  );

                  if (imipResult && imipResult.processed) {
                    //
                    // Invalidate the CalDAV negative-cache so the next
                    // CalDAV sync request processes this invite immediately
                    // rather than waiting for the 30 s TTL to expire.
                    //
                    // RFC 6638 §3.2: the server MUST deliver scheduling
                    // messages to the attendee's scheduling inbox promptly.
                    // A stale negative-cache entry would suppress delivery
                    // for up to 30 s after the message arrives.
                    //
                    if (this.client && session.user && session.user.alias_id) {
                      this.client
                        .del(`caldav_inv_empty:${session.user.alias_id}`)
                        .catch((delErr) => {
                          logger.warn(
                            'Failed to invalidate CalDAV invite cache after iMIP store',
                            { error: delErr.message }
                          );
                        });
                    }

                    logger.info('Processed iMIP message from incoming email', {
                      session,
                      user: { id: session.user.alias_user_id },
                      domains: [
                        new mongoose.Types.ObjectId(session.user.domain_id)
                      ],
                      method: imipResult.method,
                      inviteId: imipResult.invite?._id,
                      eventUid: imipResult.imipData?.uid,
                      attendeeEmail: imipResult.imipData?.attendeeEmail,
                      partstat: imipResult.imipData?.partstat,
                      toEmail: session.user.username
                    });
                  } else if (imipResult && imipResult.rejected) {
                    // Log security rejections for audit trail
                    logger.warn('iMIP message rejected for security reasons', {
                      session,
                      user: { id: session.user.alias_user_id },
                      domains: [
                        new mongoose.Types.ObjectId(session.user.domain_id)
                      ],
                      method: imipResult.method,
                      code: imipResult.code,
                      reason: imipResult.reason,
                      eventUid: imipResult.imipData?.uid,
                      attendeeEmail: imipResult.imipData?.attendeeEmail,
                      sender: payload.sender,
                      recipient: session.user.username,
                      remoteAddress: payload.remoteAddress
                    });
                  }
                } catch (imipErr) {
                  // Don't fail message delivery if iMIP processing fails
                  logger.warn('iMIP processing failed', {
                    session,
                    user: { id: session.user.alias_user_id },
                    domains: [
                      new mongoose.Types.ObjectId(session.user.domain_id)
                    ],
                    error: imipErr.message,
                    sender: payload.sender,
                    recipient: session.user.username
                  });
                }
              }
            } catch (err) {
              // (it was not stored, unless the sender went over its own limit)
              if (err.mailboxIssue !== 'sender_rate_limit') giveBack();
              err.payload = _.omit(payload, 'raw');
              err.isCodeBug = isCodeBug(err);
              logger.error(err);
              errors[`${obj.address}`] = JSON.parse(
                safeStringify(parseErr(err))
              );
            } finally {
              if (borrowedDb)
                this.databaseMap.release(borrowedAliasId, borrowedDb);
            }
          },
          { concurrency }
        );

        response = {
          id: payload.id,
          data: errors
        };

        break;
      }

      // initial db setup for readonly imap servers
      case 'setup': {
        //
        // NOTE: this ensures we have enough space to
        //       add the new user to the storage location
        //

        // check how much space is remaining on storage location
        const storagePath = getPathToDatabase({
          id: payload.session.user.alias_id,
          storage_location: payload.session.user.storage_location
        });

        const maxQuotaPerAlias = await Domains.getMaxQuota(
          payload.session.user.domain_id,
          payload.session.user.alias_id
        );

        // slight overhead for backups
        const spaceRequired = maxQuotaPerAlias * 2;

        // Use cached disk space check (10s TTL) to avoid repeated
        // statvfs syscalls for aliases on the same storage volume.
        let diskSpace = getCachedDiskSpace(
          storagePath,
          payload.session.user.storage_location
        );
        if (!diskSpace) {
          diskSpace = await checkDiskSpace(storagePath);
          setCachedDiskSpace(payload.session.user.storage_location, diskSpace);
        }

        if (diskSpace.free < spaceRequired)
          throw new TypeError(
            `Needed ${bytes(spaceRequired)} but only ${bytes(
              diskSpace.free
            )} was available`
          );

        // TODO: this should not fix database
        db = await getDatabase(
          this,
          // alias
          {
            id: payload.session.user.alias_id,
            storage_location: payload.session.user.storage_location
          },
          payload.session
        );

        response = {
          id: payload.id,
          data: true
        };

        // update storage
        try {
          await updateStorageUsed(payload.session.user.alias_id, this.client);
        } catch (err) {
          logger.fatal(err, { payload });
        }

        break;
      }

      // NOTE: vacuum is now handled automatically in get-database.js
      // via VACUUM INTO + atomic rename. This case is kept for
      // backward compatibility but is effectively a no-op.
      case 'vacuum': {
        response = {
          id: payload.id,
          data: true
        };
        break;
      }

      // updates storage_used for a specific alias by its id
      case 'size': {
        if (!isSANB(payload.alias_id))
          throw new TypeError('Payload alias ID missing');

        const size = await updateStorageUsed(payload.alias_id, this.client);
        response = {
          id: payload.id,
          data: size
        };
        break;
      }

      case 'stmt': {
        // payload = {
        //   ...,
        //   stmt: [
        //     [
        //       'prepare',
        //       sql.query
        //     ],
        //     [
        //       'run',
        //       sql.values
        //     ]
        //   ]
        // }
        if (!_.isArray(payload.stmt))
          throw new TypeError('Payload statement missing');
        if (payload.stmt.length === 0)
          throw new TypeError('Payload statement must have at least one key');

        //
        // in case recursivelyParsed converted this, we should stringify it
        // (e.g. dates get converted and we need them as strings for SQLite insertion)
        //
        // NOTE: we could also exclude keys (e.g. "stmt" in an arg to recursively parse)
        //
        payload.stmt = JSON.parse(
          typeof payload.stmt === 'string'
            ? payload.stmt
            : JSON.stringify(payload.stmt)
        );

        // Detect pattern: ['prepare', 'select * from "Attachments" where "hash" = $p1'],
        //                 ['get', { p1: <hash> }]
        //
        const aliasId = payload.session.user.alias_id;
        let stmt;
        let stmtSql;
        let data;

        {
          const t0 = debugTimers ? Date.now() : 0;
          db = await getDatabase(
            this,
            // alias
            {
              id: aliasId,
              storage_location: payload.session.user.storage_location
            },
            payload.session
          );
          if (debugTimers) {
            console.log('parsePayload getDatabase (stmt)', {
              duration_ms: Date.now() - t0,
              alias_id: aliasId
            });
          }
        }

        for (const op of payload.stmt) {
          // `op` must be an array with two keys
          if (!_.isArray(op)) throw new TypeError('Op must be an array');
          if (typeof op[0] !== 'string' || !STATEMENT_OPERATIONS.has(op[0]))
            throw new TypeError('Op must have valid function');
          switch (op[0]) {
            case 'prepare': {
              if (
                typeof op[1] !== 'string' ||
                FILE_STATEMENTS.test(statementStart(op[1]))
              )
                throw new TypeError('Statement not allowed');
              stmt = db.prepare(op[1]);
              stmtSql = op[1];
              break;
            }

            case 'pluck': {
              if (!stmt) throw new TypeError('Statement not prepared');
              stmt.pluck(op[1] !== false);
              break;
            }

            case 'run':
            case 'get':
            case 'all': {
              if (!stmt) throw new TypeError('Statement not prepared');
              // Convert Uint8Array values to Buffer for SQLite binding
              // (msgpackr deserializes Buffers as Uint8Array over WebSocket)
              let values = op[1];
              if (
                values &&
                typeof values === 'object' &&
                !Array.isArray(values)
              ) {
                values = {};
                for (const key of Object.keys(op[1])) {
                  const val = op[1][key];
                  // Check for Uint8Array (but not Buffer) or ArrayBuffer
                  if (
                    (val instanceof Uint8Array && !Buffer.isBuffer(val)) ||
                    val instanceof ArrayBuffer
                  ) {
                    values[key] = Buffer.from(val);
                  } else if (
                    val &&
                    typeof val === 'object' &&
                    val.type === 'Buffer' &&
                    Array.isArray(val.data)
                  ) {
                    // Handle serialized Buffer objects {type: 'Buffer', data: [...]}
                    values[key] = Buffer.from(val.data);
                  } else {
                    values[key] = val;
                  }
                }
              }

              // no-op unless SQLITE_STMT_TIMERS=true (start() returns 0)
              const stmtStarted = stmtTimers.start();
              data = stmt[op[0]](values);
              stmtTimers.record({
                started: stmtStarted,
                sql: stmtSql,
                op: op[0],
                data,
                aliasId
              });

              break;
            }

            default: {
              throw new TypeError('Unknown operation');
            }
          }
        }

        response = {
          id: payload.id,
          data: typeof data === 'undefined' ? null : data
        };

        break;
      }

      //
      // NOTE: rekeying is not supported in WAL mode
      //       <https://github.com/m4heshd/better-sqlite3-multiple-ciphers/issues/64>
      //       e.g. this results in "SqliteError: SQL logic error"
      //       `db.rekey(Buffer.from(decrypt(payload.new_password)));`
      //       `db.pragma(`rekey="${decrypt(payload.new_password)}"`);`
      //
      case 'rekey': {
        // Do not accept new rekey jobs if the sqlite-server is shutting down
        if (this.isClosing) throw new ServerShutdownError();

        // leverages `payload.new_password` to rekey existing
        if (!isSANB(payload.new_password))
          throw new TypeError('New password missing');

        // the operation ID names files on disk (the rekeyed copy)
        if (
          payload.rekey_id !== undefined &&
          !REKEY_ID_REGEX.test(payload.rekey_id)
        )
          throw new TypeError('Payload rekey ID invalid');

        // check how much space is remaining on storage location
        const storagePath = getPathToDatabase({
          id: payload.session.user.alias_id,
          storage_location: payload.session.user.storage_location
        });

        //
        // The volume must hold the copy of the mailbox and its VACUUM (the
        // worker checks again right before it starts, see
        // helpers/rekey-disk-space.js)
        //
        await assertRekeyDiskSpace(storagePath);

        // only allow one reset/rekey at a time (atomic: two requests that
        // race each other cannot both pass a check-then-set)
        const rekeyCheckAcquired = await this.client.set(
          `reset_check:${payload.session.user.alias_id}`,
          true,
          'PX',
          ms('30s'),
          'NX'
        );

        if (!rekeyCheckAcquired) {
          const err = Boom.clientTimeout(
            i18n.translateError('RATE_LIMITED', payload.session.user.locale)
          );
          err.ignoreHook = true;
          throw err;
        }

        //
        // Enqueue to Redis List (persistent queue) instead of Pub/Sub.
        // This guarantees the job survives restarts/deploys — unlike Pub/Sub
        // which is fire-and-forget and loses messages when no subscriber
        // is listening.
        //
        await this.client.rpush(
          `rekey_queue:${config.env}`,
          safeStringify(payload)
        );

        response = {
          id: payload.id,
          data: true
        };

        this.client.publish('sqlite_auth_reset', payload.session.user.alias_id);

        break;
      }

      case 'reset': {
        // do not start a file swap on a server that is shutting down
        if (this.isClosing) throw new ServerShutdownError();

        // the operation ID names files on disk (the fresh mailbox)
        if (
          payload.rekey_id !== undefined &&
          !REKEY_ID_REGEX.test(payload.rekey_id)
        )
          throw new TypeError('Payload rekey ID invalid');

        // a rotation in progress must be this reset's own
        await assertResetAllowed(
          this.client,
          payload.session.user.alias_id,
          payload.rekey_id
        );

        // only allow one reset/rekey at a time (atomic, see `rekey`)
        const resetCheckAcquired = await this.client.set(
          `reset_check:${payload.session.user.alias_id}`,
          true,
          'PX',
          ms('30s'),
          'NX'
        );

        if (!resetCheckAcquired) {
          const err = Boom.clientTimeout(
            i18n.translateError('RATE_LIMITED', payload.session.user.locale)
          );
          err.ignoreHook = true;
          throw err;
        }

        try {
          // check how much space is remaining on storage location
          const storagePath = getPathToDatabase({
            id: payload.session.user.alias_id,
            storage_location: payload.session.user.storage_location
          });

          //
          // A reset builds a fresh (empty) mailbox next to the live one, so
          // the volume only needs the floor of free space kept for
          // rotations (see helpers/rekey-disk-space.js)
          //
          if (config.env !== 'development')
            await assertRekeyDiskSpace(storagePath, { mailboxSize: 0 });

          //
          // Replace the live mailbox with a fresh one encrypted with the
          // new password (see helpers/reset-mailbox.js): built next to the
          // live file, swapped in under the same locks and exclusivity
          // proof as a rekey, with the swap recorded on the rotation so
          // that a process that dies at any point leaves a state recovery
          // can settle.
          //
          await resetMailbox({
            client: this.client,
            storagePath,
            session: payload.session,
            rekeyId: payload.rekey_id,
            databaseMap: this.databaseMap,
            isCancelled: () => Boolean(this.isClosing)
          });

          // the fresh mailbox gets its schema, folders, etc. on the open below
          await Promise.all([
            this.client.del(`refresh_check:${payload.session.user.alias_id}`),
            this.client.del(`migrate_check:${payload.session.user.alias_id}`),
            this.client.del(`folder_check:${payload.session.user.alias_id}`),
            this.client.del(`trash_check:${payload.session.user.alias_id}`)
          ]);

          //
          // The mailbox now uses the new password (verified before it was
          // swapped in): settle the rotation right away -- keep the new
          // tokens, re-enable authentication, release the rekey lock.  The
          // schema below is created on this open or on the owner's first
          // login, whichever comes first, so a hiccup there can never lock
          // the owner out.  A rotation that was settled by someone else in
          // the meantime is left alone; the controller reads the outcome
          // from MongoDB.
          //
          if (payload.rekey_id) {
            const finalized = await finalizeRekey(
              this.client,
              payload.session.user.alias_id,
              {
                filter: { rekey_id: payload.rekey_id },
                rekeyId: payload.rekey_id
              }
            );
            if (!finalized)
              logger.warn('Mailbox reset finalized by another process', {
                alias_id: payload.session.user.alias_id,
                rekey_id: payload.rekey_id
              });
          }

          // (handles were evicted fleet-wide by the swap; a safeguard)
          if (
            this?.databaseMap &&
            typeof this.databaseMap.evictAndClose === 'function'
          )
            this.databaseMap.evictAndClose(payload.session.user.alias_id);

          // TODO: don't allow getDatabase to perform a reset here
          db = await getDatabase(
            this,
            // alias
            {
              id: payload.session.user.alias_id,
              storage_location: payload.session.user.storage_location
            },
            payload.session
          );

          //
          // Integrity check of the initialized mailbox (the fresh file was
          // already verified before it was swapped in)
          //
          try {
            const integrityResult = db.pragma('integrity_check', {
              simple: true
            });
            if (integrityResult !== 'ok') {
              throw new TypeError(
                `Integrity check failed after database reset: ${integrityResult}`
              );
            }
          } catch (integrityErr) {
            integrityErr.isCodeBug = true;
            logger.fatal(integrityErr, { payload });
            throw integrityErr;
          }

          // update storage
          try {
            await updateStorageUsed(payload.session.user.alias_id, this.client);
          } catch (err) {
            logger.fatal(err, { payload });
          }
        } finally {
          // the reset is over (either way): the owner may try again at once
          await this.client
            .del(`reset_check:${payload.session.user.alias_id}`)
            .catch((err) => logger.debug(err));
        }

        response = {
          id: payload.id,
          data: true
        };

        this.client.publish('sqlite_auth_reset', payload.session.user.alias_id);
        break;
      }

      case 'backup': {
        if (!_.isDate(new Date(payload.backup_at)))
          throw new TypeError('Backup at invalid date');
        if (
          !isSANB(payload.format) ||
          !['eml', 'mbox', 'sqlite'].includes(payload.format)
        ) {
          payload.format = 'sqlite'; // default
        }

        const key = `backup_check:${payload.session.user.alias_id}`;

        // only allow one backup every 30m (even if err/restart/shutdown)
        // (claimed in one step, so two requests at once cannot both run)
        const claimed = await this.client.set(key, true, 'PX', ms('30m'), 'NX');

        if (!claimed) {
          const err = Boom.clientTimeout(
            i18n.translateError(
              'BACKUP_IN_PROGRESS',
              payload.session.user.locale
            )
          );
          err.ignoreHook = true;
          throw err;
        }

        try {
          // check when we actually did the last user backup
          const alias = await Aliases.findById(payload.session.user.alias_id)
            .lean()
            .exec();
          if (!alias) throw new TypeError('Alias does not exist');

          let runBackup = true;

          if (
            // if it was not requested by a user for download
            !payload.email &&
            // and if it's less than 24h ago then we should not do another backup
            _.isDate(alias.imap_backup_at) &&
            new Date(alias.imap_backup_at).getTime() >
              dayjs().subtract(1, 'day').toDate().getTime()
          )
            runBackup = false;

          if (!runBackup) {
            const err = Boom.clientTimeout(
              i18n.translateError(
                'BACKUP_IN_PROGRESS',
                payload.session.user.locale
              )
            );
            err.ignoreHook = true;
            throw err;
          }

          // publish to dedicated sqlite-worker process via Redis Pub/Sub
          this.client.publish(
            `sqlite_backup_queue:${config.env}`,
            safeStringify(payload)
          );

          response = {
            id: payload.id,
            data: true
          };
        } catch (err) {
          // purge cache in case of an error
          await this.client.del(key);
          throw err;
        }

        break;
      }

      //
      // copy the mailbox of an alias to its clone, which the sqlite-worker
      // does (see `clone` in helpers/worker.js and
      // app/controllers/web/my-account/clone-alias.js)
      //
      case 'clone': {
        if (
          !mongoose.isObjectIdOrHexString(payload.clone_alias_id) ||
          String(payload.clone_alias_id) ===
            String(payload.session.user.alias_id)
        )
          throw new TypeError('Payload clone alias ID invalid');

        if (!isSANB(payload.clone_username))
          throw new TypeError('Payload clone username missing');

        if (!mongoose.isObjectIdOrHexString(payload.session.user.domain_id))
          throw new TypeError('Payload domain ID invalid');

        const storagePath = getPathToDatabase({
          id: payload.session.user.alias_id,
          storage_location: payload.session.user.storage_location
        });

        // an alias that was never signed in to has no mailbox to copy yet
        let stats;
        try {
          stats = await fs.promises.stat(storagePath);
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }

        if (!stats || !stats.isFile() || stats.size === 0) {
          response = {
            id: payload.id,
            data: false
          };
          break;
        }

        // (the volume must hold the copy, see helpers/rekey-disk-space.js)
        await assertRekeyDiskSpace(storagePath);

        //
        // one clone at a time on a domain, so the storage left for the copy
        // is checked below while no other clone of the domain is waiting to
        // take it (released by the worker once the copy counts toward the
        // domain's storage, and the worker checks again before copying, see
        // `clone` in helpers/worker.js)
        //
        const key = `clone_check:${payload.session.user.domain_id}`;
        const claimed = await this.client.set(
          key,
          payload.clone_alias_id,
          'PX',
          ms('1h'),
          'NX'
        );

        if (!claimed) {
          const err = Boom.clientTimeout(
            i18n.translateError(
              'ALIAS_CLONE_IN_PROGRESS',
              payload.session.user.locale
            )
          );
          err.ignoreHook = true;
          throw err;
        }

        try {
          // (the domain must have room for the copy, see helpers/get-clone-quota.js)
          const { size, left, hasRoom } = await getCloneQuota(
            payload.session.user.alias_id,
            payload.clone_alias_id,
            payload.session.user.domain_id,
            payload.session.user.locale
          );
          if (!hasRoom) {
            const err = Boom.badRequest(
              i18n.translateError(
                'ALIAS_CLONE_QUOTA_EXCEEDED',
                payload.session.user.locale,
                bytes(size),
                bytes(left)
              )
            );
            err.ignoreHook = true;
            throw err;
          }

          //
          // messages that arrived while the mailbox was busy are moved into
          // it first, so the copy has them too (a failure only leaves them
          // for the original, as always)
          //
          try {
            await syncTemporaryMailbox.call(this, payload.session);
          } catch (err) {
            logger.warn(err, { payload: _.omit(payload, 'session') });
          }

          // (it waits there for the worker, see helpers/clone-queue.js)
          await enqueueCloneJob(this.client, safeStringify(payload));
        } catch (err) {
          await this.client.del(key);
          throw err;
        }

        response = {
          id: payload.id,
          data: true
        };
        break;
      }

      default: {
        throw new TypeError('Action not yet configured');
      }
    }

    // NOTE: per-query checkpointing removed to prevent SQLITE_BUSY_SNAPSHOT.
    // SQLite auto-checkpoints at wal_autocheckpoint (default 1000 pages).

    if (db && !this?.databaseMap) await closeDatabase(db);

    // Slow request warning (always on, not gated by SQLITE_DEBUG_TIMERS)
    const elapsed = Date.now() - now;
    if (elapsed > 1000) {
      console.warn(
        '[SLOW_REQUEST] pid=%d action=%s alias=%s domain=%s duration=%dms%s',
        process.pid,
        payload?.action,
        payload?.session?.user?.alias_name,
        payload?.session?.user?.domain_name,
        elapsed,
        // " db_ms=… stmt_ms=… other_ms=…" with SQLITE_STMT_TIMERS=true
        stmtTimers.summarize(elapsed)
      );
    }

    if (!ws) return response.data;

    // Guard against sending to a closed WebSocket
    // (e.g. client disconnected during a long-running operation)
    if (ws.readyState !== 1) return;

    ws.send(encoder.pack(response));
  } catch (_err) {
    // since we use multiArgs from pify
    // if a promise that was wrapped with multiArgs: true
    // throws, then the error will be an array so we need to get first key
    let err = _err;
    if (Array.isArray(err)) err = _err[0];

    err.payload = _.omit(payload, 'raw');

    // TODO: we can't do this because of object circular reference
    // delete err.payload.user.password (safeguard)
    // if (err?.payload?.session?.user?.password)
    //   delete err.payload.session.user.password;

    // skip logging for expected/transient errors (e.g. backup queue full)
    if (!err.ignoreHook) {
      // at least early on we should get errors in advance
      console.error(
        '[ERROR:parse-payload]',
        JSON.stringify({
          errName: err?.name,
          errMessage: err?.message?.slice(0, 500),
          errCode: err?.code,
          action: payload?.action,
          aliasId: payload?.session?.user?.alias_id,
          aliasName: payload?.session?.user?.alias_name,
          domainName: payload?.session?.user?.domain_name,
          storageLocation: payload?.session?.user?.storage_location,
          payloadId: payload?.id
        })
      );
      // (the payload without `raw`, see above: a failed APPEND of a large
      //  message must not make the logger copy the message byte by byte)
      logger.fatal(err, { payload: err.payload });
    }

    if (db && !this?.databaseMap) await closeDatabase(db);

    if (!ws || typeof ws.send !== 'function' || ws.readyState !== 1) throw err;

    if (_.isPlainObject(payload) && isSANB(payload.id)) {
      ws.send(
        encoder.pack({
          id: payload.id,
          // err: parseErr(err), // NOTE: results in RangeError: Maximum call stack size exceeded
          // err, // NOTE: we haven't tried this yet but still it could have a circular reference
          err: JSON.parse(safeStringify(parseErr(err)))
        })
      );
    }
  } finally {
    //
    // Release the database reference acquired by getDatabase().
    // This allows LRU eviction/sweep to close the handle once
    // no in-flight requests are using it.
    //
    if (
      this?.databaseMap &&
      this.databaseMap.release &&
      payload?.session?.user?.alias_id &&
      Array.isArray(payload.session.dbAcquired)
    ) {
      // release exactly the handles this request acquired (see getDatabase)
      for (const db of payload.session.dbAcquired)
        this.databaseMap.release(payload.session.user.alias_id, db);
      payload.session.dbAcquired = [];
    }

    //
    // Explicit GC hint: null out large objects so V8 can reclaim memory
    // sooner rather than waiting for the closure scope to be collected.
    //
    if (payload) {
      payload.raw = null;
      payload.aliases = null;
    }

    response = null;
    payload = null;
  }
}

// exposed for the eviction subscriber (sqlite-server.js) and for tests
parsePayload.forgetRekeyState = forgetRekeyState;
parsePayload.isAliasRekeying = isAliasRekeying;

module.exports = parsePayload;
