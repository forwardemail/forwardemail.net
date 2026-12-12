/*
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * This file incorporates work covered by the following copyright and
 * permission notice:
 *
 *   WildDuck Mail Agent is licensed under the European Union Public License 1.2 or later.
 *   https://github.com/nodemailer/wildduck
 */

const fs = require('node:fs');
const os = require('node:os');
const tls = require('node:tls');
const { setTimeout: setTimeoutPromise } = require('node:timers/promises');

const MessageHandler = require('@zone-eu/wildduck/lib/message-handler');
const RateLimiter = require('async-ratelimiter');
const bytes = require('@forwardemail/bytes');
const mongoose = require('mongoose');
const pRetry = require('p-retry');
const pWaitFor = require('p-wait-for');
const pify = require('pify');
const ms = require('ms');
// const safeStringify = require('fast-safe-stringify');
const { IMAPServer } = require('@zone-eu/wildduck/imap-core');
const idleCommand = require('@zone-eu/wildduck/imap-core/lib/commands/idle');

const Aliases = require('#models/aliases');
const AttachmentStorage = require('#helpers/attachment-storage');
const IMAPNotifier = require('#helpers/imap-notifier');
const Indexer = require('#helpers/indexer');
// eslint-disable-next-line import/no-unassigned-import
require('#helpers/harden-imap-core');
const config = require('#config');
const createTangerine = require('#helpers/create-tangerine');
// eslint-disable-next-line import/no-unassigned-import
require('#helpers/polyfill-towellformed');
const env = require('#config/env');
const getApnMailCert = require('#helpers/get-apn-mail-cert');
const getTLSOptions = require('#helpers/get-tls-options');
const imap = require('#helpers/imap');
const getBackupSweepDelay = require('#helpers/backup-sweep-delay');
const acquireBackupDedup = require('#helpers/acquire-backup-dedup');

// Force enable TLS 1.0 (if node_args approach is not used, safety net)
if (env.IMAP_TLS_MIN_VERSION === 'TLSv1') {
  tls.DEFAULT_MIN_VERSION = 'TLSv1';
}

//
// IDLE lasts until the client ends it or the connection closes.
//
// imap-core ends IDLE after 30 minutes and closes the connection.
// Thunderbird never ends IDLE to start it again (RFC 2177 asks clients to,
// every 29 minutes) and does not reconnect when the server closes it, so new
// mail only showed after clicking a folder
// <https://bugzilla.mozilla.org/show_bug.cgi?id=468490>
//
// A connection that died is still found: while idling, each `socketTimeout`
// of silence sends "* OK Still here" (see `_onTimeout` in imap-connection.js).
// (no timer, as one left running would keep a closed connection in memory)
//
idleCommand.handler = function (command, callback, next) {
  this._nextHandler = (token, next) => {
    this._nextHandler = false;
    this.idling = false;
    next(); // keep the parser flowing

    if (token.toUpperCase().trim() !== 'DONE')
      return callback(
        new Error(`Invalid Idle continuation (${JSON.stringify(token)})`)
      );

    callback(null, { response: 'OK', message: 'IDLE terminated' });
  };

  this.idling = true;
  this.send('+ idling');
  this.emitNotifications(); // emit any pending notifications

  // resume the input parser now, as the response comes after DONE
  return next();
};

const isRetryableError = require('#helpers/is-retryable-error');
const logger = require('#helpers/logger');
const onAuth = require('#helpers/on-auth');
const onConnect = require('#helpers/on-connect');
const refreshSession = require('#helpers/refresh-session');

//
// TODO: handle translation of the folder names (similar to wildduck)
// TODO: send welcome email to user in their sqlite dbs
// TODO: when user deletes account then also purge sqlite databases and backups

// TODO: search filters like has:attachment
// TODO: run validate() on all docs before 'update' and 'insert'
// TODO: mx server forwarding (e.g. can forward to another mailserver such as gmail)
// TODO: enforce maxDownload and maxUpload
// TODO: each R2 bucket seems like it's 18 TB max?
// TODO: use error.cause instead of `original_error` or some other stuff
//       <https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Error/cause>

// TODO: future items
// - [ ] contacts
// - [ ] remove setImmediate from SMTP server
// - [ ] remove or enforce maxTimeMS for all imap handlers
// - [ ] projection on all handlers (instead of returning entire document)
// - [ ] allow aliases to configure retention in the future (default is 0)

// TODO: urgent items
// - [ ] when users delete their account then delete all Emails, Messages, Attachments, Threads, and Mailboxes in the system (make this both a job and hook on delete)
// - [ ] auto expunge in bree job when message gets a Deleted flag
// - [ ] message.exp needs to be deleted after time (message.rtime) via background job
// - [ ] mailboxes with retention not 0 need all messages purged after that time
// - [ ] messages expunged need removed after retention time

// TODO: other items
// - [ ] axe should parse out streams

class IMAP {
  constructor(
    options = {},
    secure = env.IMAP_PORT === 993 ||
      env.IMAP_PORT === 2993 ||
      env.IMAP_PORT === 2143
  ) {
    this.client = options.client;
    this.subscriber = options.subscriber;
    this.wsp = options.wsp;

    this.resolver = createTangerine(this.client, logger);

    //
    // NOTE: hard-coded values for now (switch to env later)
    //       (current limit is 10 failed login attempts per hour)
    //
    this.rateLimiter = new RateLimiter({
      db: this.client,
      max: config.smtpLimitMessages,
      duration: config.smtpLimitDuration,
      namespace: config.smtpLimitNamespace
    });

    this.logger = logger;

    //
    // Determine TLS profile:
    // - Use 'compat' profile when TLS 1.0 is explicitly enabled
    //   (backward-compatible legacy port 2143)
    // - Use 'strict' profile for all other ports (passes internet.nl)
    //
    const isLegacyTLS =
      env.IMAP_TLS_MIN_VERSION === 'TLSv1' ||
      env.IMAP_TLS_MIN_VERSION === 'TLSv1.1';

    const server = new IMAPServer({
      //
      // XAPPLEPUSHSERVICE (iOS Mail push) needs our Apple-issued Mail push
      // certificate (APNS_MAIL_CERT_PATH); without it the capability is not
      // advertised and iOS falls back to fetching
      //
      aps: {
        enabled: Boolean(getApnMailCert())
      },
      secure,
      secured: false,
      disableSTARTTLS: secure,
      ignoreSTARTTLS: !secure,
      useProxy: false,
      socketTimeout: config.socketTimeout,
      // <https://brooker.co.za/blog/2024/05/09/nagle.html>
      // <https://nodejs.org/api/net.html#netcreateserveroptions-connectionlistener>
      noDelay: true,
      ignoredHosts: [],
      id: {
        name: os.hostname(),
        version: config.pkg.version,
        vendor: config.pkg.author
      },
      logger: this.logger,
      maxMessage: bytes(env.SMTP_MESSAGE_MAX_SIZE),

      // NOTE: we don't need this since we have custom logic
      // settingsHandler: imap.settingsHandler.bind(this)

      enableCompression: true,
      skipFetchLog: false,

      // <https://github.com/nodemailer/wildduck/issues/635>
      // <https://github.com/nodemailer/wildduck/blob/b9349f6e8315873668d605e6567ced2d7b1c0c80/imap-core/lib/imap-server.js#L413-L419>
      SNICallback(servername, cb) {
        cb(null, server.secureContext.get(servername));
      },

      logoutMessages: ['Logging out'],

      //
      // Hardened TLS configuration
      // - 'strict' profile for public-facing ports (passes internet.nl)
      // - 'compat' profile for legacy backward-compatible ports (TLS 1.0)
      //
      ...getTLSOptions({
        profile: isLegacyTLS ? 'compat' : 'strict',
        ...(env.IMAP_TLS_MIN_VERSION
          ? { minVersion: env.IMAP_TLS_MIN_VERSION }
          : {}),
        ...(env.IMAP_TLS_MAX_VERSION
          ? { maxVersion: env.IMAP_TLS_MAX_VERSION }
          : {})
      }),

      // keys (production only)
      ...(config.env === 'production'
        ? {
            key: fs.readFileSync(env.WEB_SSL_KEY_PATH),
            cert: fs.readFileSync(env.WEB_SSL_CERT_PATH),
            ca: fs.readFileSync(env.WEB_SSL_CA_PATH)
          }
        : {})
    });

    // override logger
    server.logger = this.logger;
    server.loggelf = () => {}; // (...args) => this.logger.debug(...args);

    onConnect.limitUnauthenticated.call(this, server);
    server.onAuth = onAuth.bind(this);
    server.onAppend = imap.onAppend.bind(this);
    server.onCopy = imap.onCopy.bind(this);
    server.onCreate = imap.onCreate.bind(this);
    server.onDelete = imap.onDelete.bind(this);
    server.onExpunge = imap.onExpunge.bind(this);
    server.onFetch = imap.onFetch.bind(this);
    server.onGetQuota = imap.onGetQuota.bind(this);
    server.onGetQuotaRoot = imap.onGetQuotaRoot.bind(this);
    server.onList = imap.onList.bind(this);
    server.onLsub = imap.onLsub.bind(this);
    server.onMove = imap.onMove.bind(this);
    server.onOpen = imap.onOpen.bind(this);
    server.onRename = imap.onRename.bind(this);
    server.onSearch = imap.onSearch.bind(this);
    server.onStatus = imap.onStatus.bind(this);
    server.onStore = imap.onStore.bind(this);
    server.onSubscribe = imap.onSubscribe.bind(this);
    server.onUnsubscribe = imap.onUnsubscribe.bind(this);
    server.onXAPPLEPUSHSERVICE = imap.onXAPPLEPUSHSERVICE.bind(this);

    // kind of hacky but I filed a GH issue
    // <https://github.com/nodemailer/smtp-server/issues/135>
    server.address = server.server.address.bind(server.server);

    server.on('error', (err) => {
      logger.error(err);
    });

    this.attachmentStorage = new AttachmentStorage();

    this.indexer = new Indexer({ attachmentStorage: this.attachmentStorage });

    // override message handler to provider our own `indexer`
    this.prepareMessage = (options) => {
      return MessageHandler.prototype.prepareMessageAsync.call(
        {
          indexer: this.indexer,
          normalizeSubject: MessageHandler.prototype.normalizeSubject,
          generateIndexedHeaders:
            MessageHandler.prototype.generateIndexedHeaders
        },
        options
      );
    };

    // every day attempt to run a backup on the connected users
    // (initial auth may attempt to backup, but could fail)
    this.backupConnections = this.backupConnections.bind(this);
    this._backupTimer = setTimeout(() => {
      this.backupConnections();
    }, getBackupSweepDelay());
    this._isClosing = false;

    // listen for websocket write stream
    this.wsp.onUnpackedMessage.addListener(async (data) => {
      try {
        if (
          typeof data === 'object' &&
          typeof data.uuid === 'string' &&
          typeof data.session_id === 'string' &&
          typeof data.alias_id === 'string' &&
          data.payload !== undefined
        ) {
          for (const connection of this.server.connections) {
            if (
              connection?.id !== data.session_id ||
              connection?.session?.user?.alias_id !== data.alias_id
            )
              continue;

            if (Array.isArray(data.payload)) {
              for (const payload of data.payload) {
                connection.session.writeStream.write(payload);
              }
            } else {
              connection.session.writeStream.write(data.payload);
            }

            // attempt to send the request 3x
            await pRetry(
              async () => {
                await pWaitFor(
                  async () => {
                    try {
                      await this.wsp.open();
                      return true;
                    } catch (err) {
                      logger.debug(err);
                      return false;
                    }
                  },
                  { timeout: ms('15s') }
                );

                this.wsp.send(data.uuid);
              },
              {
                retries: 2,
                onFailedAttempt(err) {
                  logger.error(err);

                  if (isRetryableError(err)) {
                    return;
                  }

                  throw err;
                }
              }
            );
            break;
          }
        }
      } catch (err) {
        logger.fatal(err);
      }
    });

    //
    // the notifier is utilized in the IMAP connection (see `wildduck/imap-core/lib/imap-connection.js`)
    // in order to `getUpdates` and send them over the socket (e.g. `EXIST`, `EXPUNGE`, `FETCH`)
    // <https://github.com/nodemailer/wildduck/issues/509>
    //
    server.notifier = new IMAPNotifier({
      publisher: this.client,
      subscriber: this.subscriber
    });

    this.subscriber.on('message', async (channel, id) => {
      if (
        // channel !== 'sqlite_auth_request' &&
        channel !== 'sqlite_auth_reset' &&
        channel !== 'sqlite_sync_request' &&
        channel !== 'pgp_reload' &&
        channel !== 'smime_reload'
      )
        return;
      try {
        if (typeof id !== 'string' || !mongoose.isObjectIdOrHexString(id))
          throw new TypeError('Alias ID missing');

        //
        // A message was delivered to the alias's temporary mailbox (see
        // helpers/parse-payload.js): sync it with the credentials of a session
        // here, the sync appends it and notifies every session (e.g. EXISTS
        // for clients in IDLE), so one session per process is enough (syncs
        // of an alias run one at a time, see helpers/sync-temporary-mailbox)
        //
        if (channel === 'sqlite_sync_request') {
          // (each signed-in connection listens for its alias, see
          //  `setupNotificationListener` in imap-connection.js, so most
          //  deliveries cluster-wide are for an alias with none here)
          if (this.server.notifier._listeners.listenerCount(id) === 0) return;
          for (const connection of this.server.connections) {
            if (connection?.session?.user?.alias_id !== id) continue;
            await this.wsp.request(
              { action: 'sync', session: { user: connection.session.user } },
              0
            );
            break;
          }

          return;
        }

        if (channel === 'sqlite_auth_reset') {
          // Evict cached auth for this alias so the old password
          // cannot be used on subsequent requests (across all processes).
          onAuth.clearAuthCache(this.client, id).catch((err) => {
            this.logger.debug('clearAuthCache error', { err });
          });

          for (const connection of this.server.connections) {
            if (connection?.session?.user?.alias_id !== id) continue;
            connection.clearNotificationListener();
            connection.send('* BYE Password was changed');
            setImmediate(() => connection.close());
          }

          return;
        }

        // sqlite_auth_request disabled — auth is handled directly
        // if (channel === 'sqlite_auth_request') {
        //   for (const connection of this.server.connections) {
        //     if (connection?.session?.user?.alias_id === id) {
        //       this.client.publish(
        //         'sqlite_auth_response',
        //         safeStringify(connection.session.user)
        //       );
        //       break;
        //     }
        //   }
        //   return;
        // }

        if (channel === 'pgp_reload') {
          const alias = await Aliases.findById(id)
            .select('has_pgp public_key')
            .lean()
            .exec();
          if (alias) {
            for (const connection of this.server.connections) {
              if (connection?.session?.user?.alias_id !== id) continue;
              connection.session.user.alias_has_pgp = alias.has_pgp;
              connection.session.user.alias_public_key = alias.public_key;
            }
          }

          return;
        }

        if (channel === 'smime_reload') {
          const alias = await Aliases.findById(id)
            .select('has_smime smime_certificate')
            .lean()
            .exec();
          if (alias) {
            for (const connection of this.server.connections) {
              if (connection?.session?.user?.alias_id !== id) continue;
              connection.session.user.alias_has_smime = alias.has_smime;
              connection.session.user.alias_smime_certificate =
                alias.smime_certificate;
            }
          }

          return;
        }

        throw new TypeError(`Unknown channel ${channel}`);
      } catch (err) {
        this.logger.error(err);
      }
    });

    this.server = server;
    this.refreshSession = refreshSession.bind(this);
    this.listen = this.listen.bind(this);
    this.close = this.close.bind(this);
  }

  async backupConnections() {
    try {
      if (this._isClosing) return;
      if (!this?.server?.connections || this.server.connections.size === 0) {
        this._backupTimer = setTimeout(() => {
          this.backupConnections();
        }, getBackupSweepDelay());
        return;
      }

      const ids = new Set();

      for (const connection of this.server.connections) {
        if (!connection?.session?.user?.alias_id) continue;
        // (an alias without IMAP has no mailbox, see helpers/imap/index.js)
        if (connection.session.user.alias_has_imap === false) continue;
        if (ids.has(connection.session.user.alias_id)) continue;
        ids.add(connection.session.user.alias_id);

        try {
          // iterate in series with delay to prevent piscina worker flooding
          //
          // only dispatch when the shared SQLite worker is idle and this
          // alias has not already been backed up today.  acquireBackupDedup
          // checks `sqlite_worker_busy` and takes the daily claim, the same
          // gate on-auth uses (see helpers/acquire-backup-dedup.js and
          // sqlite-worker.js updateBusyCounter).  Without it the daily sweep
          // bypassed that gate, so every connected alias across every server
          // flooded the one worker pool at once; each backup held its alias
          // swap lock while it copied, and live IMAP/POP3/webmail opens then
          // blocked on that lock (SQLITE_BUSY).  The 1s delay below only
          // paced one process, not the shared pool.
          const claimed = await acquireBackupDedup(
            this.client,
            connection.session.user.alias_id
          );

          if (claimed)
            await this.wsp.request({
              action: 'backup',
              backup_at: new Date().toISOString(),
              session: { user: connection.session.user }
            });

          await setTimeoutPromise(ms('1s'));
        } catch (err) {
          this.logger.debug(err, { session: connection.session.user });
        }
      }

      this._backupTimer = setTimeout(() => {
        this.backupConnections();
      }, getBackupSweepDelay());
    } catch (err) {
      this.logger.fatal(err);
    }
  }

  async listen(port = env.IMAP_PORT, host = '::', ...args) {
    // this.subscriber.subscribe('sqlite_auth_request');
    this.subscriber.subscribe(
      'sqlite_auth_reset',
      'sqlite_sync_request',
      'pgp_reload',
      'smime_reload'
    );
    await pify(this.server.listen).bind(this.server)(port, host, ...args);
  }

  async close() {
    this._isClosing = true;
    if (this._backupTimer) {
      clearTimeout(this._backupTimer);
      this._backupTimer = null;
    }

    // this.subscriber.unsubscribe('sqlite_auth_request');
    this.subscriber.unsubscribe(
      'sqlite_auth_reset',
      'sqlite_sync_request',
      'pgp_reload',
      'smime_reload'
    );
    if (this.server.notifier) this.server.notifier.close();
    await pify(this.server.close).bind(this.server)();
  }
}

module.exports = IMAP;
