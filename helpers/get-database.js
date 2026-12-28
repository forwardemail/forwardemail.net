/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const process = require('node:process');
const fs = require('node:fs');
const os = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');

const Database = require('better-sqlite3-multiple-ciphers');
const dayjs = require('dayjs-with-plugins');
const isSANB = require('is-string-and-not-blank');
const mongoose = require('mongoose');
const ms = require('ms');
const pMapSeries = require('p-map-series');
const pRetry = require('p-retry');
const parseErr = require('parse-err');
const safeStringify = require('fast-safe-stringify');
const { encode } = require('html-entities');
const { boolean } = require('boolean');
const { Builder } = require('#helpers/json-sql');

const AddressBooks = require('#models/address-books');
const Aliases = require('#models/aliases');
const Attachments = require('#models/attachments');
const CalendarEvents = require('#models/calendar-events');
const Calendars = require('#models/calendars');
const Contacts = require('#models/contacts');
const Domains = require('#models/domains');
const Mailboxes = require('#models/mailboxes');
const Messages = require('#models/messages');
const ServerShutdownError = require('#helpers/server-shutdown-error');
const Threads = require('#models/threads');
const config = require('#config');
const email = require('#helpers/email');
const ensureDefaultMailboxes = require('#helpers/ensure-default-mailboxes');
const getAttachments = require('#helpers/get-attachments');
const env = require('#config/env');
const getPathToDatabase = require('#helpers/get-path-to-database');
const stmtTimers = require('#helpers/stmt-timers');
const isRetryableError = require('#helpers/is-retryable-error');
const isValidPassword = require('#helpers/is-valid-password');
const logger = require('#helpers/logger');
const migrateSchema = require('#helpers/migrate-schema');
const openDatabaseHandle = require('#helpers/open-database-handle');
const quarantineReport = require('#helpers/quarantine-report');
const recursivelyParse = require('#helpers/recursively-parse');
const safeVacuum = require('#helpers/safe-vacuum');
const sendApn = require('#helpers/send-apn');
const sendNotification = require('#helpers/send-notification');
const setupPragma = require('#helpers/setup-pragma');
const {
  HOSTNAME: LOCK_HOSTNAME,
  isProcessGone,
  withDbFileLock
} = require('#helpers/db-file-lock');
const { leftoverCompanionFiles } = require('#helpers/sqlite-file-utils');
const workerConfig = require('#helpers/sqlite-worker-config');
const updateStorageUsed = require('#helpers/update-storage-used');
const { decrypt } = require('#helpers/encrypt-decrypt');
const { decodeMetadata } = require('#helpers/msgpack-helpers');
const { deleteManySync } = require('#helpers/attachment-storage');
const backfillCalendarDates = require('#helpers/backfill-calendar-dates');
const backfillKeywordLabels = require('#helpers/backfill-keyword-labels');
const { fixCalDAVHref } = require('#helpers/fix-caldav-href');

const builder = new Builder({ bufferAsNative: true });

const HOSTNAME = os.hostname();

// Unique lock owner identifier for Redis distributed locks (hostname + PID)
// so that different PM2 workers on the same host don't collide.
// (the hostname names the pid namespace too, see helpers/db-file-lock.js:
//  containers that share a hostname have the same pids)
const LOCK_OWNER = `${LOCK_HOSTNAME}:${process.pid}`;

// how long, and how often, an open retries while another worker holds the
// open lock (see `getDatabaseWhenOpened`)
const OPEN_LOCK_WAIT_MS = ms('3s');
const OPEN_LOCK_POLL_MS = 50;

// Lua script to atomically release a Redis lock only if we still own it.
// Prevents releasing a lock that expired and was re-acquired by another worker.
// (the lock of a holder becomes ours, unless it changed hands meanwhile)
const TAKE_OVER_LOCK_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('set', KEYS[1], ARGV[2], 'PX', ARGV[3]) else return false end";

const RELEASE_LOCK_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

// Rows deleted per transaction by the Trash/Spam/Junk purge (see
// `_runDeferredMaintenance`); each row's mimeTree is decoded to release its
// attachments, so batches are kept small enough to yield often.
const TRASH_PURGE_BATCH_SIZE = 200;

//
// Release the attachment references of messages the purge just deleted
// (`DELETE ... RETURNING "_id", "magic", "mimeTree"`), inside the caller's
// open transaction.  A message whose metadata cannot be decoded, or that
// carries no valid magic, is logged and skipped rather than failing the
// batch: the purge must keep making progress, and skipping leaves the
// attachment rows exactly as they were before this fix (referenced).
// A database error while updating Attachments is thrown so the caller
// rolls the whole batch back and nothing is half-applied.
//
function releasePurgedAttachments(db, deleted, session) {
  for (const row of deleted) {
    let attachmentIds;
    try {
      attachmentIds = getAttachments(
        decodeMetadata(row.mimeTree, recursivelyParse)
      );
    } catch (err) {
      logger.warn(err, {
        message: 'Unable to decode purged message attachments',
        message_id: row._id,
        session
      });
      continue;
    }

    if (attachmentIds.length === 0) continue;

    if (typeof row.magic !== 'number' || Number.isNaN(row.magic)) {
      logger.warn('Purged message has no valid magic; attachments kept', {
        message_id: row._id,
        session
      });
      continue;
    }

    deleteManySync(db, attachmentIds, row.magic);
  }
}

// Guard to prevent concurrent maintenance for the same alias.
// Once maintenance begins, the alias_id is added here;
// it is removed when maintenance completes (success or failure).
const _deferredMaintenanceRunning = new Set();

// Guard to prevent concurrent database opens for the same alias within
// a single process.  When the first open is in-flight (setupPragma is async),
// subsequent callers await the same promise instead of opening a second handle.
// This prevents the race where two handles initialize the same new encrypted
// file simultaneously, causing SQLITE_NOTADB / "database disk image is malformed".
const _dbOpenInflight = new Map();

// Handles whose FTS5 triggers and Mailboxes table an earlier request already
// checked (see the end of `getDatabase`).
const _checkedHandles = new WeakSet();

// always ensure `rclone.conf` is an empty file
// function syncRcloneConfig() {
//   try {
//     fs.writeFileSync(rcloneConfigFilePath, '');
//   } catch (err) {
//     err.isCodeBug = true;
//     logger.fatal(err);
//   }
// }
// syncRcloneConfig();
// setInterval(syncRcloneConfig, 30000);

//
// Tell IMAP, WebSocket, push and Apple Mail clients about messages the
// Trash, Spam and Junk retention purge removed, the same way EXPUNGE does
// (see helpers/imap/on-expunge.js)
//
function notifyPurgedMessages(instance, session, mailboxes, purged) {
  if (purged.length === 0) return;
  const aliasId = session.user.alias_id;
  for (const mailbox of mailboxes) {
    const mailboxId = mailbox._id.toString();
    const messages = purged
      .filter((m) => m.mailbox === mailboxId)
      .sort((a, b) => a.uid - b.uid);
    if (messages.length === 0) continue;

    if (instance?.server?.notifier) {
      instance.server.notifier
        .addEntries(
          instance,
          session,
          mailbox._id,
          messages.map((m) => ({
            command: 'EXPUNGE',
            uid: m.uid,
            mailbox: mailbox._id,
            message: m._id,
            thread: m.thread,
            unseen: m.unseen
          }))
        )
        .then(() => instance.server.notifier.fire(aliasId))
        .catch((err) => logger.fatal(err, { session }));
    }

    sendNotification.inChunks(
      instance.client,
      aliasId,
      'messagesExpunged',
      {
        mailbox: mailboxId,
        path: mailbox.path,
        uids: messages.map((m) => m.uid),
        ids: messages.map((m) => m._id.toString())
      },
      ['uids', 'ids']
    );

    sendApn(instance.client, aliasId, mailbox.path)
      .then()
      .catch((err) => logger.fatal(err, { session }));
  }
}

// eslint-disable-next-line max-params
async function getDatabase(
  instance,
  alias,
  session,
  newlyCreated = false,
  customDbFilePath = false
) {
  // const { stack } = new Error('stack');
  // return early if the session.db was already assigned
  //
  // NOTE: a custom path (e.g. a VACUUM INTO copy about to be rekeyed) must
  //       never be satisfied by `session.db`, which points at the live
  //       database — otherwise a handle that failed to close would be handed
  //       back and destructive pragmas would run against the live file
  //
  if (
    !customDbFilePath &&
    session.db &&
    (session.db instanceof Database || instance.wsp) &&
    session.db.open === true
  ) {
    if (boolean(env.SQLITE_DEBUG_TIMERS)) {
      console.debug('getDatabase session.db reuse', {
        alias_id: alias?.id
      });
    }

    return session.db;
  }

  // instance must be either IMAP, POP3, SQLite, CalDAV, CardDAV, or API
  if (
    !['IMAP', 'POP3', 'SQLite', 'CalDAV', 'CardDAV', 'API'].includes(
      instance?.constructor?.name
    ) &&
    HOSTNAME !== env.SQLITE_HOST
  ) {
    throw new TypeError(
      'Instance must be either IMAP, POP3, SQLite, CalDAV, CardDAV, or API'
    );
  }

  // safeguard
  if (!mongoose.isObjectIdOrHexString(alias?.id))
    throw new TypeError('Alias ID missing');

  // safeguard
  if (!isSANB(session?.user?.password)) throw new TypeError('Password missing');

  // if true then `?mode=ro` will get appended below
  // <https://www.sqlite.org/c3ref/open.html>
  let readonly = true;
  if (!instance.wsp) readonly = false;

  //
  // we will substitute global with the unique bucket configuration hash
  // (e.g. rev-hash() on the parameters and maybe encrypt() too)
  //
  // TODO: instead of `global` it should be the default global bucket for the alias
  //       (e.g. `alias.bucket = 'production-xyz')
  //
  // const readmeFilePath = path.join(dir, readmeFileName);
  const dbFilePath = customDbFilePath || getPathToDatabase(alias);

  //
  // NOTE: if readonly and database doesn't exist it will throw an error
  //       so we need to signal to the websocket server to create it
  //
  if (readonly) {
    let exists = false;
    if (env.SQLITE_RCLONE_ENABLED && HOSTNAME !== env.SQLITE_HOST) {
      try {
        const stats = await fs.promises.stat(dbFilePath);
        if (stats.isFile()) {
          exists = true;
        }
      } catch (err) {
        err.isCodeBug = true; // Hide error from end users
        if (err.code !== 'ENOENT') {
          throw err;
        }
      }
    }

    if (!exists) {
      // TODO: cleanup all this
      if (instance?.constructor?.name === 'SQLite')
        throw new TypeError('IMAP or POP3 server instance required');

      if (!instance.wsp && instance?.constructor?.name !== 'SQLite')
        throw new TypeError('WebSocketAsPromised instance required');

      // TODO: newlyCreated logic should get called early
      //       (since we don't call "setup" below)
      //       (`return getDatabase` always gets hit for readonly instances)
      //       (and therefore this conditional should probably be removed)
      //       (or a check instead of "setup" like "exists" should be invoked)

      //
      // if we already recursively called this function from
      // a successful webhook response, then that must mean something
      // is wrong with the local file system or rclone mount
      //
      if (newlyCreated) {
        if (env.SQLITE_RCLONE_ENABLED && HOSTNAME === env.IMAP_HOST) {
          const error = new TypeError(
            'Newly created and still having readonly issues'
          );
          error.alias = alias;
          error.session = session;
          error.dbFilePath = dbFilePath;
          console.error(
            '[ERROR:get-database] readonly anomaly after newlyCreated',
            JSON.stringify({
              aliasId: alias?.id,
              aliasName: alias?.name,
              domainName: session?.user?.domain_name,
              storageLocation: session?.user?.storage_location,
              dbFilePath
            })
          );
          logger.fatal(error, { alias, session, resolver: instance.resolver });
        }

        //
        // return a dummy object with `wsp: true`
        // which signals us to use the websocket connection
        // in a fallback attempt in case the rclone mount failed
        //
        const db = {
          id: alias.id,
          open: true,
          inTransaction: false,
          readonly: true,
          memory: false,
          wsp: true,
          close() {
            this.open = false;
          }
        };
        // set session db helper (used in `refineAndLogError` to close connection)
        session.db = db;
        return db;
      }

      /*
      const err = new TypeError(
        'Database was not initialized with Generate Password'
      );
      err.alias = alias;
      err.session = session;
      err.dbFilePath = dbFilePath;
      throw err;

      //
      // NOTE: the below was commented out as it could be an edge case in production
      //       (it was mainly used for local testing, but we updated local tests)
      //       (to invoke methods used in generate alias password to setup db properly)
      /*
      await instance.wsp.request({
        action: 'setup',
        session: { user: session.user }
      });
      */

      // if rclone was not enabled then return early
      if (!env.SQLITE_RCLONE_ENABLED) {
        const db = {
          id: alias.id,
          open: true,
          inTransaction: false,
          readonly: true,
          memory: false,
          wsp: true,
          close() {
            this.open = false;
          }
        };
        // set session db helper (used in `refineAndLogError` to close connection)
        session.db = db;
        return db;
      }

      // call this function again if it was successful
      return getDatabase(instance, alias, session, true);
    }
  }

  //
  // check if the file exists at the given path
  // (if so, then we can assume that it's mounted)
  // (otherwise run size test, spawn daemon in background, pWaitFor (with 15s timeout), then continue)
  //
  //  try {
  //    const stats = await fs.promises.stat(dbFilePath);
  //    if (stats.isFile()) exists = true;
  //  } catch (err) {
  //    if (err.code !== 'ENOENT') throw err;
  //  }

  //
  // if file does not exist, then the README might exist
  // (which we add to all dirs with same naming convention)
  // (so that users don't accidentally delete the files)
  //
  /*
  let exists = false;
  try {
    // <https://github.com/nodejs/node/issues/38006>
    // const stats = await fs.promises.stat(readmeFilePath);
    const stats = fs.statSync(readmeFilePath);
    if (!stats.isFile())
      throw new TypeError('README did not exist at path as a file');
    exists = true;
    if (stats.size === 0) {
      // TODO: if the file is empty then write to it
      // TODO: write a README file for users with our disclaimer/website/email etc
      // TODO: this should come below after mounted
    }

    // try {
    //   const { stdout, stderr } = await execPromise(`test -f ${readmeFilePath}`);
    //   console.log('stdout', stdout);
    //   console.log('stderr', stderr);
    //   exists = true;
    // } catch {}

  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    await mkdirp(dir);
  }
  */

  //
  // TODO: some flags we might want to look into:
  // <https://forum.rclone.org/t/rclone-huge-performance-loss-upgrading-from-1-55-to-1-62/38209>
  //

  //
  // it doesn't seem like there's an easy way to test rclone connection
  // other than listing directories and files, which we don't want to do
  // (since this could be someone's sensitive bucket or directory)
  // <https://forum.rclone.org/t/how-to-test-remote-connection/28718/4>
  //
  // therefore we came up with a clever hack that uses `rclone size`
  // and excludes everything and doesn't recurse into directories
  // `rclone size --dry-run --exclude '*' --max-depth 0 ...`
  //
  // and the expected output must contain this:
  //
  // `Total objects: 0 (0)`
  // `Total size: 0 B (0 Byte)`
  //
  // but note we only want to try to run this when we don't already have a connection
  // and we also need to make sure we can actually write to the bucket
  // so a better solution is to attempt to `touch` and modify the timestamp of a file
  // (and create it if it doesn't already exist)

  let db;

  //
  // Tracks whether this call holds the distributed `db_open_lock` so the
  // critical section can extend past migrateSchema (see below).  The lock
  // is released via Lua CAS only after a newly-created database has been
  // fully initialized (setupPragma + migrateSchema), preventing other
  // workers from opening a half-initialized encrypted file.
  //
  let openLockAcquired = false;

  try {
    // if server is shutting down then don't bother getting database
    if (instance.isClosing) throw new ServerShutdownError();

    //
    // If a file swap (VACUUM/rekey) is in progress on this alias, wait
    // for it to finish instead of opening a file that is about to be
    // replaced — a swap of a huge mailbox can outlast pRetry's retry
    // budget, so poll here (up to 60s) before falling back to the
    // synthetic retryable error below.
    //
    if (instance.server && instance.client && !customDbFilePath) {
      const swapLockKey = `db_swap_lock:${alias.id}`;
      let swapLockHeld = await instance.client
        .get(swapLockKey)
        .catch(() => null);
      let waited = 0;
      while (swapLockHeld && waited < ms('60s')) {
        await new Promise((resolve) => {
          setTimeout(resolve, ms('500ms'));
        });
        waited += ms('500ms');
        swapLockHeld = await instance.client.get(swapLockKey).catch(() => null);
      }

      if (swapLockHeld) {
        const err = new Error(
          `Database swap in progress by another worker for alias ${alias.id}`
        );
        err.code = 'SQLITE_BUSY';
        err.isDbSwapLock = true;
        throw err;
      }
    }

    //
    // <https://github.com/WiseLibs/better-sqlite3/issues/1217>
    // <https://github.com/mattn/go-sqlite3/issues/274#issuecomment-1429010261>
    // <https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md#:~:text=Transaction%20functions%20do,loop%20ticks%20anyways>
    //
    // check if we have in-memory existing opened database
    // (the cache and the in-flight map are keyed by alias ID and always
    //  refer to the live database, so a custom path can never use them)
    const cachedDb =
      instance.databaseMap && !customDbFilePath
        ? instance.databaseMap.get(alias.id)
        : undefined;
    let isCacheHit = false;
    if (cachedDb && cachedDb.open === true && cachedDb.readonly === false) {
      db = cachedDb;
      session.db = db;
      isCacheHit = true;
      if (boolean(env.SQLITE_DEBUG_TIMERS)) {
        console.debug('getDatabase cache hit', {
          alias_id: alias.id
        });
      }
    } else if (!customDbFilePath && _dbOpenInflight.has(alias.id)) {
      //
      // Another call is already opening this database (setupPragma is async
      // and yields the event loop).  Await the same promise to avoid opening
      // a second handle to the same file — which causes SQLITE_NOTADB when
      // two handles race on a brand-new encrypted database.
      //
      db = await _dbOpenInflight.get(alias.id);
      session.db = db;
      isCacheHit = true;
    } else {
      const t0 = boolean(env.SQLITE_DEBUG_TIMERS) ? Date.now() : 0;

      //
      // Distributed lock: prevent multiple PM2 cluster workers from
      // simultaneously initializing the same brand-new encrypted database.
      // The per-process _dbOpenInflight guard above only prevents intra-process
      // races; this Redis NX lock prevents inter-process races that cause
      // SQLITE_CORRUPT on newly created databases.
      //
      // NOTE: We acquire the lock when:
      //   1. The file does NOT exist yet (brand-new database), OR
      //   2. The file exists but is smaller than INITIAL_DB_SIZE, indicating
      //      it was partially written by another worker on the NFS mount
      //      (the file is created by `new Database()` before setupPragma
      //      and migrateSchema finish writing the encryption header + schema).
      //
      // Existing databases at or above INITIAL_DB_SIZE are safe to open
      // concurrently (SQLite WAL mode handles multiple readers/writers).
      // Locking every cache miss causes massive SQLITE_BUSY contention
      // after restarts when caches are cold.
      //
      const dbFileExists = fs.existsSync(dbFilePath);
      let dbFileNeedsInit = !dbFileExists;
      if (dbFileExists && !readonly) {
        try {
          const st = fs.statSync(dbFilePath);
          if (st.size < config.INITIAL_DB_SIZE) {
            // File exists but is smaller than a fully-initialized empty DB.
            // This means another worker is still writing it (NFS propagated
            // the file creation but setupPragma/migrateSchema hasn't finished).
            dbFileNeedsInit = true;
          }
        } catch {}
      }

      if (instance.client && dbFileNeedsInit) {
        const openLockKey = `db_open_lock:${alias.id}`;
        let lockAcquired = await instance.client.set(
          openLockKey,
          LOCK_OWNER,
          'PX',
          ms('30s'),
          'NX'
        );

        //
        // The lock of a process of this host that no longer exists (one
        // pm2 killed while it opened the mailbox) is taken over: nobody is
        // opening the mailbox, and every open of it failed until the lock
        // expired.
        //
        if (!lockAcquired) {
          const holder = await instance.client.get(openLockKey);
          const index =
            typeof holder === 'string' ? holder.lastIndexOf(':') : -1;
          if (
            index !== -1 &&
            isProcessGone(
              holder.slice(0, index),
              Number(holder.slice(index + 1))
            )
          )
            lockAcquired = await instance.client.eval(
              TAKE_OVER_LOCK_SCRIPT,
              1,
              openLockKey,
              holder,
              LOCK_OWNER,
              ms('30s')
            );
        }

        if (!lockAcquired) {
          // Another worker is initializing this database right now.
          // Throw a retryable error so pRetry waits 1s and tries again
          // (by then the DB will be initialized and cached or on disk).
          const err = new Error(
            `Database open in progress by another worker for alias ${alias.id}`
          );
          err.code = 'SQLITE_BUSY';
          err.isOpenInProgress = true;
          throw err;
        }

        openLockAcquired = true;

        //
        // No mailbox file at all (a new alias, or a mailbox deleted the way
        // jobs/cleanup-sqlite.js deletes the mailbox of an alias without
        // IMAP): drop what the checks cached for the file that was there
        // before, so this one gets its schema, its default folders and the
        // welcome message.  The corruption recovery below clears the same
        // keys when it recreates a mailbox.
        //
        if (!dbFileExists && !customDbFilePath && !readonly)
          await instance.client
            .del(
              `migrate_check:${alias.id}`,
              `folder_check:${alias.id}`,
              `trash_check:${alias.id}`,
              `thread_check:${alias.id}`,
              `vacuum_check:${alias.id}`,
              `calendar_duplicate_check:${alias.id}`,
              `highestmodseq_check:${alias.id}`,
              `storage_format_check:${alias.id}`,
              `caldav_href_check:${alias.id}`,
              `calendar_date_check_v2:${alias.id}`
            )
            .catch((err) => logger.fatal(err));
      }

      try {
        // Wrap the open+setupPragma in a tracked promise so concurrent
        // callers for the same alias coalesce onto a single handle.
        //
        // Live database files are opened through `openDatabaseHandle`, which
        // holds the per-file mutex shared with rekey/VACUUM file swaps so a
        // handle can never be opened against an inode that is being replaced
        // (see helpers/db-file-lock.js).  A custom path (e.g. a VACUUM INTO
        // copy that is about to be rekeyed) is private to its caller and is
        // never swapped, so it does not take the mutex.
        //
        const openPromise = customDbFilePath
          ? (async () => {
              const handle = new Database(dbFilePath, {
                readonly,
                fileMustExist: readonly,
                timeout: config.busyTimeout,
                // <https://github.com/WiseLibs/better-sqlite3/issues/217#issuecomment-456535384>
                verbose: boolean(env.SQLITE_VERBOSE) ? console.log : null
              });

              try {
                await setupPragma(handle, session); // takes about 30ms
              } catch (pragmaErr) {
                // Close the handle to prevent file descriptor leak
                // (the handle is NOT in the cache since we set() after success)
                try {
                  handle.close();
                } catch {}

                throw pragmaErr;
              }

              return handle;
            })()
          : openDatabaseHandle(dbFilePath, session, { readonly });

        if (!customDbFilePath) _dbOpenInflight.set(alias.id, openPromise);
        try {
          db = await openPromise;
        } finally {
          if (!customDbFilePath) _dbOpenInflight.delete(alias.id);
        }
      } finally {
        //
        // If the open failed, release the distributed lock right away so
        // the next worker can retry initialization.  On success the release
        // is deferred until after migrateSchema completes below so other
        // workers cannot open the half-initialized file in the meantime.
        //
        if (openLockAcquired && (!db || !db.open)) {
          openLockAcquired = false;
          await instance.client
            .eval(
              RELEASE_LOCK_SCRIPT,
              1,
              `db_open_lock:${alias.id}`,
              LOCK_OWNER
            )
            .catch(() => {});
        }
      }

      // Store in-memory open connection AFTER setupPragma succeeds.
      // If setupPragma throws (e.g. bad password), the handle must NOT
      // be cached — otherwise subsequent requests get a broken handle.
      // Never cache custom-path handles (e.g. backup tmp files) — they
      // are one-off opens and caching them would poison the cache entry.
      if (instance.databaseMap && !customDbFilePath)
        instance.databaseMap.set(alias.id, db);

      // assigns to session so we can easily re-use
      // (also used in allocateConnection in IMAP notifier)
      // (custom-path handles are one-off opens owned by the caller, so a
      //  later call for the live database must not reuse them either)
      if (!customDbFilePath) session.db = db;
      if (boolean(env.SQLITE_DEBUG_TIMERS)) {
        console.debug('getDatabase cache miss (opened)', {
          duration_ms: Date.now() - t0,
          alias_id: alias.id,
          readonly
        });
      }
    }

    // if it is readonly then return early
    if (readonly) {
      return db;
    }

    let migrateCheck = !instance.server;
    let folderCheck = !instance.server;
    let trashCheck = !instance.server;
    let threadCheck = !instance.server;
    let vacuumCheck = !instance.server;
    let calendarDuplicateCheck = !instance.server;
    let highestmodseqCheck = !instance.server;
    let storageFormatCheck = !instance.server;
    let caldavHrefCheck = !instance.server;
    let calendarDateCheck = !instance.server;
    let keywordLabelsCheck = !instance.server;

    if (instance.client && instance.server) {
      try {
        const results = await instance.client.mget([
          `migrate_check:${session.user.alias_id}`,
          `folder_check:${session.user.alias_id}`,
          `trash_check:${session.user.alias_id}`,
          `thread_check:${session.user.alias_id}`,
          `vacuum_check:${session.user.alias_id}`,
          `calendar_duplicate_check:${session.user.alias_id}`,
          `highestmodseq_check:${session.user.alias_id}`,
          `storage_format_check:${session.user.alias_id}`,
          `caldav_href_check:${session.user.alias_id}`,
          `calendar_date_check_v2:${session.user.alias_id}`,
          `db_swap_lock:${session.user.alias_id}`,
          `keyword_labels_check:${session.user.alias_id}`
        ]);
        migrateCheck = boolean(results[0]);
        folderCheck = boolean(results[1]);
        trashCheck = boolean(results[2]);
        threadCheck = boolean(results[3]);
        vacuumCheck = boolean(results[4]);
        calendarDuplicateCheck = boolean(results[5]);
        highestmodseqCheck = boolean(results[6]);
        storageFormatCheck = boolean(results[7]);
        caldavHrefCheck = boolean(results[8]);
        calendarDateCheck = boolean(results[9]);
        keywordLabelsCheck = boolean(results[11]);

        //
        // If a file swap (VACUUM/rekey) is in progress on this alias,
        // throw the same synthetic retryable error used for db_open_lock
        // contenders so pRetry waits and retries once the swap finished
        // (instead of reading/writing through a stale handle or inode).
        //
        if (results[10]) {
          //
          // Evict and close the handle this call opened/cached — it points
          // at the file that is about to be (or was just) replaced, and
          // keeping it cached would let later requests write to a stale
          // inode after the swap completes (mirrors the db_cache_evict
          // subscriber in sqlite-server.js).
          //
          // (a handle another request is using right now is closed the
          //  moment that request releases it, not underneath it)
          if (
            instance.databaseMap &&
            typeof instance.databaseMap.evictAndClose === 'function'
          ) {
            instance.databaseMap.evictAndClose(alias.id);
          } else {
            if (instance.databaseMap) instance.databaseMap.evict(alias.id);
            try {
              if (db && db.open) db.close();
            } catch {}
          }

          const err = new Error(
            `Database swap in progress by another worker for alias ${alias.id}`
          );
          err.code = 'SQLITE_BUSY';
          err.isDbSwapLock = true;
          throw err;
        }

        // If Redis cache miss, check the MongoDB field as fallback
        if (!storageFormatCheck && alias.has_storage_format_migration) {
          storageFormatCheck = true;
          // Re-populate Redis cache from MongoDB
          instance.client
            .set(
              `storage_format_check:${session.user.alias_id}`,
              true,
              'PX',
              ms('30d')
            )
            .catch((err) => logger.warn(err));
        }

        // If Redis cache miss for vacuum, check MongoDB field as fallback
        if (!vacuumCheck && alias.has_auto_vacuum_migration) {
          vacuumCheck = true;
          // Re-populate Redis cache from MongoDB
          instance.client
            .set(`vacuum_check:${session.user.alias_id}`, true, 'PX', ms('30d'))
            .catch((err) => logger.warn(err));
        }
      } catch (err) {
        // Re-throw the synthetic swap-lock error so pRetry retries it;
        // only swallow genuine Redis/mget errors here.
        if (err.isDbSwapLock) throw err;
        logger.fatal(err);
      }
    }

    // Per-stage maintenance timing (always on for slow stages > 500ms)
    let _maint_t0;

    // migrate schema
    // TODO: add p-timeout to the client.get calls below
    _maint_t0 = Date.now();
    if (!migrateCheck) {
      try {
        //
        // Acquire exclusive migration lock via NX (only one process wins).
        // This prevents multiple PM2 workers from running migrateSchema
        // simultaneously on the same brand-new database, which can cause
        // corruption (SQLITE_NOTADB / "database disk image is malformed").
        // Use 1d TTL so a failed migration is retried within a day.
        //
        const migrateAcquired = await instance.client.set(
          `migrate_check:${session.user.alias_id}`,
          true,
          'PX',
          ms('1d'),
          'NX'
        );

        // If another process already holds the lock, skip migration.
        // The winning process will complete the schema setup.
        if (!migrateAcquired) {
          migrateCheck = true;
        }

        if (migrateAcquired) {
          //
          // NOTE: if we change schema on db then we
          //       need to stop sqlite server then
          //       purge all migrate_check:* keys
          //
          const commands = migrateSchema(instance, db, session, {
            Mailboxes,
            Messages,
            Threads,
            Attachments,
            Calendars,
            CalendarEvents,
            AddressBooks,
            Contacts
          });

          if (commands.length > 0) {
            db.transaction(() => {
              for (const command of commands) {
                try {
                  // TODO: wsp here (?)
                  db.prepare(command).run();
                } catch (err) {
                  // duplicate column errors are expected when migration was already applied
                  if (err.message.startsWith('duplicate column name:')) {
                    logger.debug(err, {
                      command,
                      alias,
                      session,
                      resolver: instance.resolver
                    });
                  } else {
                    err.isCodeBug = true;
                    logger.fatal(err, {
                      command,
                      alias,
                      session,
                      resolver: instance.resolver
                    });
                  }

                  // migration support in case existing rows
                  if (
                    err.message.includes(
                      'Cannot add a NOT NULL column with default value NULL'
                    ) &&
                    command.endsWith(' NOT NULL')
                  ) {
                    try {
                      db.prepare(command.replace(' NOT NULL', '')).run();
                    } catch (err) {
                      err.isCodeBug = true;
                      logger.fatal(err, {
                        command,
                        alias,
                        session,
                        resolver: instance.resolver
                      });
                    }
                  }
                }
              }
            })();
          }

          //
          // Compound covering indexes for hot IMAP queries.
          // Deferred to setImmediate so they don't block the current request.
          // CREATE INDEX IF NOT EXISTS is idempotent and safe to run async.
          //
          const _dbForIdx = db;
          const _sessionForIdx = session;
          setImmediate(() => {
            try {
              if (!_dbForIdx.open) return;
              //
              // (mailbox, uid, modseq) serves everything (mailbox, uid) did,
              // and lets FETCH CHANGEDSINCE (`modseq > ? ORDER BY uid`) skip
              // unchanged messages without reading each row of the mailbox
              // (only built where (mailbox, uid) is not: building an index
              // reads every message, which on a large mailbox blocks this
              // process for seconds, so a mailbox that has one keeps it)
              //
              const hasMailboxUid = _dbForIdx
                .prepare(
                  "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'Messages_mailbox_uid'"
                )
                .pluck()
                .get();
              if (!hasMailboxUid)
                _dbForIdx
                  .prepare(
                    'CREATE INDEX IF NOT EXISTS "Messages_mailbox_uid_modseq" ON "Messages" ("mailbox", "uid", "modseq")'
                  )
                  .run();
              //
              // flags and labels are stored compressed and never queried in
              // SQL, so their indexes only slowed down every APPEND and STORE
              //
              _dbForIdx.prepare('DROP INDEX IF EXISTS "Messages_flags"').run();
              _dbForIdx.prepare('DROP INDEX IF EXISTS "Messages_labels"').run();
              _dbForIdx
                .prepare(
                  'CREATE INDEX IF NOT EXISTS "Messages_mailbox_unseen" ON "Messages" ("mailbox", "unseen")'
                )
                .run();
              _dbForIdx
                .prepare(
                  'CREATE INDEX IF NOT EXISTS "Messages_mailbox_undeleted_uid" ON "Messages" ("mailbox", "undeleted", "uid")'
                )
                .run();
              //
              // the message list is sorted by indexes every mailbox has (see
              // `list` in app/controllers/api/v1/messages.js), so these only
              // slowed down every APPEND
              //
              _dbForIdx
                .prepare('DROP INDEX IF EXISTS "Messages_mailbox_created_at"')
                .run();
              _dbForIdx
                .prepare('DROP INDEX IF EXISTS "Messages_created_at"')
                .run();
            } catch (err) {
              if (!err.message.includes('no such table')) {
                logger.fatal(err, {
                  session: _sessionForIdx,
                  resolver: instance.resolver
                });
              }
            }
          });
        } // end if (migrateAcquired)
      } catch (err) {
        logger.fatal(err);
      }
    }

    //
    // Release the distributed open lock now that migrateSchema has
    // completed for a newly-created database.  This is a CAS release
    // (only if we still own it) so it stays safe even if the lock's
    // TTL already expired and another worker re-acquired it.
    //
    if (openLockAcquired && instance.client) {
      openLockAcquired = false;
      await instance.client
        .eval(RELEASE_LOCK_SCRIPT, 1, `db_open_lock:${alias.id}`, LOCK_OWNER)
        .catch(() => {});
    }

    if (!migrateCheck) {
      const _d = Date.now() - _maint_t0;
      if (_d > 500)
        console.warn(
          '[SLOW_MAINT] pid=%d stage=migrateSchema alias=%s duration=%dms',
          process.pid,
          session?.user?.alias_name,
          _d
        );
    }

    //
    // create initial folders for the user if they do not yet exist
    // (only do this once every 7 days; flush folder_check:* after deploys)
    //
    _maint_t0 = Date.now();
    if (!folderCheck) {
      //
      // PERFORMANCE: For cache hits, defer folderCheck to setImmediate.
      // Default mailboxes were already created on initial open; the Redis
      // TTL expiry is just a periodic re-validation.
      // For fresh opens (cache miss), run inline to ensure INBOX exists.
      //
      if (isCacheHit) {
        const _instanceRef2 = instance;
        const _sessionRef2 = { ...session, db };
        setImmediate(async () => {
          try {
            const isInitialSetup = await ensureDefaultMailboxes(
              _instanceRef2,
              _sessionRef2
            );
            if (isInitialSetup) sendWelcomeMessage(_instanceRef2, _sessionRef2);
          } catch (err) {
            logger.fatal(err, { session: _sessionRef2 });
          }
        });
      } else {
        // Fresh open — run folderCheck inline
        try {
          const isInitialSetup = await ensureDefaultMailboxes(
            instance,
            session
          );

          if (isInitialSetup) sendWelcomeMessage(instance, { ...session, db });
        } catch (err) {
          logger.fatal(err, { session, resolver: instance.resolver });
        }
      }
    }

    if (!folderCheck) {
      const _d = Date.now() - _maint_t0;
      if (_d > 500)
        console.warn(
          '[SLOW_MAINT] pid=%d stage=folderCheck alias=%s duration=%dms',
          process.pid,
          session?.user?.alias_name,
          _d
        );
    }

    //
    //
    // ─── DEFERRED MAINTENANCE ───────────────────────────────────────────
    // All stages below (trashCheck, threadCheck, calendarDuplicateCheck,
    // highestmodseqCheck, storageFormatCheck, caldavHrefCheck, calendarDateCheck,
    // and auto-vacuum) are NOT required for correctness of the current request.
    // They are housekeeping tasks that can run in the background.
    //
    // VACUUM is offloaded to the sqlite-worker process via Redis Pub/Sub so it
    // never blocks the event loop.  All other maintenance is deferred via
    // setImmediate so it does not delay the current request.
    // Redis TTLs prevent repeated runs (maintenance only fires once per TTL window).
    // The _deferredMaintenanceRunning guard prevents concurrent runs for the same alias.
    //

    // ── Part 1: compaction (offloaded to sqlite-worker process) ─────────
    // Publish to Redis so the sqlite-worker checks the mailbox's free pages
    // and, when worthwhile, compacts it in place and converts it to
    // auto_vacuum=FULL (helpers/compact-database.js).  It is queued when
    // `vacuum_check` has expired, and whenever the open mailbox is still at
    // auto_vacuum=NONE, whatever the cached state says (e.g. a mailbox
    // restored from an older backup).  `vacuum_queued` is claimed first
    // (NX, 1h) so each alias is queued at most once an hour from all
    // processes; a job the worker drops (busy, low memory) is queued again
    // after the hour.  This does not hold up Part 2: the compaction runs on
    // its own handle in another process and SQLite serializes the two.
    let isAutoVacuumNone = false;
    if (boolean(env.SQLITE_VACUUM_ENABLED) && db && db.open) {
      try {
        isAutoVacuumNone = db.pragma('auto_vacuum', { simple: true }) === 0;
      } catch (err) {
        logger.debug(err);
      }
    }

    if (
      boolean(env.SQLITE_VACUUM_ENABLED) &&
      (!vacuumCheck || isAutoVacuumNone) &&
      !customDbFilePath &&
      instance.client
    ) {
      try {
        const claimed = await instance.client.set(
          `vacuum_queued:${session.user.alias_id}`,
          'true',
          'PX',
          ms('1h'),
          'NX'
        );
        //
        // A mailbox at FULL that the sqlite-worker has recorded as such
        // (`has_auto_vacuum_migration`, see `vacuum` in helpers/worker.js)
        // gives space back on its own and is not queued again.  The `alias`
        // given here is `{ id, storage_location }` and never carries that
        // flag, so it is read once the mailbox would be queued, and the
        // check is cached again.  Otherwise every such mailbox was queued
        // once a day, and each job holds the one job slot of the
        // sqlite-worker, which drops the backups requested meanwhile.
        //
        if (
          claimed &&
          !isAutoVacuumNone &&
          (await Aliases.exists({
            _id: session.user.alias_id,
            has_auto_vacuum_migration: true
          }))
        )
          await instance.client.set(
            `vacuum_check:${session.user.alias_id}`,
            true,
            'PX',
            ms('30d')
          );
        else if (claimed)
          await instance.client.publish(
            `sqlite_vacuum_queue:${config.env}`,
            safeStringify({
              action: 'vacuum',
              session: {
                user: {
                  alias_id: session.user.alias_id,
                  alias_name: session.user.alias_name,
                  domain_name: session.user.domain_name,
                  password: session.user.password,
                  storage_location: session.user.storage_location
                }
              }
            })
          );
      } catch (err) {
        logger.debug(err);
      }
    }

    // ── Part 2: Non-VACUUM maintenance (deferred / fire-and-forget) ─────
    // These stages (trash, thread, calendar, highestmodseq, storage format,
    // caldav href, calendar date) do NOT replace the db handle and are safe
    // to run asynchronously after getDatabase() returns.
    const needsDeferredMaint =
      !trashCheck ||
      !threadCheck ||
      !calendarDuplicateCheck ||
      !highestmodseqCheck ||
      !storageFormatCheck ||
      !caldavHrefCheck ||
      !calendarDateCheck ||
      !keywordLabelsCheck;

    if (
      needsDeferredMaint &&
      !customDbFilePath &&
      !_deferredMaintenanceRunning.has(session.user.alias_id)
    ) {
      // Capture references for the deferred closure.
      const _db = db;
      const _session = { ...session, db: _db };
      const _alias = alias;
      const _aliasId = session.user.alias_id;
      _deferredMaintenanceRunning.add(_aliasId);

      // Mark LRU entry so sweep/evict won't close this handle mid-maintenance
      const _lruEntry =
        instance.databaseMap && instance.databaseMap._map
          ? instance.databaseMap._map.get(_aliasId)
          : null;
      if (_lruEntry) _lruEntry.maintenanceActive = true;

      setImmediate(() => {
        _runDeferredMaintenance(instance, _db, _session, {
          alias: _alias,
          // Pass the already-resolved dbFilePath instead of recomputing it
          dbFilePath,
          trashCheck,
          threadCheck,
          calendarDuplicateCheck,
          highestmodseqCheck,
          storageFormatCheck,
          caldavHrefCheck,
          calendarDateCheck,
          keywordLabelsCheck,
          // Skip VACUUM — offloaded to sqlite-worker process
          vacuumCheck: true
        })
          .catch((err) => {
            err.isCodeBug = true;
            logger.fatal(err, {
              session: _session,
              resolver: instance.resolver
            });
          })
          .finally(() => {
            _deferredMaintenanceRunning.delete(_aliasId);
            // Clear the LRU maintenance guard (and close the handle right
            // away if it was evicted in the meantime)
            if (
              instance.databaseMap &&
              typeof instance.databaseMap.maintenanceDone === 'function'
            )
              instance.databaseMap.maintenanceDone(_aliasId, _db);
            else if (_lruEntry) _lruEntry.maintenanceActive = false;
          });
      });
    }

    // Final safety: if the handle was closed (e.g. by LRU sweep), throw so p-retry can reopen
    if (!db.open) {
      throw new TypeError('database connection is not open');
    }

    //
    // ── INLINE FTS5 TRIGGER CLEANUP ─────────────────────────────────────────
    // Drop FTS5 triggers BEFORE returning the db handle to the caller.
    // If triggers exist but Messages_fts was dropped (or never created),
    // any INSERT/UPDATE/DELETE on Messages will throw:
    //   "no such table: Messages_fts"
    // This MUST run inline (not deferred) because the very first write
    // after getDatabase returns could trigger the error.
    // DROP TRIGGER IF EXISTS is a no-op when triggers don't exist (~0ms).
    // Only drop when FTS5 is disabled; when enabled the triggers are needed.
    //
    // (once per handle, as is the table check below: together they compile
    //  and run four statements, and this runs for every statement a client
    //  sends; nothing creates the triggers while FTS5 is disabled nor drops
    //  the table, and a file swap closes the handle)
    //
    const isChecked = _checkedHandles.has(db);
    let isTriggerFree = true;
    if (db.open && !env.SQLITE_FTS5_ENABLED && !isChecked) {
      try {
        db.exec('DROP TRIGGER IF EXISTS Messages_ai');
        db.exec('DROP TRIGGER IF EXISTS Messages_ad');
        db.exec('DROP TRIGGER IF EXISTS Messages_au');
      } catch (triggerErr) {
        isTriggerFree = false;
        // Non-fatal: log and continue
        logger.debug(triggerErr);
      }
    }

    //
    // Acquire a reference so LRU eviction/sweep will not close this db
    // while the caller's request is in-flight.  The caller MUST call
    // instance.databaseMap.release(alias.id) when the request completes.
    //
    //
    // SAFETY: Verify the Mailboxes table exists before returning the handle.
    // This guards against the race where a concurrent request gets a cached
    // db handle + migrateCheck=true from Redis, but migrateSchema hasn't
    // finished creating tables yet. The check is a cheap synchronous
    // sqlite_master lookup (~0.1ms).
    //
    if (db.open && !db.wsp && !isChecked) {
      try {
        const tableExists = db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='Mailboxes' LIMIT 1"
          )
          .get();
        if (tableExists && isTriggerFree) _checkedHandles.add(db);
        if (!tableExists) {
          // Tables don't exist yet — force migrateSchema now
          const commands = migrateSchema(instance, db, session, {
            Mailboxes,
            Messages,
            Threads,
            Attachments,
            Calendars,
            CalendarEvents,
            AddressBooks,
            Contacts
          });
          if (commands.length > 0) {
            db.transaction(() => {
              for (const command of commands) {
                try {
                  db.prepare(command).run();
                } catch (err) {
                  if (!err.message.startsWith('duplicate column name:')) {
                    logger.fatal(err, { command, session });
                  }
                }
              }
            })();
          }
        }
      } catch (err) {
        // If the check itself fails (e.g. db was closed), log and continue
        // — the caller will get a proper error on their actual query
        logger.debug('table existence check failed', { err: err.message });
      }
    }

    if (
      instance.databaseMap &&
      instance.databaseMap.acquire &&
      // the reference is taken on THIS handle (the alias may have been
      // evicted and reopened since it was obtained above) and only recorded
      // when it was actually taken, so that the release matches it exactly
      instance.databaseMap.acquire(alias.id, db)
    ) {
      //
      // Remember which handles this request holds so the request can release
      // exactly those (see `parsePayload`): a release for a handle that was
      // never acquired, or for the wrong handle after an eviction/reopen,
      // would let the cache close a handle another request still uses.
      //
      // (non-enumerable: the session is serialized into logs and errors)
      if (!Array.isArray(session.dbAcquired))
        Object.defineProperty(session, 'dbAcquired', {
          value: [],
          writable: true,
          enumerable: false,
          configurable: true
        });
      session.dbAcquired.push(db);
    }

    return db;
  } catch (err) {
    // Release the distributed open lock if an error occurred while held
    if (openLockAcquired && instance.client) {
      openLockAcquired = false;
      await instance.client
        .eval(RELEASE_LOCK_SCRIPT, 1, `db_open_lock:${alias.id}`, LOCK_OWNER)
        .catch(() => {});
    }

    // in case developers are connected to it in SQLiteStudio (this will cause a read/write error)
    if (err.code === 'SQLITE_IOERR_SHORT_READ') {
      err.message +=
        '******************* PLEASE DISCONNECT FROM SQLiteStudio IF YOU ARE CONNECTED *************';
    }

    // <https://sqlite.org/c3ref/c_abort.html>
    // <https://www.sqlite.org/rescode.html>
    // SQLITE_FULL: database or disk full
    // SQLITE_IOERR: disk I/O error
    // SQLITE_BUSY: database in use by another process
    // SQLITE_NOMEM: out of memory
    // <https://sqlite.org/pragma.html#pragma_user_version>
    // TODO: notify user here by sms/notification/email of any issues
    // if (err.code === 'SQLITE_NOTADB') throw new Error('Bad password');
    err.readonly = readonly;
    err.dbFilePath = dbFilePath;
    err.customDbFilePath = customDbFilePath;
    throw err;
  }
}

//
// ─── MAINTENANCE FUNCTION ───────────────────────────────────────────────────
// Contains all housekeeping stages (trash cleanup, thread pruning, vacuum, etc.).
// Runs inline (awaited) in getDatabase() but only when Redis TTL flags indicate
// the check hasn't been performed recently.  setImmediate yields inside prevent
// blocking the event loop during heavy batch operations.
//
async function _runDeferredMaintenance(instance, db, session, checks) {
  const {
    alias,
    // The caller already resolved dbFilePath; reusing it here avoids
    // recomputing (and potentially diverging from) the open handle's path
    dbFilePath,
    trashCheck,
    threadCheck,
    calendarDuplicateCheck,
    highestmodseqCheck,
    storageFormatCheck,
    caldavHrefCheck,
    calendarDateCheck,
    keywordLabelsCheck
  } = checks;
  let { vacuumCheck } = checks;

  // Safety: if db was closed between scheduling and execution, bail out
  if (!db || !db.open) return;

  let _maint_t0;

  // NOTE: we remove messages in Junk/Trash folder that are >= 30 days old
  //       (but we only do this once every day)
  _maint_t0 = Date.now();
  if (!trashCheck) {
    try {
      await instance.client.set(
        `trash_check:${session.user.alias_id}`,
        true,
        'PX',
        ms('1d')
      );

      const mailboxes = await Mailboxes.find(instance, session, {
        path: {
          $in: ['Trash', 'Spam', 'Junk']
        }
        // specialUse: {
        //   $in: ['\\Trash', '\\Junk']
        // }
      });

      if (mailboxes.length === 0) {
        logger.debug('Trash folder(s) do not exist yet; skipping cleanup', {
          session
        });
      } else {
        // Use alias-specific retention if configured (skips dynamic scaling).
        // Otherwise fall back to dynamic storage-based scaling.
        const aliasRetention = session.user.alias_retention || 0;
        let days;
        if (aliasRetention > 0) {
          // Convert ms back to days (alias_retention is stored in ms on session)
          days = Math.round(aliasRetention / (24 * 60 * 60 * 1000));
        } else {
          // Use alias-specific storage (not pooled) for trash cleanup
          // so each alias cleans trash based on its own usage vs its own cap
          const [aliasDoc, maxQuotaPerAlias] = await Promise.all([
            Aliases.findOne({ id: session.user.alias_id })
              .select('storage_used')
              .lean()
              .exec(),
            Domains.getMaxQuota(session.user.domain_id, session.user.alias_id)
          ]);

          const storageUsed =
            aliasDoc && typeof aliasDoc.storage_used === 'number'
              ? aliasDoc.storage_used
              : 0;

          const percentageUsed = Math.round(
            (storageUsed / maxQuotaPerAlias) * 100
          );

          // subtract the % from 30d and round up with min 1 day
          // (min 1 prevents deleting all Trash/Junk at 100% storage)
          days = Math.max(Math.round(30 * (1 - percentageUsed / 100)), 1);
        }

        {
          // Batch the DELETE in chunks of TRASH_PURGE_BATCH_SIZE rows to
          // avoid blocking the event loop for seconds on large mailboxes
          // (each row's mimeTree is decoded to release its attachments).
          const selectSql = builder.build({
            type: 'select',
            table: 'Messages',
            fields: ['_id'],
            condition: {
              $or: [
                {
                  mailbox: {
                    $in: mailboxes.map((m) => m._id.toString())
                  },
                  exp: 1,
                  rdate: {
                    $lte: new Date().toISOString()
                  }
                },
                {
                  mailbox: {
                    $in: mailboxes.map((m) => m._id.toString())
                  },
                  rdate: {
                    $lte: dayjs().subtract(days, 'days').toDate().toISOString()
                  }
                },
                {
                  mailbox: {
                    $in: mailboxes.map((m) => m._id.toString())
                  },
                  undeleted: 0
                },
                //
                // In the folder for `days` (fewer than its retention as the
                // mailbox fills up).  `rdate` is when the message was put in
                // the folder plus the folder's retention; `created_at` is
                // when it was first stored, which a move keeps, so alone it
                // would purge an old message as soon as it is deleted.
                //
                ...mailboxes.map((m) => ({
                  mailbox: m._id.toString(),
                  created_at: {
                    $lte: dayjs().subtract(days, 'days').toDate().toISOString()
                  },
                  rdate: {
                    $lte: dayjs()
                      .subtract(days, 'days')
                      .add(m.retention || 0, 'ms')
                      .toDate()
                      .toISOString()
                  }
                }))
              ]
            },
            limit: TRASH_PURGE_BATCH_SIZE
          });
          const purged = [];
          // eslint-disable-next-line no-constant-condition
          while (true) {
            // Wrap SELECT+DELETE in a transaction so the FTS5 trigger
            // fires atomically and no other operation can interleave
            // on this db handle during the setImmediate yield.
            if (!db.open) return;
            db.exec('BEGIN IMMEDIATE');
            let ids;
            try {
              ids = db.prepare(selectSql.query).pluck().all(selectSql.values);
              if (ids.length === 0) {
                db.exec('COMMIT');
                break;
              }

              const placeholders = ids.map(() => '?').join(',');
              const deleted = db
                .prepare(
                  `DELETE FROM "Messages" WHERE "_id" IN (${placeholders}) RETURNING "_id", "mailbox", "uid", "thread", "unseen", "magic", "mimeTree"`
                )
                .all(...ids);

              //
              // Release the attachments of the purged messages in the same
              // transaction, like EXPUNGE does (helpers/imap/on-expunge.js).
              // Previously the rows were deleted without decrementing the
              // attachment reference counts, so their attachments could
              // never be freed and the mailbox never shrank.
              //
              releasePurgedAttachments(db, deleted, session);

              db.exec('COMMIT');

              for (const m of deleted) {
                purged.push({
                  _id: m._id,
                  mailbox: m.mailbox,
                  uid: m.uid,
                  thread: m.thread,
                  unseen: m.unseen
                });
              }
            } catch (batchErr) {
              try {
                db.exec('ROLLBACK');
              } catch {}

              // earlier batches were committed
              notifyPurgedMessages(instance, session, mailboxes, purged);
              throw batchErr;
            }

            // Yield to event loop between batches
            if (ids.length >= TRASH_PURGE_BATCH_SIZE) {
              await new Promise((resolve) => {
                setImmediate(resolve);
              });
              if (!db.open) {
                notifyPurgedMessages(instance, session, mailboxes, purged);
                return;
              }
            } else {
              break;
            }
          }

          notifyPurgedMessages(instance, session, mailboxes, purged);
        }

        //
        // ─── Attachment orphan cleanup (SQL-only) ─────────────────────────
        // Instead of decompressing every message's mimeTree (O(all_messages)
        // brotli decompress + JSON parse), we rely on the reference-counting
        // fields maintained by attachment-storage.js:
        //   counter: decremented on message delete (0 = no references)
        //   magic:   decremented on message delete (0 = no references)
        // Attachments with counter<=0 AND magic<=0 are orphaned and safe
        // to delete.  This reduces a 390s+ operation to <1s.
        //
        const now = new Date().toISOString();
        try {
          if (db.open) {
            db.exec('BEGIN IMMEDIATE');
            try {
              db.prepare(
                `DELETE FROM "Attachments" WHERE "counter" <= 0 AND "magic" <= 0` +
                  ` AND "counterUpdated" <= ?`
              ).run(now);
              db.exec('COMMIT');
            } catch (delErr) {
              try {
                db.exec('ROLLBACK');
              } catch {}

              throw delErr;
            }
          }
        } catch (err) {
          // Non-fatal: orphan cleanup failure doesn't affect correctness
          logger.debug(err, { session, resolver: instance.resolver });
        }

        // Update storage after deleting messages from Trash/Spam/Junk
        // This fixes the bug where deleted messages don't free up storage quota
        updateStorageUsed(session.user.alias_id, instance.client)
          .then()
          .catch((err) =>
            logger.fatal(err, { session, resolver: instance.resolver })
          );
      } // end else (mailboxes.length > 0)

      // Optimize query planner (guard against busy/closed/in-transaction state)
      if (db && db.open && !db.inTransaction) {
        try {
          db.pragma('analysis_limit=400');
          db.pragma('optimize');
        } catch (err) {
          logger.fatal(err, { session, resolver: instance.resolver });
        }
      }
    } catch (err) {
      logger.fatal(err, { session, resolver: instance.resolver });
    }
  }

  if (!trashCheck) {
    const _d = Date.now() - _maint_t0;
    if (_d > 500)
      console.warn(
        '[SLOW_MAINT] pid=%d stage=trashCheck alias=%s duration=%dms',
        process.pid,
        session?.user?.alias_name,
        _d
      );
  }

  //
  // ── FTS5 cleanup or integrity check ──────────────────────────────────────
  // - When FTS5 is disabled: drop Messages_fts and its triggers if they exist
  // - When FTS5 is enabled: verify integrity and rebuild if corrupt
  //
  if (db && db.open && !db.inTransaction) {
    try {
      const hasFts = db.pragma('table_list(Messages_fts)').length > 0;
      if (hasFts && !env.SQLITE_FTS5_ENABLED) {
        // FTS5 is disabled — drop the virtual table and triggers
        try {
          db.exec('DROP TRIGGER IF EXISTS Messages_ai');
          db.exec('DROP TRIGGER IF EXISTS Messages_ad');
          db.exec('DROP TRIGGER IF EXISTS Messages_au');
          db.exec('DROP TABLE IF EXISTS Messages_fts');
        } catch (dropErr) {
          logger.debug(dropErr);
        }
      } else if (hasFts && env.SQLITE_FTS5_ENABLED) {
        // FTS5 is enabled — verify integrity
        try {
          db.exec(
            `INSERT INTO Messages_fts(Messages_fts) VALUES('integrity-check')`
          );
        } catch (ftsErr) {
          // FTS5 index is corrupt — rebuild it from the content table
          if (
            ftsErr.code === 'SQLITE_CORRUPT_VTAB' ||
            (ftsErr.message &&
              ftsErr.message.includes('database disk image is malformed'))
          ) {
            logger.warn('FTS5 index corrupt, rebuilding', {
              alias_id: session.user.alias_id,
              alias_name: session.user.alias_name
            });
            try {
              db.exec(
                `INSERT INTO Messages_fts(Messages_fts) VALUES('rebuild')`
              );
            } catch (rebuildErr) {
              // If rebuild also fails, drop the FTS table entirely
              logger.fatal(rebuildErr, {
                session,
                resolver: instance.resolver
              });
              try {
                db.exec('DROP TRIGGER IF EXISTS Messages_ai');
                db.exec('DROP TRIGGER IF EXISTS Messages_ad');
                db.exec('DROP TRIGGER IF EXISTS Messages_au');
                db.exec('DROP TABLE IF EXISTS Messages_fts');
              } catch {}
            }
          }
        }
      }
    } catch (err) {
      // Non-fatal: don't let FTS check failure block other maintenance
      logger.debug(err);
    }
  }

  //
  // NOTE: we delete thread ids that don't correspond to messages anymore
  //
  _maint_t0 = Date.now();
  if (!threadCheck) {
    try {
      await instance.client.set(
        `thread_check:${session.user.alias_id}`,
        true,
        'PX',
        ms('1d')
      );

      // Batch the DELETE in chunks of 1000 to avoid a full-table-scan
      // NOT IN subquery blocking the event loop for seconds.
      // eslint-disable-next-line no-constant-condition
      while (true) {
        if (!db.open) return;
        db.exec('BEGIN IMMEDIATE');
        let deleted;
        try {
          deleted = db
            .prepare(
              `DELETE FROM Threads WHERE _id IN (` +
                `SELECT t._id FROM Threads t ` +
                `LEFT JOIN Messages m ON m.thread = t._id ` +
                `WHERE m.thread IS NULL LIMIT 1000)`
            )
            .run();
          db.exec('COMMIT');
        } catch (batchErr) {
          try {
            db.exec('ROLLBACK');
          } catch {}

          throw batchErr;
        }

        if (deleted.changes < 1000) break;
        // Yield to event loop between batches
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
        if (!db.open) return;
      }
    } catch (err) {
      logger.fatal(err, { session, resolver: instance.resolver });
    }
  }

  if (!threadCheck) {
    const _d = Date.now() - _maint_t0;
    if (_d > 500)
      console.warn(
        '[SLOW_MAINT] pid=%d stage=threadCheck alias=%s duration=%dms',
        process.pid,
        session?.user?.alias_name,
        _d
      );
  }

  _maint_t0 = Date.now();
  if (!calendarDuplicateCheck) {
    try {
      await instance.client.set(
        `calendar_duplicate_check:${session.user.alias_id}`,
        true,
        'PX',
        ms('30d')
      );

      //
      // get all calendars and delete calendars that have zero events and duplicated name
      // (rudimentary cleanup approach; since new logic will create fresh calendars)
      //
      const calendars = await Calendars.find(instance, session, {});
      if (calendars.length > 0)
        await pMapSeries(calendars, async (calendar) => {
          const [eventCount, calendarCount] = await Promise.all([
            CalendarEvents.countDocuments(instance, session, {
              calendar: calendar._id
            }),
            Calendars.countDocuments(instance, session, {
              name: calendar.name,
              _id: { $ne: calendar._id.toString() }
            })
          ]);

          //
          // if no events and there were other calendars with the same name
          // then we can assume this is simply a duplicate and we can remove it
          // (eventually it will get to the last one that has the same name and not remove it)
          //
          if (eventCount === 0 && calendarCount > 0)
            await Calendars.deleteOne(instance, session, {
              _id: calendar._id
            });
        });
    } catch (err) {
      logger.fatal(err, { session, resolver: instance.resolver });
    }
  }

  if (!calendarDuplicateCheck) {
    const _d = Date.now() - _maint_t0;
    if (_d > 500)
      console.warn(
        '[SLOW_MAINT] pid=%d stage=calendarDuplicateCheck alias=%s duration=%dms',
        process.pid,
        session?.user?.alias_name,
        _d
      );
  }

  //
  // Fix HIGHESTMODSEQ (modifyIndex) for mailboxes where messages have higher modseq
  // This corrects the issue caused by the on-copy.js bug where messages copied from
  // high-activity mailboxes retained their source modseq instead of getting the target
  // mailbox's modifyIndex. Only run once per week.
  //
  _maint_t0 = Date.now();
  if (!highestmodseqCheck) {
    try {
      await instance.client.set(
        `highestmodseq_check:${session.user.alias_id}`,
        true,
        'PX',
        ms('7d')
      );

      // Find all mailboxes
      const mailboxes = await Mailboxes.find(instance, session, {});

      //
      // The highest modseq of any message (one lookup in the modseq index).
      // A mailbox whose modifyIndex is not below it has no message to
      // correct, and the query below reads every message of the mailbox
      // unless it has the (mailbox, uid, modseq) index, which blocks this
      // process for seconds on a large one.
      //
      const highestModseq =
        mailboxes.length > 0
          ? db.prepare('SELECT MAX("modseq") FROM "Messages"').pluck().get()
          : null;

      for (const mailbox of mailboxes) {
        if (!(highestModseq > mailbox.modifyIndex)) continue;

        // Find highest modseq in this mailbox
        const sql = builder.build({
          type: 'select',
          table: 'Messages',
          condition: {
            mailbox: mailbox._id.toString()
          },
          fields: ['modseq'],
          sort: { modseq: -1 },
          limit: 1
        });

        const result = db.prepare(sql.query).get(sql.values);

        if (result && result.modseq > mailbox.modifyIndex) {
          // Update mailbox modifyIndex to match highest message modseq
          const updateSql = builder.build({
            type: 'update',
            table: 'Mailboxes',
            condition: {
              _id: mailbox._id.toString()
            },
            modifier: {
              $set: {
                modifyIndex: result.modseq
              }
            }
          });

          db.prepare(updateSql.query).run(updateSql.values);

          logger.info('Fixed HIGHESTMODSEQ for mailbox', {
            mailbox: mailbox.path,
            oldModifyIndex: mailbox.modifyIndex,
            newModifyIndex: result.modseq,
            difference: result.modseq - mailbox.modifyIndex,
            session
          });
        }
      }
    } catch (err) {
      logger.fatal(err, { session, resolver: instance.resolver });
    }
  }

  if (!highestmodseqCheck) {
    const _d = Date.now() - _maint_t0;
    if (_d > 500)
      console.warn(
        '[SLOW_MAINT] pid=%d stage=highestmodseqCheck alias=%s duration=%dms',
        process.pid,
        session?.user?.alias_name,
        _d
      );
  }

  //
  // Storage format migration: convert attachment bodies from hex to base64
  // This is a one-time migration that saves ~33% storage on attachments
  //
  _maint_t0 = Date.now();
  if (!storageFormatCheck) {
    try {
      await instance.client.set(
        `storage_format_check:${session.user.alias_id}`,
        true,
        'PX',
        ms('30d')
      );

      //
      // The migration is one-time, so a mailbox recorded as migrated is not
      // read again: a pass reads every message and attachment row in one
      // statement each, which on a large mailbox blocks this process for
      // seconds.  (getDatabase checks `alias.has_storage_format_migration`,
      // but the `alias` it is given is `{ id, storage_location }`, so the
      // flag is read here, once the cached check has expired; a flag of its
      // own, since `has_storage_format_migration` was also set after passes
      // that paged past rows and left them in the old format.)
      //
      const isMigrated = await Aliases.exists({
        _id: session.user.alias_id,
        has_storage_format_migration_v2: true
      });

      if (!isMigrated) {
        const {
          migrateStorageFormat
        } = require('#helpers/migrate-storage-format');
        const stats = await migrateStorageFormat(instance, session);

        if (stats.attachmentsMigrated > 0)
          logger.info('Storage format migration completed', {
            session,
            stats
          });

        //
        // Recorded once a pass finds nothing left in the old format (a pass
        // that migrated rows is followed by one more, 30 days later)
        //
        const migrated =
          stats.attachmentsMigrated +
          stats.messagesMigrated +
          stats.mailboxesMigrated;
        const errors = stats.attachmentsErrors + stats.messagesErrors;
        // (a read-only handle is not migrated, see `migrateStorageFormat`)
        if (migrated === 0 && errors === 0 && !db.readonly) {
          try {
            await Aliases.findByIdAndUpdate(session.user.alias_id, {
              $set: {
                has_storage_format_migration: true,
                has_storage_format_migration_v2: true
              }
            });
          } catch (err) {
            logger.warn(err, { session });
          }
        }
      }
    } catch (err) {
      logger.fatal(err, { session, resolver: instance.resolver });
    }
  }

  if (!storageFormatCheck) {
    const _d = Date.now() - _maint_t0;
    if (_d > 500)
      console.warn(
        '[SLOW_MAINT] pid=%d stage=storageFormatCheck alias=%s duration=%dms',
        process.pid,
        session?.user?.alias_name,
        _d
      );
  }

  //
  // Fix CalDAV href values and restore soft-deleted events from the bad patch window.
  // This is a one-time migration that:
  // 1. Clears href for events modified during the window
  // 2. Restores events that were soft-deleted during the window
  //
  _maint_t0 = Date.now();
  if (!caldavHrefCheck) {
    try {
      await instance.client.set(
        `caldav_href_check:${session.user.alias_id}`,
        true,
        'PX',
        ms('30d')
      );

      const stats = await fixCalDAVHref(instance, session);

      if (stats.hrefCleared > 0 || stats.eventsRestored > 0) {
        logger.info('CalDAV href fix and event recovery completed', {
          session,
          stats
        });
      }
    } catch (err) {
      logger.fatal(err, { session, resolver: instance.resolver });
    }
  }

  if (!caldavHrefCheck) {
    const _d = Date.now() - _maint_t0;
    if (_d > 500)
      console.warn(
        '[SLOW_MAINT] pid=%d stage=caldavHrefCheck alias=%s duration=%dms',
        process.pid,
        session?.user?.alias_name,
        _d
      );
  }

  //
  // Backfill dtstart, dtend, and is_recurring columns for CalendarEvents
  // that were created before these columns were added to the schema.
  // This enables SQL-level date filtering in getEventsByDate instead of
  // loading every event and parsing ICS in memory.
  // (only do this once every 30 days per alias)
  //
  _maint_t0 = Date.now();
  if (!calendarDateCheck) {
    try {
      await instance.client.set(
        `calendar_date_check_v2:${session.user.alias_id}`,
        true,
        'PX',
        ms('30d')
      );

      const stats = await backfillCalendarDates(instance, session);

      if (stats.updated > 0 || stats.errors > 0) {
        logger.info('CalendarEvents date backfill completed', {
          session,
          stats
        });
      }
    } catch (err) {
      logger.fatal(err, { session, resolver: instance.resolver });
    }
  }

  if (!calendarDateCheck) {
    const _d = Date.now() - _maint_t0;
    if (_d > 500)
      console.warn(
        '[SLOW_MAINT] pid=%d stage=calendarDateCheck alias=%s duration=%dms',
        process.pid,
        session?.user?.alias_name,
        _d
      );
  }

  //
  // Labels for the keywords of messages stored before keywords became labels
  // (see helpers/backfill-keyword-labels.js), once per mailbox.  The check
  // is marked done only after a full pass: a pass that stopped (a restart,
  // or the handle evicted for a rekey or password reset) runs again on a
  // later open.  One process at a time runs it.
  //
  _maint_t0 = Date.now();
  if (!keywordLabelsCheck) {
    const aliasId = session.user.alias_id;
    try {
      const running = await instance.client.set(
        `keyword_labels_running:${aliasId}`,
        true,
        'PX',
        ms('30m'),
        'NX'
      );
      if (running) {
        try {
          const stats = await backfillKeywordLabels(
            db,
            // (a handle evicted from the map can still be open, held for
            // this maintenance, while a rekey or vacuum copies the file)
            () =>
              !instance.databaseMap?.getRaw ||
              instance.databaseMap.getRaw(aliasId) === db
          );
          if (stats.updated > 0)
            logger.info('Added the labels of message keywords', {
              session,
              stats
            });
          if (stats.complete)
            await instance.client.set(
              `keyword_labels_check:${aliasId}`,
              true,
              'PX',
              ms('365d')
            );
        } finally {
          await instance.client.del(`keyword_labels_running:${aliasId}`);
        }
      }
    } catch (err) {
      logger.fatal(err, { session, resolver: instance.resolver });
    }
  }

  if (!keywordLabelsCheck) {
    const _d = Date.now() - _maint_t0;
    if (_d > 500)
      console.warn(
        '[SLOW_MAINT] pid=%d stage=keywordLabelsCheck alias=%s duration=%dms',
        process.pid,
        session?.user?.alias_name,
        _d
      );
  }

  _maint_t0 = Date.now();
  if (
    !trashCheck ||
    !threadCheck ||
    !vacuumCheck ||
    !calendarDuplicateCheck ||
    !highestmodseqCheck ||
    !storageFormatCheck ||
    !caldavHrefCheck ||
    !calendarDateCheck
  ) {
    try {
      //
      // Ensure that auto vacuum is enabled.
      // Uses the shared safe-swap implementation (helpers/safe-vacuum.js)
      // which performs VACUUM INTO + atomic rename with cross-process
      // quiesce (db_swap_lock + db_cache_evict broadcast) so that stale
      // handles in other workers cannot corrupt the new file.
      //
      if (!db.open) throw new TypeError('database connection is not open');
      const autoVacuumMode = db.pragma('auto_vacuum', { simple: true });
      if (autoVacuumMode !== 1) {
        // get latest from cache in case another connection started a vacuum
        vacuumCheck = boolean(
          await instance.client.get(`vacuum_check:${session.user.alias_id}`)
        );
        if (!vacuumCheck) {
          let result;
          try {
            result = await safeVacuum({
              db,
              dbFilePath,
              aliasId: session.user.alias_id,
              client: instance.client,
              databaseMap: instance.databaseMap,
              session
            });
          } catch (err) {
            // If VACUUM failed, ensure we still have a valid db handle
            if (!db || !db.open) {
              try {
                db = await openDatabaseHandle(dbFilePath, session);
                if (instance.databaseMap)
                  instance.databaseMap.set(alias.id, db);
                session.db = db;
              } catch (reopenErr) {
                reopenErr.isCodeBug = true;
                logger.fatal(reopenErr);
              }
            }

            throw err;
          }

          if (result.swapped) {
            // Reopen the database with the new file
            // (re-applies encryption and pragmas, never leaks on failure)
            db = await openDatabaseHandle(dbFilePath, session);

            // Store reopened db in map and update session
            if (instance.databaseMap) instance.databaseMap.set(alias.id, db);
            session.db = db;

            // Mark migration complete in MongoDB
            // (only after everything succeeded)
            await Aliases.findByIdAndUpdate(session.user.alias_id, {
              $set: { has_auto_vacuum_migration: true }
            });

            // Rate-limit: only set AFTER success so failures can retry
            await instance.client.set(
              `vacuum_check:${session.user.alias_id}`,
              true,
              'PX',
              ms('7d')
            );
          }
        }
      }

      //
      // All applications should run "PRAGMA optimize;" after a schema change,
      // especially after one or more CREATE INDEX statements.
      // <https://www.sqlite.org/pragma.html#pragma_optimize:~:text=All%20applications%20should%20run%20%22PRAGMA%20optimize%3B%22%20after%20a%20schema%20change%2C%20especially%20after%20one%20or%20more%20CREATE%20INDEX%20statements.>
      //
      if (db && db.open && !db.inTransaction) {
        try {
          db.pragma('analysis_limit=400');
          db.pragma('optimize');
        } catch (err) {
          logger.fatal(err, { session, resolver: instance.resolver });
        }
      }
    } catch (err) {
      err.message = `VACUUM failed: ${err.message}`;
      err.isCodeBug = true;
      logger.fatal(err);
    }
  }

  {
    const _d = Date.now() - _maint_t0;
    if (_d > 500)
      console.warn(
        '[SLOW_MAINT] pid=%d stage=vacuum alias=%s duration=%dms',
        process.pid,
        session?.user?.alias_name,
        _d
      );
  }
}

//
// Write the welcome message into the INBOX of a mailbox that was just set up
// for an alias with IMAP (see helpers/append-welcome-message.js).  The
// message goes into the mailbox and is never sent, so nothing reaches the
// recipients the alias forwards to.
//
// Fire-and-forget on the next tick: it appends through the same instance and
// must NOT block the database open path (MongoDB can take seconds).
//
function sendWelcomeMessage(instance, session) {
  setImmediate(() => {
    // lazy-loaded to avoid a require cycle (on-append -> ... -> get-database)
    const appendWelcomeMessage = require('#helpers/append-welcome-message');
    if (!appendWelcomeMessage.enabled) return;
    appendWelcomeMessage(instance, session).catch((err) =>
      logger.warn('Failed to append welcome message', {
        // (refineAndLogError keeps the original message of a code bug here)
        error: err._message || err.message,
        code: err.code,
        alias_id: session?.user?.alias_id
      })
    );
  });
}

//
// Another worker opening the same database (a new one, or a small one: one
// under INITIAL_DB_SIZE takes the open lock on every open) holds it for
// milliseconds, so an open that finds it held tries again every few ms
// for a while, from the start (the handle is then usually cached), instead of
// only after the full second of the retry below.
//
async function getDatabaseWhenOpened(deadline, ...args) {
  for (;;) {
    try {
      return await getDatabase(...args);
    } catch (err) {
      if (!err.isOpenInProgress || Date.now() >= deadline) throw err;
      await delay(OPEN_LOCK_POLL_MS);
    }
  }
}

function retryGetDatabase(...args) {
  // (the first few seconds of the attempts poll so, then the retries are as
  // before)
  const deadline = Date.now() + OPEN_LOCK_WAIT_MS;
  return pRetry(() => getDatabaseWhenOpened(deadline, ...args), {
    retries: 10,
    minTimeout: ms('1s'),
    maxTimeout: ms('1s'),
    factor: 1,

    async onFailedAttempt(error) {
      const instance = args[0];
      const session = args[2];

      //
      // (another worker opening the mailbox is not an error: the open is
      //  tried again, and reported only if the last attempt fails too)
      //
      if (error.isOpenInProgress && error.retriesLeft > 0) return;

      if (isRetryableError(error)) {
        console.error(
          '[ERROR:get-database] retryable error on getDatabase',
          JSON.stringify({
            errName: error?.name,
            errMessage: error?.message?.slice(0, 500),
            errCode: error?.code,
            aliasId: session?.user?.alias_id,
            aliasName: session?.user?.alias_name,
            domainName: session?.user?.domain_name,
            storageLocation: session?.user?.storage_location,
            attemptNumber: error?.attemptNumber
          })
        );
        logger.fatal(error, { session, resolver: instance.resolver });
        return;
      }

      //
      // NOTE: we attempt to check if the password was valid
      //       and if so, then we run a backup, email it to the admin/user
      //       and then run a reset of the database with the valid password
      //       (edge case in case "rekey" operation does not succeed)
      //
      // SQLITE_CORRUPT: brand-new databases (~331KB) can get corrupted when
      // multiple PM2 cluster workers simultaneously open+setupPragma the same
      // file. The distributed lock (Fix 1) prevents future occurrences, but
      // already-corrupted files need recovery via this path.
      //
      if (
        (error.code === 'SQLITE_NOTADB' || error.code === 'SQLITE_CORRUPT') &&
        error.dbFilePath &&
        !error.readonly &&
        !error.customDbFilePath
      ) {
        try {
          //
          // check if password was valid
          //
          if (!session?.user?.alias_id) {
            throw error;
          }

          if (!session?.user?.password) {
            throw error;
          }
          // if (!session?.user?.owner_full_email) throw err;

          // try to fetch most up to date alias object
          const alias = await Aliases.findOne({ id: session.user.alias_id })
            .populate(
              'user',
              `id ${config.userFields.isBanned} ${config.userFields.smtpLimit} email ${config.lastLocaleField} timezone`
            )
            .select('+tokens.hash +tokens.salt +tokens.has_pbkdf2_migration')
            .lean()
            .exec();

          // mirror of `helpers/validate-alias.js`
          // (extra safeguard)
          if (!alias) {
            throw error;
          }

          if (!alias.user) {
            throw error;
          }

          if (alias.user[config.userFields.isBanned]) {
            throw error;
          }

          if (!alias.is_enabled) {
            throw error;
          }

          //
          // Never touch the file while the alias' password is being rotated
          // (rekey or reset): the sqlite-worker may be about to swap it, or
          // the tokens in MongoDB may not yet match the file.  Recovery of
          // the rotation itself (helpers/recover-rekeys.js) settles this.
          //
          if (alias.is_rekey === true) {
            error.isRekeying = true;
            throw error;
          }

          if (alias.name === '*') {
            throw error;
          }

          if (alias.name.startsWith('/')) {
            throw error;
          }

          // mirrors `helpers/on-auth.js`
          // (extra safeguard)
          if (!Array.isArray(alias.tokens) || alias?.tokens?.length === 0) {
            throw error;
          }

          // ensure that the token is valid
          let isValid = false;
          if (alias && Array.isArray(alias.tokens) && alias.tokens.length > 0) {
            isValid = await isValidPassword(
              alias.tokens,
              decrypt(session.user.password),
              alias
            );
          }

          if (!isValid) {
            throw error;
          }

          error.isCodeBug = true;
          error.message = `Password token valid for ${session.user.username} with alias ID ${session.user.alias_id}\n\n ${error.message}`;

          // check if file path was <= initial db size
          try {
            const stats = await fs.promises.stat(error.dbFilePath);
            if (!stats.isFile() || stats.size > config.INITIAL_DB_SIZE) {
              //
              // For files with real data (> INITIAL_DB_SIZE): do NOT delete.
              // Notify domain admins (deduplicated every 72 hours) so they can
              // backup local messages and reset the password.
              //
              if (
                stats.isFile() &&
                stats.size > config.INITIAL_DB_SIZE &&
                session.user.owner_full_email
              ) {
                const corruptAlertKey = `corrupt_alert:${session.user.alias_id}`;
                //
                // Fail-closed: without Redis we cannot deduplicate or
                // throttle notifications across workers, so skip the email
                // entirely to avoid mass duplicate "needs password reset"
                // alerts during a Redis outage.
                //
                let shouldNotify = false;
                if (instance.client) {
                  // Atomic NX: only one worker sends the notification.
                  // Without NX, multiple workers could all send duplicate emails.
                  const notifyAcquired = await instance.client.set(
                    corruptAlertKey,
                    new Date().toISOString(),
                    'PX',
                    ms('72h'),
                    'NX'
                  );
                  if (notifyAcquired) {
                    shouldNotify = true;
                  }
                } else {
                  logger.fatal(
                    new Error(
                      `Corruption notification skipped for ${session.user.username} (${session.user.alias_id}) due to missing Redis connection`
                    )
                  );
                }

                //
                // Fleet-level throttle: never send more than 50 corruption
                // alert emails fleet-wide per hourly bucket.  A mass
                // corruption incident would otherwise email thousands of
                // users at once.
                //
                if (shouldNotify) {
                  const globalAlertKey = `corrupt_alert_global:${dayjs().format(
                    'YYYYMMDDHH'
                  )}`;
                  const firstAlert = await instance.client.set(
                    globalAlertKey,
                    1,
                    'PX',
                    ms('2h'),
                    'NX'
                  );
                  const globalAlertCount = firstAlert
                    ? 1
                    : await instance.client.incr(globalAlertKey);

                  if (globalAlertCount > 50) {
                    shouldNotify = false;
                    logger.fatal(
                      new Error(
                        `Corruption notification for ${session.user.username} (${session.user.alias_id}) skipped: fleet throttle exceeded (${globalAlertCount} alerts this hour)`
                      )
                    );
                  }
                }

                if (shouldNotify) {
                  email({
                    template: 'alert',
                    message: {
                      to: session.user.owner_full_email,
                      bcc: config.alertsEmail,
                      subject: `Action required: mailbox for ${session.user.username} needs password reset`
                    },
                    locals: {
                      message:
                        `<p>The encrypted mailbox for <span class="notranslate text-monospace font-weight-bold">${session.user.username}</span> has been detected as corrupted.</p>` +
                        `<p>Due to connectivity issues, the password was not able to be successfully applied to the encrypted database during initial setup or a recent password change.</p>` +
                        `<p>Please take the following steps:</p>` +
                        `<ol><li>Back up any local messages or mail for this alias.</li>` +
                        `<li>Go to your domain's alias settings and perform a password reset for this alias.</li></ol>` +
                        `<p>If you need assistance, please contact our support team.</p>`
                    }
                  })
                    .then()
                    .catch((err) => logger.fatal(err));
                }
              }

              throw error;
            }

            error.stats = stats;

            //
            // Prevent deletion loop (SQLITE_NOTADB only):
            // If the file was created recently (within 7 days), it was likely
            // just recreated by a previous NOTADB recovery. Deleting it again
            // would create an infinite cycle.
            //
            // For SQLITE_CORRUPT: skip the file age check because these are
            // brand-new databases (minutes old) corrupted by the PM2 race
            // condition — the age check would always block their recovery.
            //
            if (error.code === 'SQLITE_NOTADB') {
              const fileAgeMs = Date.now() - stats.birthtimeMs;
              if (fileAgeMs < ms('7d')) {
                error.message = `SQLITE_NOTADB loop detected for ${
                  session.user.username
                } (${session.user.alias_id}) - db file was created ${Math.round(
                  fileAgeMs / ms('1h')
                )}h ago, refusing to delete again\n\n${error.message}`;
                throw error;
              }
            }
          } catch (err) {
            if (err.code === 'SQLITE_NOTADB' || err.code === 'SQLITE_CORRUPT') {
              throw err;
            }

            logger.debug(err);
            return;
          }

          //
          // Cooldown: additional Redis-based guard to prevent deletion loops.
          // SQLITE_NOTADB: 7-day cooldown (filesystem birthtimeMs unreliable).
          // SQLITE_CORRUPT: 1-hour cooldown (brand-new files, race condition;
          //   shorter TTL allows recovery if corruption recurs after redeploy).
          //
          const isCorrupt = error.code === 'SQLITE_CORRUPT';
          const cooldownKey = isCorrupt
            ? `corrupt_reset:${session.user.alias_id}`
            : `notadb_reset:${session.user.alias_id}`;
          const cooldownTTL = isCorrupt ? ms('1h') : ms('7d');

          if (instance.client) {
            // Atomic NX: only one worker wins the right to delete+recreate.
            // Without NX, multiple workers hitting SQLITE_CORRUPT simultaneously
            // could all pass the check before any sets the cooldown (TOCTOU race),
            // causing concurrent delete+recreate which re-corrupts the file.
            const cooldownAcquired = await instance.client.set(
              cooldownKey,
              new Date().toISOString(),
              'PX',
              cooldownTTL,
              'NX'
            );

            if (!cooldownAcquired) {
              error.message = `${error.code} loop detected (Redis) for ${session.user.username} (${session.user.alias_id}) - db was already reset recently, refusing to delete again\n\n${error.message}`;
              throw error;
            }
          }

          //
          // Move the unreadable file (and its companions) out of the way
          // instead of deleting it, under the per-file mutex so this can
          // never interleave with a rekey/VACUUM swap or an in-progress open
          // of the same file.  Quarantined files are kept for a while
          // (jobs/cleanup-sqlite.js) so that a mailbox that was merely keyed
          // with another password, or damaged in a single page, can still
          // be recovered by hand.
          //
          // Before the file is replaced, no connection to it may exist
          // anywhere: a stale connection that closes later would unlink
          // the fresh file's -wal/-shm files by name (the same proof a
          // rekey performs, see helpers/worker.js).  If exclusivity cannot
          // be proven in time the file is left alone for the next request
          // and the cooldown is released so that request can try again.
          //
          const quarantined = await withDbFileLock(
            error.dbFilePath,
            { purpose: 'recovery' },
            async (fileLock) => {
              const deadline =
                Date.now() + workerConfig.RECOVERY_QUIESCE_TIMEOUT;
              const cleanChecksRequired = fileLock.brokeStale ? 2 : 1;
              let cleanChecks = 0;
              for (;;) {
                if (
                  instance.databaseMap &&
                  typeof instance.databaseMap.evictAndClose === 'function'
                )
                  instance.databaseMap.evictAndClose(session.user.alias_id);
                if (instance.client)
                  await instance.client
                    .publish('db_cache_evict', session.user.alias_id)
                    .catch((err) => logger.debug(err));

                await delay(ms('1s'));

                const leftover = leftoverCompanionFiles(error.dbFilePath);
                if (leftover.length === 0) {
                  cleanChecks++;
                  if (cleanChecks >= cleanChecksRequired) break;
                  await delay(ms('1s'));
                  continue;
                }

                cleanChecks = 0;
                if (Date.now() > deadline) return false;
                await delay(ms('2s'));
              }

              const quarantinedAt = Date.now();
              const quarantinePath = `${error.dbFilePath}.quarantine-${quarantinedAt}`;
              const companions = [];
              for (const suffix of ['', '-wal', '-shm', '-journal']) {
                try {
                  await fs.promises.rename(
                    `${error.dbFilePath}${suffix}`,
                    `${quarantinePath}${suffix}`
                  );
                  if (suffix) companions.push(suffix);
                } catch (err) {
                  if (err.code !== 'ENOENT') {
                    err.isCodeBug = true;
                    throw err;
                  }
                }
              }

              error.quarantinePath = quarantinePath;
              error.quarantinedAt = quarantinedAt;
              error.quarantinedCompanions = companions;
              return true;
            }
          );

          if (!quarantined) {
            if (instance.client)
              await instance.client
                .del(cooldownKey)
                .catch((err) => logger.debug(err));
            error.message = `${error.code} recovery deferred for ${session.user.username} (${session.user.alias_id}) - another connection to the database is still open\n\n${error.message}`;
            throw error;
          }

          //
          // Evict the corrupted handle from the in-memory LRU cache so the
          // retry opens a fresh handle instead of reusing the broken one.
          //
          if (instance.databaseMap) {
            instance.databaseMap.evict(session.user.alias_id);
          }

          //
          // Broadcast cache eviction to ALL workers via Redis pub/sub.
          // Other PM2 cluster workers still have the corrupt handle cached
          // in their local databaseMap. Without this broadcast, those workers
          // continue using the corrupt handle (cachedDb.open === true at line 515),
          // causing repeated SQLITE_CORRUPT errors and potential re-corruption
          // of the newly recreated file.
          //
          if (instance.client) {
            instance.client
              .publish('db_cache_evict', session.user.alias_id)
              .catch((err) => logger.debug(err));
          }

          //
          // Clear all Redis-cached maintenance/migration flags for this alias.
          // When the database is recreated on retry, migrateSchema must run
          // again to create tables, indexes, default folders, etc.
          //
          // Also clear db_open_lock so the retry (and any other blocked workers)
          // can acquire the initialization lock for the fresh database file.
          //
          if (instance.client) {
            await instance.client
              .del(
                `db_open_lock:${session.user.alias_id}`,
                `db_swap_lock:${session.user.alias_id}`,
                `migrate_check:${session.user.alias_id}`,
                `folder_check:${session.user.alias_id}`,
                `trash_check:${session.user.alias_id}`,
                `thread_check:${session.user.alias_id}`,
                `vacuum_check:${session.user.alias_id}`,
                `calendar_duplicate_check:${session.user.alias_id}`,
                `highestmodseq_check:${session.user.alias_id}`,
                `storage_format_check:${session.user.alias_id}`,
                `caldav_href_check:${session.user.alias_id}`,
                `calendar_date_check_v2:${session.user.alias_id}`
              )
              .catch((err) => logger.fatal(err));
          }

          //
          // email admins of the renaming, with what the file looked like
          // (whether the damage is old or new, how much mail it could have
          // held) so the alert can be triaged without a shell on the server
          // (fail-closed: without Redis we cannot deduplicate/throttle
          //  notifications, so skip the email to avoid alert storms)
          //
          if (instance.client) {
            const report = quarantineReport({
              stats: error.stats,
              companions: error.quarantinedCompanions,
              now: error.quarantinedAt,
              processStartedAt: Date.now() - process.uptime() * 1000
            });
            email({
              template: 'alert',
              message: {
                to: config.alertsEmail,
                subject: `Database backup fix for ${session.user.username} (${session.user.alias_id})`
              },
              locals: {
                message: `<p>${encode(
                  error.dbFilePath
                )}</p><p>Quarantined as ${encode(
                  error.quarantinePath
                )}</p><ul>${report
                  .map((line) => `<li>${encode(line)}</li>`)
                  .join('')}</ul><hr /><pre><code>${encode(
                  safeStringify(error.stats, null, 2)
                )}</code></pre><pre><code>${encode(
                  safeStringify(parseErr(error), null, 2)
                )}</code></pre>`
              }
            })
              .then()
              .catch((err) => logger.fatal(err));
          } else {
            logger.fatal(
              new Error(
                `Database backup fix notification skipped for ${session.user.username} (${session.user.alias_id}) due to missing Redis connection`
              )
            );
          }

          // return here so we can retry and it will re-create database
          return;
        } catch (err) {
          // this should email admins via `isCodeBug` setting to `true`
          err.message = `Password token valid for ${session.user.username} with alias ID ${session.user.alias_id}\n\n ${err.message}`;
          err.isCodeBug = true;
          err.original_error = parseErr(error);
          logger.fatal(err, { session, resolver: instance.resolver });
        }
      } else {
        console.error(
          '[ERROR:get-database] non-retryable database error',
          JSON.stringify({
            errName: error?.name,
            errMessage: error?.message?.slice(0, 500),
            errCode: error?.code,
            aliasId: session?.user?.alias_id,
            aliasName: session?.user?.alias_name,
            domainName: session?.user?.domain_name,
            storageLocation: session?.user?.storage_location,
            dbFilePath: error?.dbFilePath
          })
        );
        logger.fatal(error, { session, resolver: instance.resolver });
      }

      throw error;
    }
  });
}

// with SQLITE_STMT_TIMERS=true the time spent here (open, key derivation and
// retries) is added to the current request, see `helpers/stmt-timers.js`
function timedGetDatabase(...args) {
  return stmtTimers.timeDb(() => retryGetDatabase(...args));
}

module.exports = stmtTimers.enabled ? timedGetDatabase : retryGetDatabase;
