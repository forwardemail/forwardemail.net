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

const MessageHandler = require('@zone-eu/wildduck/lib/message-handler');
const POP3Server = require('@zone-eu/wildduck/lib/pop3/server');
const RateLimiter = require('async-ratelimiter');
const pify = require('pify');

const AttachmentStorage = require('#helpers/attachment-storage');
const POP3Notifier = require('#helpers/imap-notifier');
const Indexer = require('#helpers/indexer');
const config = require('#config');
const createTangerine = require('#helpers/create-tangerine');
// eslint-disable-next-line import/no-unassigned-import
require('#helpers/polyfill-towellformed');
const env = require('#config/env');
const getTLSOptions = require('#helpers/get-tls-options');
const pop3 = require('#helpers/pop3');

// Force enable TLS 1.0 (if node_args approach is not used, safety net)
if (env.POP3_TLS_MIN_VERSION === 'TLSv1') {
  tls.DEFAULT_MIN_VERSION = 'TLSv1';
}

const logger = require('#helpers/logger');
const onAuth = require('#helpers/on-auth');
const onConnect = require('#helpers/on-connect');
const refreshSession = require('#helpers/refresh-session');

//
// TODO: we need to wrap top and add to parse-payload for all handlers
//
class POP3 {
  constructor(
    options = {},
    secure = env.POP3_PORT === 995 ||
      env.POP3_PORT === 2995 ||
      env.POP3_PORT === 2110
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
    //   (backward-compatible legacy port 2110)
    // - Use 'strict' profile for all other ports (passes internet.nl)
    //
    const isLegacyTLS =
      env.POP3_TLS_MIN_VERSION === 'TLSv1' ||
      env.POP3_TLS_MIN_VERSION === 'TLSv1.1';

    const server = new POP3Server({
      secure,
      secured: false,
      disableSTARTTLS: secure,
      ignoreSTARTTLS: !secure,
      useProxy: false,
      ignoredHosts: [],
      socketTimeout: config.socketTimeout,
      // <https://brooker.co.za/blog/2024/05/09/nagle.html>
      // <https://nodejs.org/api/net.html#netcreateserveroptions-connectionlistener>
      noDelay: true,
      // TODO: submit PR to add ability to customize version string
      disableVersionString: true,
      id: {
        name: os.hostname(),
        version: config.pkg.version,
        //
        // NOTE: version and vendor not used right now since `disableVersionString`
        //       and existing WildDuck POP3 server doesn't let you customize version string (yet)
        //
        vendor: config.pkg.author
      },
      logger: this.logger,

      // <https://github.com/nodemailer/wildduck/issues/635>
      // <https://github.com/nodemailer/wildduck/blob/b9349f6e8315873668d605e6567ced2d7b1c0c80/imap-core/lib/imap-server.js#L413-L419>
      SNICallback(servername, cb) {
        cb(null, server.secureContext.get(servername));
      },

      //
      // Hardened TLS configuration
      // - 'strict' profile for public-facing ports (passes internet.nl)
      // - 'compat' profile for legacy backward-compatible ports (TLS 1.0)
      //
      ...getTLSOptions({
        profile: isLegacyTLS ? 'compat' : 'strict',
        ...(env.POP3_TLS_MIN_VERSION
          ? { minVersion: env.POP3_TLS_MIN_VERSION }
          : {}),
        ...(env.POP3_TLS_MAX_VERSION
          ? { maxVersion: env.POP3_TLS_MAX_VERSION }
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
    server.loggelf = (...args) => this.logger.debug(...args);

    onConnect.limitUnauthenticated.call(this, server);
    server.onAuth = onAuth.bind(this);
    server.onListMessages = pop3.onListMessages.bind(this);
    server.onFetchMessage = pop3.onFetchMessage.bind(this);
    server.onUpdate = pop3.onUpdate.bind(this);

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

    //
    // the notifier is utilized in the POP3 connection (see `wildduck/imap-core/lib/imap-connection.js`)
    // in order to `getUpdates` and send them over the socket (e.g. `EXIST`, `EXPUNGE`, `FETCH`)
    // <https://github.com/nodemailer/wildduck/issues/509>
    //
    server.notifier = new POP3Notifier({
      publisher: this.client,
      subscriber: this.subscriber
    });

    this.server = server;
    this.refreshSession = refreshSession.bind(this);
    this.listen = this.listen.bind(this);
    this.close = this.close.bind(this);

    //
    // Subscribe to `sqlite_auth_reset` so that when a user changes
    // their alias password the shared Redis auth cache is immediately
    // evicted and active POP3 sessions are disconnected.
    //
    if (this.subscriber) {
      this.subscriber.subscribe('sqlite_auth_reset');
      this.subscriber.on('message', (channel, aliasId) => {
        if (channel !== 'sqlite_auth_reset') return;
        // Evict cached auth across all processes via Redis
        onAuth.clearAuthCache(this.client, aliasId).catch((err) => {
          logger.debug('clearAuthCache error', { err });
        });

        // Disconnect active POP3 sessions for this alias
        if (this.server?.connections) {
          for (const connection of this.server.connections) {
            if (connection?.session?.user?.alias_id !== aliasId) continue;
            connection.send('-ERR Password was changed');
            setImmediate(() => connection.close());
          }
        }
      });
    }
  }

  async listen(port = env.POP3_PORT, host = '::', ...args) {
    await pify(this.server.listen).bind(this.server)(port, host, ...args);
  }

  async close() {
    if (this.subscriber) this.subscriber.unsubscribe('sqlite_auth_reset');
    if (this.server.notifier) this.server.notifier.close();
    await pify(this.server.close).bind(this.server)();
  }
}

module.exports = POP3;
