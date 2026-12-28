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
const path = require('node:path');
const { Buffer } = require('node:buffer');
const net = require('node:net');
const { createHash, randomUUID } = require('node:crypto');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const { setTimeout } = require('node:timers/promises');

const Axe = require('axe');
const bytes = require('@forwardemail/bytes');
const dayjs = require('dayjs-with-plugins');
const getStream = require('get-stream');
const ip = require('ip');
// const isCI = require('is-ci');
const ms = require('ms');
const nodemailer = require('nodemailer');
const openpgp = require('openpgp');
const pWaitFor = require('p-wait-for');
const splitLines = require('split-lines');
const pify = require('pify');
const test = require('ava');
const { ImapFlow } = require('imapflow');
const { ReplyError } = require('ioredis');
const { Semaphore } = require('@shopify/semaphore');
const { SqliteError } = require('better-sqlite3-multiple-ciphers');

const utils = require('../utils');
const SQLite = require('../../sqlite-server');
const IMAP = require('../../imap-server');
const SMTP = require('../../smtp-server');
const _ = require('#helpers/lodash');

const Aliases = require('#models/aliases');
const Attachments = require('#models/attachments');
const Domains = require('#models/domains');
const Emails = require('#models/emails');
const TemporaryMessages = require('#models/temporary-messages');
const Mailboxes = require('#models/mailboxes');
const SieveScripts = require('#models/sieve-scripts');
const onAppend = require('#helpers/imap/on-append');
const onCopy = require('#helpers/imap/on-copy');
const onMove = require('#helpers/imap/on-move');
const Messages = require('#models/messages');
const config = require('#config');
const env = require('#config/env');
const createWebSocketAsPromised = require('#helpers/create-websocket-as-promised');
const getDatabase = require('#helpers/get-database');
const getPathToDatabase = require('#helpers/get-path-to-database');
const openDatabaseHandle = require('#helpers/open-database-handle');
const { vacuum } = require('#helpers/worker');
const { encrypt } = require('#helpers/encrypt-decrypt');
const { encoder } = require('#helpers/encoder-decoder');
const { getBandwidthUsage } = require('#helpers/bandwidth-limiter');
const createPassword = require('#helpers/create-password');
const IMAPError = require('#helpers/imap-error');
const getTemporaryDatabase = require('#helpers/get-temporary-database');
const syncTemporaryMailbox = require('#helpers/sync-temporary-mailbox');
const { getAuthCacheKey } = require('#helpers/on-auth');
// dynamically import get-port
let getPort;
import('get-port').then((obj) => {
  getPort = obj.default;
});

const semaphore = new Semaphore(2);

const logger = new Axe({ silent: true });
const IP_ADDRESS = ip.address();

// storage used of a new mailbox: the database file plus the WAL and shared
// memory files SQLite keeps next to it (all counted in storage used)
const FRESH_MAILBOX_MAX_SIZE = config.INITIAL_DB_SIZE + 4 * 1024 * 1024;
const tls = { rejectUnauthorized: false };

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(async (t) => {
  t.context.permit = await semaphore.acquire();
  await utils.setupFactories(t);
  await utils.setupRedisClient(t);
  const secure = false;
  t.context.secure = secure;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  const sqlitePort = await getPort();
  const sqlite = new SQLite({
    client: t.context.client,
    subscriber: t.context.subscriber
  });
  t.context.sqlite = sqlite;
  await sqlite.listen(sqlitePort);
  const wsp = createWebSocketAsPromised({
    port: sqlitePort
  });
  await wsp.open();
  t.context.wsp = wsp;
  const imap = new IMAP(
    { client: t.context.client, subscriber: t.context.subscriber, wsp },
    secure
  );
  t.context.port = port;
  t.context.server = await imap.listen(port);
  t.context.imap = imap;

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
    })
    .create();

  await t.context.paymentFactory
    .withState({
      user: user._id,
      amount: 300,
      invoice_at: dayjs().startOf('day').toDate(),
      method: 'free_beta_program',
      duration: ms('30d'),
      plan: user.plan,
      kind: 'one-time'
    })
    .create();

  t.context.user = await user.save();

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      resolver: imap.resolver,
      has_smtp: true
    })
    .create();

  t.context.domain = domain;

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email],
      has_imap: true
    })
    .create();

  const pass = await alias.createToken();
  t.context.pass = pass;

  // spoof session
  t.context.session = {
    remoteAddress: IP_ADDRESS,
    user: {
      id: alias.id,
      username: `${alias.name}@${domain.name}`,
      alias_id: alias.id,
      alias_name: alias.name,
      domain_id: domain.id,
      domain_name: domain.name,
      password: encrypt(pass),
      storage_location: alias.storage_location,
      alias_has_pgp: alias.has_pgp,
      alias_public_key: alias.public_key,
      locale: 'en',
      owner_full_email: `${alias.name}@${domain.name}`
    }
  };

  await wsp.request(
    {
      action: 'setup',
      session: t.context.session
    },
    0
  );

  t.context.alias = await alias.save();

  // spoof dns records
  const map = new Map();
  map.set(
    `txt:${domain.name}`,
    imap.resolver.spoofPacket(
      domain.name,
      'TXT',
      [`${config.paidPrefix}${domain.verification_record}`],
      true,
      ms('5m')
    )
  );

  // store spoofed dns cache
  await imap.resolver.options.cache.mset(map);

  const imapFlow = new ImapFlow({
    host: IP_ADDRESS,
    port,
    secure,
    logger,
    tls,
    auth: {
      user: `${alias.name}@${domain.name}`,
      pass
    },
    commandTimeout: 120000 // Increased to 120 seconds
  });

  await imapFlow.connect();

  const key = `connections_imap_${config.env}:${t.context.alias.id}`;
  const count = await t.context.client.zcard(key);
  t.is(count, 1);

  t.context.imapFlow = imapFlow;

  // create inbox
  // await t.context.imapFlow.mailboxCreate('INBOX');
  await getDatabase(imap, alias, t.context.session);
  const mailbox = await Mailboxes.findOne(t.context.imap, t.context.session, {
    path: 'INBOX'
  });
  t.is(mailbox.specialUse, '\\Inbox');
  t.is(mailbox.uidNext, 1);
});

test.afterEach(async (t) => {
  const key = `connections_imap_${config.env}:${t.context.alias.id}`;
  const pttlBefore = await t.context.client.pttl(key);
  t.true(pttlBefore > 0);
  await t.context.imapFlow.logout();
  await t.context.imap.close();
  await pWaitFor(
    async () => {
      const count = await t.context.client.zcard(key);
      return count === 0;
    },
    { timeout: ms('3s') }
  );
});

test.afterEach.always(async (t) => {
  // Close WebSocket connection (clears ping interval)
  if (t.context.wsp) {
    try {
      await t.context.wsp.close();
    } catch {
      // Ignore errors during cleanup
    }
  }

  // Close SQLite server (cleans up Piscina worker pool,
  // WebSocket server, wsInterval, and IMAP notifier timers)
  if (t.context.sqlite) {
    try {
      await t.context.sqlite.close();
    } catch {
      // Ignore errors during cleanup
    }
  }

  // Close Redis clients
  if (t.context.client) {
    t.context.client.disconnect();
  }

  if (t.context.subscriber) {
    t.context.subscriber.disconnect();
  }

  await t.context.permit.release();
});

test('prevents domain-wide passwords', async (t) => {
  const { domain } = t.context;
  const { password, salt, hash } = await createPassword();
  domain.tokens.push({
    description: 'test',
    salt,
    hash,
    user: t.context.user._id
  });
  domain.locale = 'en';
  domain.resolver = t.context.imap.resolver;
  domain.skip_verification = true;
  await domain.save();
  const imapFlow = new ImapFlow({
    host: IP_ADDRESS,
    port: t.context.port,
    secure: t.context.secure,
    logger,
    tls,
    auth: {
      user: `test@${domain.name}`,
      pass: password
    }
  });
  const err = await t.throwsAsync(imapFlow.connect());
  t.true(err.authenticationFailed);
  // pre-auth responses must not reveal whether the alias exists
  t.regex(err.response, /Invalid username or password/);
  t.notRegex(err.response, /Alias does not exist/);
});

test('a sign-in answered from the cache counts as a connection of the alias', async (t) => {
  const { alias, client, domain, pass, port, secure } = t.context;
  const key = `connections_imap_${config.env}:${alias.id}`;
  const connect = async () => {
    const imapFlow = new ImapFlow({
      host: IP_ADDRESS,
      port,
      secure,
      logger,
      tls,
      auth: { user: `${alias.name}@${domain.name}`, pass }
    });
    await imapFlow.connect();
    return imapFlow;
  };

  // (one is connected already, see above)
  const second = await connect();
  t.is(await client.zcard(key), 2);
  await second.logout();
  await pWaitFor(async () => (await client.zcard(key)) < 2, {
    timeout: ms('10s')
  });
  t.is(await client.zcard(key), 1);

  // and is refused over the limit
  const others = Array.from({ length: 60 }, (_, i) => `other-${i}`);
  await client.zadd(key, ...others.flatMap((id) => [Date.now(), id]));
  await t.throwsAsync(connect());
  await client.zrem(key, ...others);
});

test('connections that were never released stop counting while others are active', async (t) => {
  t.timeout(ms('3m'));
  const { alias, domain, imap, imapFlow, pass, port } = t.context;
  const { server } = imap;
  await imapFlow.append('INBOX', 'Subject: test\r\n\r\ntest');
  await imapFlow.mailboxOpen('INBOX');

  function login() {
    return new Promise((resolve, reject) => {
      const socket = net.connect(port, IP_ADDRESS);
      let data = '';
      let sent = false;
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        data += chunk;
        if (!sent && data.includes('\r\n')) {
          sent = true;
          socket.write(`a LOGIN "${alias.name}@${domain.name}" "${pass}"\r\n`);
        }

        const line = data.split('\r\n').find((l) => l.startsWith('a '));
        if (line) resolve({ socket, line });
      });
      socket.on('error', reject);
    });
  }

  // (as when their worker is killed)
  const { releaseConnection } = server.notifier;
  server.notifier.releaseConnection = (data, fn) => fn(null, true);
  let refused;
  for (let i = 0; i < 61 && !refused; i++) {
    const { socket, line } = await login();
    if (!line.startsWith('a OK')) refused = line;
    socket.destroy();
  }

  await pWaitFor(() => server.connections.size === 1, { timeout: ms('10s') });
  server.notifier.releaseConnection = releaseConnection;
  t.regex(refused, /Too many concurrent connections/);

  const { socketTimeout } = config;
  config.socketTimeout = ms('5s');
  try {
    const until = Date.now() + ms('6s');
    while (Date.now() < until) {
      await imapFlow.fetchOne('*', { uid: true });
      await setTimeout(250);
    }

    const { socket, line } = await login();
    socket.destroy();
    t.regex(line, /^a OK/);
  } finally {
    config.socketTimeout = socketTimeout;
  }

  await imapFlow.fetchOne('*', { uid: true });
});

test('prevents domain-wide passwords cached by a prior SMTP login', async (t) => {
  const { domain, alias } = t.context;
  const { password, salt, hash } = await createPassword();
  domain.tokens.push({
    description: 'test',
    salt,
    hash,
    user: t.context.user._id
  });
  domain.locale = 'en';
  domain.resolver = t.context.imap.resolver;
  domain.skip_verification = true;
  await domain.save();

  const username = `${alias.name}@${domain.name}`;

  // SMTP (outbound mail) accepts the catch-all password for the alias
  const smtp = new SMTP({ client: t.context.client }, true);
  const smtpPort = await getPort();
  await smtp.listen(smtpPort);
  t.teardown(() => smtp.close());
  const smtpLogin = () =>
    nodemailer
      .createTransport({
        host: IP_ADDRESS,
        port: smtpPort,
        secure: true,
        tls,
        auth: { user: username, pass: password }
      })
      .verify();
  t.true(await smtpLogin());

  // that login is now in the auth cache shared by every server
  await pWaitFor(
    async () =>
      Boolean(await t.context.client.get(getAuthCacheKey(username, password))),
    { timeout: ms('5s') }
  );

  // IMAP must not reuse it: the catch-all password never opens the mailbox
  const imapFlow = new ImapFlow({
    host: IP_ADDRESS,
    port: t.context.port,
    secure: t.context.secure,
    logger,
    tls,
    auth: { user: username, pass: password }
  });
  const err = await t.throwsAsync(imapFlow.connect());
  t.true(err.authenticationFailed);
  t.regex(err.response, /Invalid username or password/);

  // (SMTP with the catch-all password keeps working)
  t.true(await smtpLogin());
});

//
// An alias without IMAP only sends mail, but mail apps such as Apple Mail
// need an incoming server to send mail: they sign in to an empty INBOX that
// is never stored (a refused sign in was an error on every check for mail).
//
async function createSendOnlyAlias(t, state = {}) {
  const { user, domain } = t.context;
  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email],
      has_imap: false,
      ...state
    })
    .create();
  const pass = await alias.createToken();
  await alias.save();
  return { alias, pass, username: `${alias.name}@${domain.name}` };
}

async function assertEmptyInbox(t, imapFlow, alias) {
  const list = await imapFlow.list();
  t.deepEqual(
    list.map((mailbox) => mailbox.path),
    ['INBOX']
  );
  const status = await imapFlow.status('INBOX', {
    messages: true,
    unseen: true
  });
  t.is(status.messages, 0);
  t.is(status.unseen, 0);
  const mailbox = await imapFlow.mailboxOpen('INBOX');
  t.is(mailbox.exists, 0);
  t.deepEqual(await imapFlow.search({ all: true }), []);
  await imapFlow.noop();

  // nothing can be stored
  let err = await t.throwsAsync(
    imapFlow.append('INBOX', 'Subject: test\r\n\r\ntest')
  );
  t.is(err.serverResponseCode, 'CANNOT');
  err = await t.throwsAsync(imapFlow.mailboxCreate('Sent'));
  t.is(err.serverResponseCode, 'CANNOT');
  await t.throwsAsync(imapFlow.mailboxOpen('Sent'));

  // and no mailbox was opened or created
  t.false(fs.existsSync(getPathToDatabase(alias)));
}

test('an alias without IMAP signs in with a login cached by SMTP to an empty INBOX', async (t) => {
  const { alias, pass, username } = await createSendOnlyAlias(t);

  const smtp = new SMTP({ client: t.context.client }, true);
  const smtpPort = await getPort();
  await smtp.listen(smtpPort);
  t.teardown(() => smtp.close());
  const smtpLogin = () =>
    nodemailer
      .createTransport({
        host: IP_ADDRESS,
        port: smtpPort,
        secure: true,
        tls,
        auth: { user: username, pass }
      })
      .verify();
  t.true(await smtpLogin());

  // that login is now in the auth cache shared by every server
  await pWaitFor(
    async () =>
      Boolean(await t.context.client.get(getAuthCacheKey(username, pass))),
    { timeout: ms('5s') }
  );

  // a client checking for new mail right after sending (as a phone does)
  // gets no error and opens no mailbox
  const imapFlow = new ImapFlow({
    host: IP_ADDRESS,
    port: t.context.port,
    secure: t.context.secure,
    logger,
    tls,
    auth: { user: username, pass }
  });
  await imapFlow.connect();
  await assertEmptyInbox(t, imapFlow, alias);
  await imapFlow.logout();

  // (SMTP keeps working)
  t.true(await smtpLogin());
});

test('an alias stored without has_imap signs in to an empty INBOX', async (t) => {
  const { alias, pass, username } = await createSendOnlyAlias(t);
  // (written before the field had a default: sign in reads it without one)
  await Aliases.collection.updateOne(
    { _id: alias._id },
    { $unset: { has_imap: '' } }
  );

  const imapFlow = new ImapFlow({
    host: IP_ADDRESS,
    port: t.context.port,
    secure: t.context.secure,
    logger,
    tls,
    auth: { user: username, pass }
  });
  await imapFlow.connect();
  await assertEmptyInbox(t, imapFlow, alias);
  await imapFlow.logout();
});

//
// The first sign in sends a one-time "IMAP is not enabled" email and records
// that it was sent; every sign in, before and after it, gets the empty INBOX.
//
test('an alias without IMAP signs in to an empty INBOX every time and is emailed once', async (t) => {
  const { alias, pass, username } = await createSendOnlyAlias(t);
  t.falsy(alias.imap_not_enabled_sent_at);
  const getSentAt = async () => {
    const { imap_not_enabled_sent_at: sentAt } = await Aliases.findById(
      alias._id
    )
      .lean()
      .exec();
    return sentAt;
  };

  const sent = [];
  for (let i = 0; i < 2; i++) {
    // (a full sign in each time, not one from the cache)
    await t.context.client.del(getAuthCacheKey(username, pass));
    const imapFlow = new ImapFlow({
      host: IP_ADDRESS,
      port: t.context.port,
      secure: t.context.secure,
      logger,
      tls,
      auth: { user: username, pass }
    });
    await imapFlow.connect();
    await assertEmptyInbox(t, imapFlow, alias);
    await imapFlow.logout();

    await pWaitFor(async () => _.isDate(await getSentAt()), {
      timeout: ms('5s')
    });
    // (the email is sent in the background after the sign in)
    await setTimeout(ms('2s'));
    sent.push(await getSentAt());
  }

  // (the email is sent once)
  t.is(sent[0].getTime(), sent[1].getTime());
});

test('does not reveal alias existence or state on failed login', async (t) => {
  const { domain, alias, pass } = t.context;

  // a second alias that exists but is disabled (with a real password)
  const disabledAlias = await t.context.aliasFactory
    .withState({
      user: t.context.user._id,
      domain: domain._id,
      recipients: [t.context.user.email],
      has_imap: true,
      is_enabled: false
    })
    .create();
  const disabledPass = await disabledAlias.createToken();
  await disabledAlias.save();

  const attempt = async (user, password) => {
    const imapFlow = new ImapFlow({
      host: IP_ADDRESS,
      port: t.context.port,
      secure: t.context.secure,
      logger,
      tls,
      auth: { user, pass: password }
    });
    const err = await t.throwsAsync(imapFlow.connect());
    t.true(err.authenticationFailed);
    return err.response;
  };

  // alias does not exist
  const missing = await attempt(
    `does-not-exist-${randomUUID()}@${domain.name}`,
    pass
  );
  // alias exists but is disabled (correct password)
  const disabled = await attempt(
    `${disabledAlias.name}@${domain.name}`,
    disabledPass
  );
  // alias exists and is enabled, wrong password
  const wrongPassword = await attempt(
    `${alias.name}@${domain.name}`,
    `${pass}-wrong`
  );

  // every pre-auth failure is indistinguishable to the client
  t.regex(missing, /Invalid username or password/);
  t.is(disabled, missing);
  t.is(wrongPassword, missing);
  for (const response of [missing, disabled, wrongPassword]) {
    t.notRegex(response, /Alias does not exist/);
    t.notRegex(response, /Alias is disabled/);
    t.notRegex(response, /add the alias/);
  }

  // and each one counted toward the per-IP failed attempt limiter
  // (three distinct passwords were used above, so a non-existent alias can
  //  no longer be told apart from a wrong password by whether the account
  //  lockout eventually triggers)
  // (the remote address is keyed however the server observed it, so find the
  //  key by pattern; `keys` returns keys with the client's prefix included)
  const { keyPrefix } = t.context.client.options;
  const prefixedLimitKeys = await t.context.client.keys(
    `${keyPrefix}auth_limit_${config.env}:*`
  );
  const limitKeys = prefixedLimitKeys.map((key) => key.slice(keyPrefix.length));
  t.is(limitKeys.length, 1);
  t.is(await t.context.client.incrby(limitKeys[0], 0), 3);

  // the correct password still works for the enabled alias
  const imapFlow = new ImapFlow({
    host: IP_ADDRESS,
    port: t.context.port,
    secure: t.context.secure,
    logger,
    tls,
    auth: { user: `${alias.name}@${domain.name}`, pass }
  });
  await imapFlow.connect();
  await imapFlow.logout();
});

test('onAppend with private PGP', async (t) => {
  // creates unique user/domain/alias
  // (otherwise would interfere with other tests)
  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
    })
    .create();

  await t.context.paymentFactory
    .withState({
      user: user._id,
      amount: 300,
      invoice_at: dayjs().startOf('day').toDate(),
      method: 'free_beta_program',
      duration: ms('30d'),
      plan: user.plan,
      kind: 'one-time'
    })
    .create();

  await user.save();

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      resolver: t.context.imap.resolver,
      has_smtp: true
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email],
      has_imap: true
    })
    .create();

  const pass = await alias.createToken();

  const session = {
    user: {
      id: alias.id,
      username: `${alias.name}@${domain.name}`,
      alias_id: alias.id,
      alias_name: alias.name,
      domain_id: domain.id,
      domain_name: domain.name,
      password: encrypt(pass),
      storage_location: alias.storage_location,
      alias_has_pgp: alias.has_pgp,
      alias_public_key: alias.public_key,
      locale: 'en',
      owner_full_email: `${alias.name}@${domain.name}`
    }
  };

  await t.context.wsp.request(
    {
      action: 'setup',
      session
    },
    0
  );

  await alias.save();

  const { publicKey } = await openpgp.generateKey({
    type: 'ecc', // Type of the key, defaults to ECC
    curve: 'curve25519', // ECC curve name, defaults to curve25519
    userIDs: [{ name: '', email: `${alias.name}@${domain.name}` }], // you can pass multiple user IDs
    passphrase: 'super long and hard to guess secret', // protects the private key
    format: 'armored' // output key format, defaults to 'armored' (other options: 'binary' or 'object')
  });

  alias.has_pgp = true;
  alias.public_key = publicKey;
  await alias.save();

  session.user.alias_has_pgp = alias.has_pgp;
  session.user.alias_public_key = alias.public_key;

  await getDatabase(t.context.imap, alias, session);

  // spoof dns records
  const map = new Map();
  map.set(
    `txt:${domain.name}`,
    t.context.imap.resolver.spoofPacket(
      domain.name,
      'TXT',
      [`${config.paidPrefix}${domain.verification_record}`],
      true
    )
  );

  // store spoofed dns cache
  await t.context.imap.resolver.options.cache.mset(map);

  const imapFlow = new ImapFlow({
    host: IP_ADDRESS,
    port: t.context.port,
    secure: t.context.secure,
    logger,
    tls,
    auth: {
      user: `${alias.name}@${domain.name}`,
      pass
    }
  });

  await imapFlow.connect();

  //
  // `mailboxCreate(path)` whereas `path` is parsed by `normalizePath` function
  // <https://github.com/postalsys/imapflow/blob/d48d0d84e169d0c4315e32d1d565c08f382cace7/lib/tools.js#L36-L52>
  //
  await imapFlow.mailboxCreate('append-with-private-pgp');

  let mailbox = await Mailboxes.findOne(t.context.imap, session, {
    path: 'append-with-private-pgp'
  });

  if (!mailbox) throw new Error('Mailbox does not exist');

  const raw = `
Content-Type: multipart/mixed; boundary="------------cWFvDSey27tFG0hVYLqp9hs9"
MIME-Version: 1.0
To: ${alias.name}@${domain.name}
From: ${alias.name}@${domain.name}
Subject: test

This is a multi-part message in MIME format.
--------------cWFvDSey27tFG0hVYLqp9hs9
Content-Type: text/plain; charset=UTF-8; format=flowed
Content-Transfer-Encoding: 7bit

test

--------------cWFvDSey27tFG0hVYLqp9hs9
Content-Type: text/plain; charset=UTF-8; name="example.txt"
Content-Disposition: attachment; filename="example.txt"
Content-Transfer-Encoding: base64

ZXhhbXBsZQo=

--------------cWFvDSey27tFG0hVYLqp9hs9--`.trim();

  const append = await imapFlow.append(
    'append-with-private-pgp',
    Buffer.from(raw),
    ['\\Seen'],
    new Date()
  );

  // <https://github.com/postalsys/imapflow/issues/146#issuecomment-1747958257>
  t.is(append.destination, 'append-with-private-pgp');
  t.is(append.uid, 1);
  t.is(append.uidValidity, BigInt(mailbox.uidValidity));

  mailbox = await Mailboxes.findById(t.context.imap, session, mailbox._id);

  t.is(mailbox.uidNext, 2);

  // ensure PGP encrypted message was stored
  const msg = await Messages.findOne(t.context.imap, session, {
    mailbox: mailbox._id,
    uid: append.uid
  });
  t.is(
    msg.mimeTree.body.toString().trim(),
    'This is an OpenPGP/MIME encrypted message'
  );

  // ensure is_encrypted was set to true by the pre-validate hook
  t.true(msg.is_encrypted);
});

test('onAppend with a WKD body of unclosed tags is stored at once', async (t) => {
  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
    })
    .create();

  await t.context.paymentFactory
    .withState({
      user: user._id,
      amount: 300,
      invoice_at: dayjs().startOf('day').toDate(),
      method: 'free_beta_program',
      duration: ms('30d'),
      plan: user.plan,
      kind: 'one-time'
    })
    .create();

  await user.save();

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      resolver: t.context.imap.resolver,
      has_smtp: true
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email],
      has_imap: true,
      has_pgp: true
    })
    .create();

  const pass = await alias.createToken();
  await alias.save();
  const session = {
    user: {
      id: alias.id,
      username: `${alias.name}@${domain.name}`,
      alias_id: alias.id,
      alias_name: alias.name,
      domain_id: domain.id,
      domain_name: domain.name,
      password: encrypt(pass),
      storage_location: alias.storage_location,
      alias_has_pgp: alias.has_pgp,
      locale: 'en',
      owner_full_email: `${alias.name}@${domain.name}`
    }
  };

  await getDatabase(t.context.imap, alias, session);

  const map = new Map();
  map.set(
    `txt:${domain.name}`,
    t.context.imap.resolver.spoofPacket(
      domain.name,
      'TXT',
      [`${config.paidPrefix}${domain.verification_record}`],
      true,
      ms('5m')
    )
  );
  await t.context.imap.resolver.options.cache.mset(map);

  // (what the alias's own web server answered for its WKD key, cached:
  //  is-html took seconds on all of it)
  await t.context.client.set(
    `wkd:${alias.name}@${domain.name}`,
    encoder.pack(Buffer.from('<a '.repeat(43_000))),
    'PX',
    ms('5m')
  );

  const imapFlow = new ImapFlow({
    host: IP_ADDRESS,
    port: t.context.port,
    secure: t.context.secure,
    logger,
    tls,
    auth: {
      user: `${alias.name}@${domain.name}`,
      pass
    }
  });

  await imapFlow.connect();
  await imapFlow.mailboxCreate('append-with-wkd-unclosed-tags');

  const started = Date.now();
  const append = await imapFlow.append(
    'append-with-wkd-unclosed-tags',
    Buffer.from(
      `To: ${alias.name}@${domain.name}\r\nFrom: ${alias.name}@${domain.name}\r\nSubject: test\r\n\r\ntest\r\n`
    ),
    ['\\Seen'],
    new Date()
  );
  t.is(append.uid, 1);
  t.true(Date.now() - started < 2000, `${Date.now() - started}ms`);
});

test('onAppend with public PGP', async (t) => {
  // creates unique user/domain/alias
  // (otherwise would interfere with other tests)
  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
    })
    .create();

  await t.context.paymentFactory
    .withState({
      user: user._id,
      amount: 300,
      invoice_at: dayjs().startOf('day').toDate(),
      method: 'free_beta_program',
      duration: ms('30d'),
      plan: user.plan,
      kind: 'one-time'
    })
    .create();

  await user.save();

  const domain = await t.context.domainFactory
    .withState({
      // NOTE: this is a known email with openpgp
      name: 'forwardemail.net',
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      resolver: t.context.imap.resolver,
      has_smtp: true
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      // NOTE: this is a known email with openpgp
      name: 'support',
      user: user._id,
      domain: domain._id,
      recipients: [user.email],
      has_imap: true,
      has_pgp: true
    })
    .create();

  // Generate a PGP key locally instead of relying on external WKD lookup
  // (the WKD endpoint for support@forwardemail.net may be unavailable)
  const { publicKey } = await openpgp.generateKey({
    type: 'ecc',
    curve: 'curve25519',
    userIDs: [{ name: '', email: `${alias.name}@${domain.name}` }],
    passphrase: 'super long and hard to guess secret',
    format: 'armored'
  });
  alias.public_key = publicKey;
  const pass = await alias.createToken();
  await alias.save();
  const session = {
    user: {
      id: alias.id,
      username: `${alias.name}@${domain.name}`,
      alias_id: alias.id,
      alias_name: alias.name,
      domain_id: domain.id,
      domain_name: domain.name,
      password: encrypt(pass),
      storage_location: alias.storage_location,
      alias_has_pgp: alias.has_pgp,
      alias_public_key: alias.public_key,
      locale: 'en',
      owner_full_email: `${alias.name}@${domain.name}`
    }
  };

  await getDatabase(t.context.imap, alias, session);

  // spoof dns records
  const map = new Map();
  map.set(
    `txt:${domain.name}`,
    t.context.imap.resolver.spoofPacket(
      domain.name,
      'TXT',
      [`${config.paidPrefix}${domain.verification_record}`],
      true,
      ms('5m')
    )
  );

  // store spoofed dns cache
  await t.context.imap.resolver.options.cache.mset(map);

  const imapFlow = new ImapFlow({
    host: IP_ADDRESS,
    port: t.context.port,
    secure: t.context.secure,
    logger,
    tls,
    auth: {
      user: `${alias.name}@${domain.name}`,
      pass
    }
  });

  await imapFlow.connect();

  //
  // `mailboxCreate(path)` whereas `path` is parsed by `normalizePath` function
  // <https://github.com/postalsys/imapflow/blob/d48d0d84e169d0c4315e32d1d565c08f382cace7/lib/tools.js#L36-L52>
  //
  await imapFlow.mailboxCreate('append-with-public-pgp');

  let mailbox = await Mailboxes.findOne(t.context.imap, session, {
    path: 'append-with-public-pgp'
  });

  if (!mailbox) throw new Error('Mailbox does not exist');

  const raw = `
Content-Type: multipart/mixed; boundary="------------cWFvDSey27tFG0hVYLqp9hs9"
MIME-Version: 1.0
To: ${alias.name}@${domain.name}
From: ${alias.name}@${domain.name}
Subject: test

This is a multi-part message in MIME format.
--------------cWFvDSey27tFG0hVYLqp9hs9
Content-Type: text/plain; charset=UTF-8; format=flowed
Content-Transfer-Encoding: 7bit

test

--------------cWFvDSey27tFG0hVYLqp9hs9
Content-Type: text/plain; charset=UTF-8; name="example.txt"
Content-Disposition: attachment; filename="example.txt"
Content-Transfer-Encoding: base64

ZXhhbXBsZQo=

--------------cWFvDSey27tFG0hVYLqp9hs9--`.trim();

  const append = await imapFlow.append(
    'append-with-public-pgp',
    Buffer.from(raw),
    ['\\Seen'],
    new Date()
  );

  // <https://github.com/postalsys/imapflow/issues/146#issuecomment-1747958257>
  t.is(append.destination, 'append-with-public-pgp');
  t.is(append.uid, 1);
  t.is(append.uidValidity, BigInt(mailbox.uidValidity));

  mailbox = await Mailboxes.findById(t.context.imap, session, mailbox._id);

  t.is(mailbox.uidNext, 2);

  // ensure PGP encrypted message was stored
  const msg = await Messages.findOne(t.context.imap, session, {
    mailbox: mailbox._id,
    uid: append.uid
  });
  t.is(
    msg.mimeTree.body.toString().trim(),
    'This is an OpenPGP/MIME encrypted message'
  );

  // ensure is_encrypted was set to true by the pre-validate hook
  t.true(msg.is_encrypted);
});

test('onAppend', async (t) => {
  const { imapFlow, alias, domain } = t.context;

  //
  // `mailboxCreate(path)` whereas `path` is parsed by `normalizePath` function
  // <https://github.com/postalsys/imapflow/blob/d48d0d84e169d0c4315e32d1d565c08f382cace7/lib/tools.js#L36-L52>
  //
  await imapFlow.mailboxCreate('append');

  let mailbox = await Mailboxes.findOne(t.context.imap, t.context.session, {
    path: 'append'
  });

  const raw = `
Content-Type: multipart/mixed; boundary="------------cWFvDSey27tFG0hVYLqp9hs9"
MIME-Version: 1.0
To: ${alias.name}@${domain.name}
From: ${alias.name}@${domain.name}
Subject: test

This is a multi-part message in MIME format.
--------------cWFvDSey27tFG0hVYLqp9hs9
Content-Type: text/plain; charset=UTF-8; format=flowed
Content-Transfer-Encoding: 7bit

test

--------------cWFvDSey27tFG0hVYLqp9hs9
Content-Type: text/plain; charset=UTF-8; name="example.txt"
Content-Disposition: attachment; filename="example.txt"
Content-Transfer-Encoding: base64

ZXhhbXBsZQo=

--------------cWFvDSey27tFG0hVYLqp9hs9--`.trim();

  const append = await imapFlow.append(
    'append',
    Buffer.from(raw),
    ['\\Seen'],
    new Date()
  );

  // <https://github.com/postalsys/imapflow/issues/146#issuecomment-1747958257>
  t.is(append.destination, 'append');
  t.is(append.uid, 1);
  t.is(append.uidValidity, BigInt(mailbox.uidValidity));

  mailbox = await Mailboxes.findById(
    t.context.imap,
    t.context.session,
    mailbox._id
  );

  t.is(mailbox.uidNext, 2);

  // ensure is_encrypted is false for a non-encrypted message
  const msg = await Messages.findOne(t.context.imap, t.context.session, {
    mailbox: mailbox._id,
    uid: append.uid
  });
  t.false(msg.is_encrypted);
});

test('onCreate', async (t) => {
  const mailbox = await t.context.imapFlow.mailboxCreate('beep');
  t.deepEqual(mailbox, {
    path: 'beep',
    created: true
  });
});

test('onCreate and onRename refuse a very deeply nested path', async (t) => {
  // (each level would be looked up and created, see validate-mailbox-path)
  const deep = Array.from({ length: 20_000 }, () => 'a').join('/');
  const start = Date.now();
  const err = await t.throwsAsync(t.context.imapFlow.mailboxCreate(deep));
  t.is(err.responseStatus, 'NO');
  t.true(Date.now() - start < 5000);

  // an ordinary nested path is still created with its parents
  const mailbox = await t.context.imapFlow.mailboxCreate('Projects/2026/Q1');
  t.true(mailbox.created);
  await t.throwsAsync(
    t.context.imapFlow.mailboxRename('Projects/2026/Q1', deep)
  );
});

test('onSearch refuses too many terms and invalid dates', async (t) => {
  const { imapFlow } = t.context;
  await imapFlow.mailboxOpen('INBOX');

  // (each term is checked against every message)
  const attributes = [];
  for (let i = 0; i < 2000; i++)
    attributes.push(
      { type: 'ATOM', value: 'KEYWORD' },
      { type: 'ATOM', value: `k${i}` }
    );
  const start = Date.now();
  let err = await t.throwsAsync(imapFlow.exec('SEARCH', attributes));
  t.is(err.responseText, 'Too many search terms');
  t.true(Date.now() - start < 5000);

  // a date with the right syntax that is not a date
  err = await t.throwsAsync(
    imapFlow.exec('SEARCH', [
      { type: 'ATOM', value: 'ON' },
      { type: 'ATOM', value: '99-Jan-2020' }
    ])
  );
  t.is(err.responseStatus, 'NO');

  // an ordinary search still works
  const res = await imapFlow.exec('SEARCH', [
    { type: 'ATOM', value: 'SINCE' },
    { type: 'ATOM', value: '1-Jan-2020' }
  ]);
  t.is(res.response.command, 'OK');
});

test('onFetch', async (t) => {
  const client = new ImapFlow({
    host: IP_ADDRESS,
    port: t.context.port,
    secure: t.context.secure,
    logger,
    tls,
    auth: {
      user: `${t.context.alias.name}@${t.context.domain.name}`,
      pass: t.context.pass
    }
  });
  await client.connect();

  // create mailbox folder
  const mbox = await client.mailboxCreate(['INBOX', 'fetch', 'child']);
  t.is(mbox.path, 'INBOX/fetch/child');
  const mailbox = await Mailboxes.findOne(t.context.imap, t.context.session, {
    path: 'INBOX/fetch/child'
  });
  t.true(typeof mailbox === 'object');
  t.is(mailbox.path, 'INBOX/fetch/child');

  //
  // write a bunch of messages to the mailbox (with and without attachments)
  //
  await Promise.all(
    // 5 x 2 = 10
    Array.from({ length: 5 }).map((k, i) => {
      const raw1 = `
Message-ID: <f869239d-3a31-4cb1-b30a-8a697252beb3@forwardemail.net>
Date: ${new Date().toISOString()}
MIME-Version: 1.0
Content-Language: en-US
To: ${t.context.alias.name}@${t.context.domain.name}
From: ${t.context.alias.name}@${t.context.domain.name}
Subject: test-${i}
Content-Type: text/plain; charset=UTF-8; format=flowed
Content-Transfer-Encoding: 7bit

test
`.trim();

      const raw2 = `
Content-Type: multipart/mixed; boundary="------------cWFvDSey27tFG0hVYLqp9hs9"
MIME-Version: 1.0
To: ${t.context.alias.name}@${t.context.domain.name}
From: ${t.context.alias.name}@${t.context.domain.name}
Subject: test-${i}

This is a multi-part message in MIME format.
--------------cWFvDSey27tFG0hVYLqp9hs9
Content-Type: text/plain; charset=UTF-8; format=flowed
Content-Transfer-Encoding: 7bit

test-${i}

--------------cWFvDSey27tFG0hVYLqp9hs9
Content-Type: text/plain; charset=UTF-8; name="example.txt"
Content-Disposition: attachment; filename="example.txt"
Content-Transfer-Encoding: base64

ZXhhbXBsZQo=

--------------cWFvDSey27tFG0hVYLqp9hs9--`.trim();

      return Promise.all([
        client.append('INBOX/fetch/child', Buffer.from(raw1), [], new Date()),
        client.append('INBOX/fetch/child', Buffer.from(raw2), [], new Date())
      ]);
    })
  );

  const lock = await client.getMailboxLock('INBOX/fetch/child');

  try {
    // fetchOne
    // `exists` is the largest seq number available in mailbox

    // NOTE: we don't store `raw` anymore so this test won't work
    /*
    const message = await client.fetchOne(client.mailbox.exists, {
      source: true
    });
    const msg = await Messages.findOne(t.context.imap, t.context.session, {
      mailbox: mailbox._id,
      uid: message.uid
    });
    t.is(
      message.source.toString(),
      splitLines(msg.raw.toString()).join('\r\n')
    );
    */

    // Shorten the connection limiter deliberately.  A subsequent FETCH must
    // renew it rather than leaving an active IMAP connection uncounted after
    // the original authentication-time TTL expires.
    const concurrentKey = `connections_imap_${config.env}:${t.context.alias.id}`;
    await t.context.client.pexpire(concurrentKey, ms('1s'));
    const pttlBeforeFetch = await t.context.client.pttl(concurrentKey);
    t.true(pttlBeforeFetch > 0 && pttlBeforeFetch <= ms('1s'));

    // Fetch uid/envelope data and verify the active connection refreshed TTL.
    for await (const message of client.fetch('1:*', { envelope: true })) {
      // NOTE: since emailId not working (should be message.id from db)
      t.is(
        message.id,
        createHash('md5')
          .update(
            [
              mailbox.path,
              mailbox.uidValidity.toString(),
              message.uid.toString()
            ].join(':')
          )
          .digest('hex')
      );
    }

    const pttlAfterFetch = await t.context.client.pttl(concurrentKey);
    t.true(
      pttlAfterFetch > config.socketTimeout - ms('10s'),
      'FETCH should restore the active connection limiter TTL'
    );

    // fetch (with search)
    for await (const message of client.fetch(
      {
        or: [{ to: `${t.context.alias.name}@${t.context.domain.name}` }]
      },
      { envelope: true, uid: true },
      { uid: true }
    )) {
      // NOTE: since emailId not working (should be message.id from db)
      t.is(
        message.id,
        createHash('md5')
          .update(
            [
              mailbox.path,
              mailbox.uidValidity.toString(),
              message.uid.toString()
            ].join(':')
          )
          .digest('hex')
      );
    }
  } finally {
    lock.release();
  }

  // cleanup
  await client.logout();
});

test('onSubscribe', async (t) => {
  await t.context.imapFlow.mailboxCreate('subscribe');
  const z = await t.context.imapFlow.mailboxSubscribe('subscribe');
  t.is(z, true);
  const f = await t.context.imapFlow.mailboxSubscribe('subscribeFail');
  t.is(f, false);
});

test('onUnsubscribe', async (t) => {
  await t.context.imapFlow.mailboxCreate('unsubscribe');
  t.is(await t.context.imapFlow.mailboxSubscribe('unsubscribe'), true);
  t.is(await t.context.imapFlow.mailboxUnsubscribe('unsubscribe'), true);
  t.is(await t.context.imapFlow.mailboxUnsubscribe('unsubscribe'), true);
});

test('LIST', async (t) => {
  const result = await t.context.imapFlow.exec('LIST', ['', '*']);
  t.is(result.response.command, 'OK');
});

test('onGetQuotaRoot', async (t) => {
  // creates unique user/domain/alias for quota
  // (otherwise would interfere with other tests)
  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
    })
    .create();

  await t.context.paymentFactory
    .withState({
      user: user._id,
      amount: 300,
      invoice_at: dayjs().startOf('day').toDate(),
      method: 'free_beta_program',
      duration: ms('30d'),
      plan: user.plan,
      kind: 'one-time'
    })
    .create();

  await user.save();

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      resolver: t.context.imap.resolver,
      has_smtp: true
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email],
      has_imap: true
    })
    .create();

  const pass = await alias.createToken();

  const session = {
    user: {
      id: alias.id,
      username: `${alias.name}@${domain.name}`,
      alias_id: alias.id,
      alias_name: alias.name,
      domain_id: domain.id,
      domain_name: domain.name,
      password: encrypt(pass),
      storage_location: alias.storage_location,
      alias_has_pgp: alias.has_pgp,
      alias_public_key: alias.public_key,
      locale: 'en',
      owner_full_email: `${alias.name}@${domain.name}`
    }
  };

  await t.context.wsp.request(
    {
      action: 'setup',
      session
    },
    0
  );

  await alias.save();

  // spoof dns records
  const map = new Map();
  map.set(
    `txt:${domain.name}`,
    t.context.imap.resolver.spoofPacket(
      domain.name,
      'TXT',
      [`${config.paidPrefix}${domain.verification_record}`],
      true
    )
  );

  // store spoofed dns cache
  await t.context.imap.resolver.options.cache.mset(map);

  const imapFlow = new ImapFlow({
    host: IP_ADDRESS,
    port: t.context.port,
    secure: t.context.secure,
    logger,
    tls,
    auth: {
      user: `${alias.name}@${domain.name}`,
      pass
    }
  });

  await imapFlow.connect();

  {
    await t.context.wsp.request(
      {
        action: 'size',
        timeout: ms('30s'),
        alias_id: alias.id
      },
      0
    );

    const storageUsed = await Aliases.getStorageUsed(alias);
    t.true(
      storageUsed > 0 && storageUsed <= FRESH_MAILBOX_MAX_SIZE,
      `storageUsed ${storageUsed} should be > 0 and <= ${FRESH_MAILBOX_MAX_SIZE}`
    );
    const quota = await t.context.imapFlow.getQuota();
    t.is(quota.path, 'INBOX');
    t.is(quota.storage.limit, config.maxQuotaPerAlias);
    t.is(quota.storage.status, '0%');
    t.true(
      quota.storage.usage > 0 && quota.storage.usage <= FRESH_MAILBOX_MAX_SIZE,
      `quota.storage.usage ${quota.storage.usage} should be > 0 and <= ${FRESH_MAILBOX_MAX_SIZE}`
    );
    // TODO: figure out why config.INITIAL_DB_SIZE is sometimes off here (e.g. its sometimes 200704)
    // t.deepEqual(quota, {
    //   path: 'INBOX',
    //   storage: {
    //     usage: config.INITIAL_DB_SIZE, // isCI ? 200704 : config.INITIAL_DB_SIZE,
    //     limit: config.maxQuotaPerAlias,
    //     status: '0%'
    //   }
    // });
  }

  await imapFlow.mailboxCreate('boopboop');

  {
    await t.context.wsp.request(
      {
        action: 'size',
        timeout: ms('30s'),
        alias_id: alias.id
      },
      0
    );
    const storageUsed = await Aliases.getStorageUsed(alias);
    t.true(
      storageUsed > 0 && storageUsed <= FRESH_MAILBOX_MAX_SIZE,
      `storageUsed ${storageUsed} should be > 0 and <= ${FRESH_MAILBOX_MAX_SIZE}`
    );
    const quota = await imapFlow.getQuota('boopboop');
    t.is(quota.path, 'boopboop');
    t.is(quota.storage.limit, config.maxQuotaPerAlias);
    t.is(quota.storage.status, '0%');
    t.true(
      quota.storage.usage > 0 && quota.storage.usage <= FRESH_MAILBOX_MAX_SIZE,
      `quota.storage.usage ${quota.storage.usage} should be > 0 and <= ${FRESH_MAILBOX_MAX_SIZE}`
    );
  }

  t.is(await imapFlow.getQuota('beepdoesnotexist'), false);

  // add a message to ensure quota used
  const raw = `
Content-Type: multipart/mixed; boundary="------------cWFvDSey27tFG0hVYLqp9hs9"
MIME-Version: 1.0
To: ${alias.name}@${domain.name}
From: ${alias.name}@${domain.name}
Subject: test

This is a multi-part message in MIME format.
--------------cWFvDSey27tFG0hVYLqp9hs9
Content-Type: text/plain; charset=UTF-8; format=flowed
Content-Transfer-Encoding: 7bit

test

--------------cWFvDSey27tFG0hVYLqp9hs9
Content-Type: text/plain; charset=UTF-8; name="example.txt"
Content-Disposition: attachment; filename="example.txt"
Content-Transfer-Encoding: base64

ZXhhbXBsZQo=

--------------cWFvDSey27tFG0hVYLqp9hs9--`.trim();

  const append = await imapFlow.append(
    'boopboop',
    Buffer.from(raw),
    ['\\Seen'],
    new Date()
  );

  await getDatabase(t.context.imap, alias, session);

  const mailbox = await Mailboxes.findOne(t.context.imap, session, {
    path: append.destination
  });

  t.is(mailbox.path, append.destination);

  {
    await t.context.wsp.request(
      {
        action: 'size',
        timeout: ms('30s'),
        alias_id: alias.id
      },
      0
    );
    // const message = await Messages.findOne(t.context.imap, session, {
    //   mailbox: mailbox._id,
    //   uid: append.uid
    // });
    const storageUsed = await Aliases.getStorageUsed(alias);
    t.true(
      storageUsed > 0 && storageUsed <= FRESH_MAILBOX_MAX_SIZE,
      `storageUsed ${storageUsed} should be > 0 and <= ${FRESH_MAILBOX_MAX_SIZE}`
    );
    const quota = await imapFlow.getQuota('boopboop');
    t.is(quota.path, 'boopboop');
    t.is(quota.storage.limit, config.maxQuotaPerAlias);
    t.is(quota.storage.status, '0%');
    t.true(
      quota.storage.usage > 0 && quota.storage.usage <= FRESH_MAILBOX_MAX_SIZE,
      `quota.storage.usage ${quota.storage.usage} should be > 0 and <= ${FRESH_MAILBOX_MAX_SIZE}`
    );
  }
});

test('onGetQuota', async (t) => {
  await t.context.wsp.request(
    {
      action: 'size',
      timeout: ms('30s'),
      alias_id: t.context.alias.id
    },
    0
  );
  const quota = await t.context.imapFlow.getQuota();
  t.is(quota.path, 'INBOX');
  t.is(quota.storage.limit, config.maxQuotaPerAlias);
  t.is(quota.storage.status, '0%');
  t.true(
    quota.storage.usage > 0 && quota.storage.usage <= FRESH_MAILBOX_MAX_SIZE,
    `quota.storage.usage ${quota.storage.usage} should be > 0 and <= ${FRESH_MAILBOX_MAX_SIZE}`
  );
});

test('onCopy', async (t) => {
  // create a bunch of messages in copy folder
  await t.context.imapFlow.mailboxCreate('copy');
  for (let i = 0; i < 10; i++) {
    const raw = `
Date: ${new Date().toISOString()}
MIME-Version: 1.0
Content-Language: en-US
To: ${t.context.alias.name}@${t.context.domain.name}
From: ${t.context.alias.name}@${t.context.domain.name}
Subject: test-${i}
Content-Type: text/plain; charset=UTF-8; format=flowed
Content-Transfer-Encoding: 7bit

test
`.trim();

    await t.context.imapFlow.append('copy', Buffer.from(raw), [], new Date());
  }

  // connect to mailbox
  await t.context.imapFlow.mailboxOpen('copy');

  // attempt to copy messages to "backup" folder
  // when it doesn't yet exist results in a fail (false)
  const backupResult = await t.context.imapFlow.messageCopy('1:*', 'backup');
  t.is(backupResult, false);

  // copy all messages to a mailbox called "Backup" (must exist)
  await t.context.imapFlow.mailboxCreate('backup');
  const result = await t.context.imapFlow.messageCopy('1:*', 'backup');
  t.true(result !== false);
  t.is(result.path, 'copy');
  t.is(result.destination, 'backup');
  t.is(result.uidMap.size, 10);
});

// delete removes an entire mailbox
test('onDelete', async (t) => {
  const err = await t.throwsAsync(t.context.imapFlow.mailboxDelete('BOOPBAZ'));
  t.is(err.message, 'Command failed');
  t.regex(err.response, /NO \[NONEXISTENT] DELETE completed/);
  t.is(err.responseStatus, 'NO');
  t.is(err.responseText, 'DELETE completed');
  t.is(err.serverResponseCode, 'NONEXISTENT');
  await t.context.imapFlow.mailboxCreate('WUHWOH');
  await t.context.imapFlow.mailboxDelete('WUHWOH');

  // now attempt to create a mailbox with messages and delete it
  await t.context.imapFlow.mailboxCreate('DELETE-WITH-MESSAGES');
  const raw = `
Content-Type: multipart/mixed; boundary="------------cWFvDSey27tFG0hVYLqp9hs9"
MIME-Version: 1.0
To: ${t.context.alias.name}@${t.context.domain.name}
From: ${t.context.alias.name}@${t.context.domain.name}
Subject: test

This is a multi-part message in MIME format.
--------------cWFvDSey27tFG0hVYLqp9hs9
Content-Type: text/plain; charset=UTF-8; format=flowed
Content-Transfer-Encoding: 7bit

test

--------------cWFvDSey27tFG0hVYLqp9hs9
Content-Type: text/plain; charset=UTF-8; name="example.txt"
Content-Disposition: attachment; filename="example.txt"
Content-Transfer-Encoding: base64

ZXhhbXBsZQo=

--------------cWFvDSey27tFG0hVYLqp9hs9--`.trim();
  await t.context.imapFlow.append(
    'DELETE-WITH-MESSAGES',
    Buffer.from(raw),
    ['\\Seen'],
    new Date()
  );
  await t.context.imapFlow.append(
    'DELETE-WITH-MESSAGES',
    Buffer.from(raw),
    ['\\Seen'],
    new Date()
  );
  await t.context.imapFlow.append(
    'DELETE-WITH-MESSAGES',
    Buffer.from(raw),
    ['\\Seen'],
    new Date()
  );
  await t.context.imapFlow.append(
    'DELETE-WITH-MESSAGES',
    Buffer.from(raw),
    ['\\Seen'],
    new Date()
  );
  await t.context.imapFlow.mailboxDelete('DELETE-WITH-MESSAGES');
});

// expunge deletes messages
test('onExpunge', async (t) => {
  await t.context.imapFlow.mailboxCreate('expunge');

  const raw = `
Content-Type: multipart/mixed; boundary="------------cWFvDSey27tFG0hVYLqp9hs9"
MIME-Version: 1.0
To: ${t.context.alias.name}@${t.context.domain.name}
From: ${t.context.alias.name}@${t.context.domain.name}
Subject: test

This is a multi-part message in MIME format.
--------------cWFvDSey27tFG0hVYLqp9hs9
Content-Type: text/plain; charset=UTF-8; format=flowed
Content-Transfer-Encoding: 7bit

test

--------------cWFvDSey27tFG0hVYLqp9hs9
Content-Type: text/plain; charset=UTF-8; name="example.txt"
Content-Disposition: attachment; filename="example.txt"
Content-Transfer-Encoding: base64

ZXhhbXBsZQo=

--------------cWFvDSey27tFG0hVYLqp9hs9--`.trim();

  await t.context.imapFlow.append(
    'expunge',
    Buffer.from(raw),
    ['\\Seen'],
    new Date()
  );

  const mailbox = await Mailboxes.findOne(t.context.imap, t.context.session, {
    path: 'expunge'
  });

  t.is(mailbox.path, 'expunge');

  // note that a message won't get marked as deleted
  // since it has to have a Deleted flag at first
  const uids = await Messages.distinct(
    t.context.imap,
    t.context.session,
    'uid',
    {
      mailbox: mailbox._id,
      undeleted: true
    }
  );

  t.is(uids.length, 1);

  await t.context.imapFlow.mailboxOpen('expunge');

  const result = await t.context.imapFlow.messageFlagsAdd(
    uids,
    ['\\Deleted', 'NonJunk'],
    // <https://github.com/postalsys/imapflow/issues/21#issuecomment-658773009>
    { uid: true }
  );
  t.true(result);

  let data;
  t.context.imapFlow.on('expunge', (_data) => {
    data = _data;
  });

  const res = await t.context.imapFlow.messageDelete({ all: true });

  t.true(res);

  if (!data) await pWaitFor(() => Boolean(data), { timeout: ms('30s') });

  t.is(data.path, 'expunge');
  t.is(data.vanished, false);
  t.is(data.seq, 1);

  const count = await Messages.countDocuments(
    t.context.imap,
    t.context.session,
    {
      mailbox: mailbox._id
    }
  );
  t.is(count, 0);
});

// NOTE: onLsub is taken care of by onSubscribe and unSubscribe
// test('onLsub', async (t) => {});

test('onMove', async (t) => {
  // create a bunch of messages in move folder
  await t.context.imapFlow.mailboxCreate('move');
  for (let i = 0; i < 10; i++) {
    const raw = `
Date: ${new Date().toISOString()}
MIME-Version: 1.0
Content-Language: en-US
To: ${t.context.alias.name}@${t.context.domain.name}
From: ${t.context.alias.name}@${t.context.domain.name}
Subject: test-${i}
Content-Type: text/plain; charset=UTF-8; format=flowed
Content-Transfer-Encoding: 7bit

test
`.trim();

    await t.context.imapFlow.append('move', Buffer.from(raw), [], new Date());
  }

  // connect to mailbox
  await t.context.imapFlow.mailboxOpen('move');

  // attempt to move messages to "was-moved" folder
  // when it doesn't yet exist results in a fail (false)
  t.is(await t.context.imapFlow.messageMove('1:*', 'was-moved'), false);

  // move all messages to a mailbox called "was-moved" (ust exist)
  await t.context.imapFlow.mailboxCreate('was-moved');
  const result = await t.context.imapFlow.messageMove('1:*', 'was-moved');
  t.is(result.path, 'move');
  t.is(result.destination, 'was-moved');
  t.is(result.uidMap.size, 10);
});

test('onOpen', async (t) => {
  await t.context.imapFlow.mailboxCreate('opened');
  const result = await t.context.imapFlow.mailboxOpen('opened');
  t.is(result.path, 'opened');
});

test('onRename', async (t) => {
  await t.context.imapFlow.mailboxCreate(['parent', 'child']);
  const info = await t.context.imapFlow.mailboxRename(
    'parent/child',
    'important'
  );
  t.is(info.path, 'parent/child');
  t.is(info.newPath, 'important');
});

test('onSearch', async (t) => {
  await t.context.imapFlow.mailboxCreate('searchwoowoo');

  // create a bunch of seen and unseen messages
  for (let i = 0; i < 10; i++) {
    const raw = `
Date: ${new Date().toISOString()}
MIME-Version: 1.0
Content-Language: en-US
To: ${t.context.alias.name}@${t.context.domain.name}
From: Linus <${t.context.alias.name}@${t.context.domain.name}>
Subject: Beep Baz Boop unseen-test-${i}
Content-Type: text/plain; charset=UTF-8; format=flowed
Content-Transfer-Encoding: 7bit

test Snap Ya Ya Ya
`.trim();

    await t.context.imapFlow.append(
      'searchwoowoo',
      Buffer.from(raw),
      [],
      new Date()
    );
  }

  for (let i = 0; i < 10; i++) {
    const raw = `
Date: ${new Date().toISOString()}
MIME-Version: 1.0
Content-Language: en-US
To: ${t.context.alias.name}@${t.context.domain.name}
From: ${t.context.alias.name}@${t.context.domain.name}
Subject: seen-test-${i}
Content-Type: text/plain; charset=UTF-8; format=flowed
Content-Transfer-Encoding: 7bit

test
`.trim();

    await t.context.imapFlow.append(
      'searchwoowoo',
      Buffer.from(raw),
      ['\\Seen'],
      new Date()
    );
  }

  await t.context.imapFlow.mailboxOpen('searchwoowoo');

  // find all unseen messages
  const list1 = await t.context.imapFlow.search({ seen: true });
  // use OR modifier (array of 2 or more search queries)
  // (the unseen messages are the ones from Linus, none is flagged)
  const list2 = await t.context.imapFlow.search({
    seen: false,
    or: [{ flagged: true }, { from: 'linus' }]
  });
  t.is(list1.length, 10);
  t.is(list2.length, 10);
  t.notDeepEqual(list1, list2);

  //
  // iterate over all possible search params for maximum coverage
  // (we can further refine this in the future)
  //

  // booleans
  for (const key of [
    'answered',
    'deleted',
    'draft',
    'flagged',
    'seen',
    'all',
    'new',
    'old',
    'recent'
  ]) {
    await t.context.imapFlow.search({ [key]: false });

    await t.context.imapFlow.search({ [key]: true });
  }

  // strings (e.g. $text search)
  for (const key of [
    'to',
    'from',
    'cc',
    'bcc',
    'text',
    'body',
    'subject',
    'keyword',
    'unKeyword' // TODO: (?)
  ]) {
    await t.context.imapFlow.search({ [key]: 'test' });
  }

  // size
  for (const key of ['larger', 'smaller']) {
    await t.context.imapFlow.search({ [key]: 100 });
  }

  // dates
  for (const key of [
    'before',
    'on',
    'since',
    'sentBefore',
    'sentOn',
    'sentSince'
  ]) {
    await t.context.imapFlow.search({ [key]: new Date(Date.now() + 10000) });
  }
});

//
// SEARCH HEADER matches a literal term with LIKE (see
// helpers/imap/on-search.js): wildcards are literal, matching is
// case-insensitive for non-ASCII characters too, and a header that cannot
// be decoded to valid UTF-8 (which made the REGEXP operator fail every
// HEADER search of the mailbox with "utf8 err") does not break it.
//
test('onSearch > HEADER', async (t) => {
  await t.context.imapFlow.mailboxCreate('headersearch');

  const messages = [
    {
      // a truncated UTF-16 encoded-word decodes to a lone surrogate, which
      // is stored as a JSON escape and extracted by SQLite as invalid UTF-8
      subject: '=?UTF-16BE?B?2D0=?=',
      from: '=?UTF-16BE?B?2D0=?= <broken@example.com>',
      to: 'someone@example.com'
    },
    {
      subject: 'Quarterly report',
      from: '=?UTF-8?Q?=C3=89mile_100=25_S=C3=BBr?= <emile@example.com>',
      to: 'team_lead@example.com',
      listId: 'Dev List <dev-list.example.com>'
    },
    {
      subject: 'Lunch',
      from: 'Pat <pat@example.com>',
      to: 'teamXlead@example.com'
    }
  ];

  for (const message of messages) {
    const raw = [
      `Date: ${new Date().toISOString()}`,
      'MIME-Version: 1.0',
      `From: ${message.from}`,
      `To: ${message.to}`,
      `Subject: ${message.subject}`,
      message.listId ? `List-Id: ${message.listId}` : undefined,
      'Content-Type: text/plain; charset=UTF-8',
      '',
      'body'
    ]
      .filter(Boolean)
      .join('\r\n');
    await t.context.imapFlow.append(
      'headersearch',
      Buffer.from(raw),
      [],
      new Date()
    );
  }

  await t.context.imapFlow.mailboxOpen('headersearch');

  const search = async (query) => {
    const seq = await t.context.imapFlow.search(query);
    return seq.sort((a, b) => a - b);
  };

  // the mailbox holds an undecodable header: every search still works
  t.deepEqual(await search({ header: { from: 'broken' } }), [1]);

  // non-ASCII case folding, and `%` matches literally
  t.deepEqual(await search({ header: { from: 'ÉMILE 100%' } }), [2]);
  t.deepEqual(await search({ header: { from: '100% sûr' } }), [2]);

  // `_` matches literally (it would match any character otherwise)
  t.deepEqual(await search({ header: { to: 'team_lead' } }), [2]);
  t.deepEqual(await search({ header: { to: 'teamxlead' } }), [3]);

  // any header name that is indexed
  t.deepEqual(await search({ header: { 'list-id': 'DEV-LIST.example.com' } }), [
    2
  ]);

  // NOT HEADER: the header is absent or does not match
  t.deepEqual(await search({ not: { header: { from: 'example.com' } } }), []);
  t.deepEqual(await search({ not: { header: { to: 'team_lead' } } }), [1, 3]);
  t.deepEqual(await search({ not: { header: { 'list-id': 'dev' } } }), [1, 3]);

  // no match, and a wildcard alone is a literal (only one sender has one)
  t.deepEqual(await search({ header: { from: 'nobody' } }), []);
  t.deepEqual(await search({ header: { from: '%' } }), [2]);
  t.deepEqual(await search({ header: { to: '%' } }), []);
});

//
// SEARCH TEXT matches the header or body (RFC 3501 section 6.4.4), and an
// OR matches what any one of its parts matches, whatever the parts are
//
test('onSearch > TEXT and OR', async (t) => {
  await t.context.imapFlow.mailboxCreate('textsearch');

  const messages = [
    // 1: only in the subject
    { from: 'Pat <pat@example.com>', subject: 'Pineapple order', body: 'hi' },
    // 2: only in the body
    { from: 'Pat <pat@example.com>', subject: 'Order', body: 'a pineapple' },
    // 3: only in the sender
    { from: 'pineapple@example.com', subject: 'Hello', body: 'hi' },
    // 4: nowhere
    { from: 'Pat <pat@example.com>', subject: 'Other', body: 'hi' }
  ];

  for (const [i, message] of messages.entries()) {
    const raw = [
      `Date: ${new Date().toISOString()}`,
      'MIME-Version: 1.0',
      `From: ${message.from}`,
      'To: someone@example.com',
      `Subject: ${message.subject}`,
      'Content-Type: text/plain; charset=UTF-8',
      '',
      message.body
    ].join('\r\n');
    await t.context.imapFlow.append(
      'textsearch',
      Buffer.from(raw),
      // (2 and 4 are unseen)
      i % 2 === 0 ? ['\\Seen'] : [],
      new Date()
    );
  }

  await t.context.imapFlow.mailboxOpen('textsearch');

  const search = async (query) => {
    const seq = await t.context.imapFlow.search(query);
    return seq.sort((a, b) => a - b);
  };

  // TEXT matches the subject, body and sender; BODY only the body
  t.deepEqual(await search({ subject: 'pineapple' }), [1]);
  t.deepEqual(await search({ text: 'pineapple' }), [1, 2, 3]);
  t.deepEqual(await search({ text: 'PINEAPPLE' }), [1, 2, 3]);
  t.deepEqual(await search({ body: 'pineapple' }), [2]);
  t.deepEqual(await search({ not: { text: 'pineapple' } }), [4]);

  // an OR matches what any one of its parts matches
  t.deepEqual(
    await search({
      or: [
        { subject: 'pineapple' },
        { from: 'pineapple' },
        { text: 'pineapple' }
      ]
    }),
    [1, 2, 3]
  );
  t.deepEqual(
    await search({ or: [{ subject: 'pineapple' }, { body: 'pineapple' }] }),
    [1, 2]
  );
  t.deepEqual(
    await search({ or: [{ body: 'pineapple' }, { seen: true }] }),
    [1, 2, 3]
  );

  // and AND with the other criteria
  t.deepEqual(
    await search({
      seen: false,
      or: [{ subject: 'pineapple' }, { body: 'pineapple' }]
    }),
    [2]
  );

  // NOT (A OR B) is (NOT A) AND (NOT B)
  t.deepEqual(
    await search({
      not: { or: [{ subject: 'pineapple' }, { body: 'pineapple' }] }
    }),
    [3, 4]
  );

  // a part that matches every message, or that is several criteria
  t.deepEqual(
    await search({ or: [{ all: true }, { subject: 'nothing' }] }),
    [1, 2, 3, 4]
  );
  t.deepEqual(
    await search({ or: [{ new: true }, { subject: 'nothing' }] }),
    await search({ new: true })
  );
});

test('onStatus', async (t) => {
  await t.context.imapFlow.mailboxCreate('yoyo');

  // create a bunch of seen and unseen messages
  for (let i = 0; i < 10; i++) {
    const raw = `
Date: ${new Date().toISOString()}
MIME-Version: 1.0
Content-Language: en-US
To: ${t.context.alias.name}@${t.context.domain.name}
From: ${t.context.alias.name}@${t.context.domain.name}
Subject: unseen-test-${i}
Content-Type: text/plain; charset=UTF-8; format=flowed
Content-Transfer-Encoding: 7bit

test
`.trim();

    await t.context.imapFlow.append('yoyo', Buffer.from(raw), [], new Date());
  }

  for (let i = 0; i < 10; i++) {
    const raw = `
Date: ${new Date().toISOString()}
MIME-Version: 1.0
Content-Language: en-US
To: ${t.context.alias.name}@${t.context.domain.name}
From: ${t.context.alias.name}@${t.context.domain.name}
Subject: seen-test-${i}
Content-Type: text/plain; charset=UTF-8; format=flowed
Content-Transfer-Encoding: 7bit

test
`.trim();

    await t.context.imapFlow.append(
      'yoyo',
      Buffer.from(raw),
      ['\\Seen'],
      new Date()
    );
  }

  await t.context.imapFlow.mailboxOpen('yoyo');
  const status = await t.context.imapFlow.status('yoyo', {
    messages: true,
    unseen: true
  });
  t.is(status.path, 'yoyo');
  t.is(status.messages, 20);
  t.is(status.unseen, 10);
});

test('message flags set', async (t) => {
  await t.context.imapFlow.mailboxCreate('flag-set');

  const raw = `
Content-Type: multipart/mixed; boundary="------------cWFvDSey27tFG0hVYLqp9hs9"
MIME-Version: 1.0
To: ${t.context.alias.name}@${t.context.domain.name}
From: ${t.context.alias.name}@${t.context.domain.name}
Subject: test

This is a multi-part message in MIME format.
--------------cWFvDSey27tFG0hVYLqp9hs9
Content-Type: text/plain; charset=UTF-8; format=flowed
Content-Transfer-Encoding: 7bit

test

--------------cWFvDSey27tFG0hVYLqp9hs9
Content-Type: text/plain; charset=UTF-8; name="example.txt"
Content-Disposition: attachment; filename="example.txt"
Content-Transfer-Encoding: base64

ZXhhbXBsZQo=

--------------cWFvDSey27tFG0hVYLqp9hs9--`.trim();

  await t.context.imapFlow.append(
    'flag-set',
    Buffer.from(raw),
    ['\\Seen', '\\Flagged', '\\Draft'],
    new Date()
  );

  await t.context.imapFlow.mailboxOpen('flag-set');

  t.true(
    await t.context.imapFlow.messageFlagsSet({ all: true }, ['\\Deleted'])
  );

  const mailbox = await Mailboxes.findOne(t.context.imap, t.context.session, {
    path: 'flag-set'
  });

  t.is(mailbox.path, 'flag-set');

  const message = await Messages.findOne(t.context.imap, t.context.session, {
    mailbox: mailbox._id
  });

  t.deepEqual(message.flags, ['\\Deleted']);
});

test('message flags remove', async (t) => {
  await t.context.imapFlow.mailboxCreate('flag-remove');

  const raw = `
Content-Type: multipart/mixed; boundary="------------cWFvDSey27tFG0hVYLqp9hs9"
MIME-Version: 1.0
To: ${t.context.alias.name}@${t.context.domain.name}
From: ${t.context.alias.name}@${t.context.domain.name}
Subject: test

This is a multi-part message in MIME format.
--------------cWFvDSey27tFG0hVYLqp9hs9
Content-Type: text/plain; charset=UTF-8; format=flowed
Content-Transfer-Encoding: 7bit

test

--------------cWFvDSey27tFG0hVYLqp9hs9
Content-Type: text/plain; charset=UTF-8; name="example.txt"
Content-Disposition: attachment; filename="example.txt"
Content-Transfer-Encoding: base64

ZXhhbXBsZQo=

--------------cWFvDSey27tFG0hVYLqp9hs9--`.trim();

  await t.context.imapFlow.append(
    'flag-remove',
    Buffer.from(raw),
    ['\\Seen', '\\Flagged', '\\Draft'],
    new Date()
  );

  await t.context.imapFlow.mailboxOpen('flag-remove');

  // download latest to test attachment storage
  const download = await t.context.imapFlow.download('*');
  t.true(_.isObject(download) && !_.isEmpty(download));
  const content = await getStream(download.content);
  t.deepEqual(
    _.compact(splitLines(raw)).join(''),
    _.compact(splitLines(content)).join('')
  );

  t.true(
    await t.context.imapFlow.messageFlagsRemove({ all: true }, ['\\Flagged'])
  );

  const mailbox = await Mailboxes.findOne(t.context.imap, t.context.session, {
    path: 'flag-remove'
  });

  t.is(mailbox.path, 'flag-remove');

  const message = await Messages.findOne(t.context.imap, t.context.session, {
    mailbox: mailbox._id
  });

  t.deepEqual(message.flags, ['\\Seen', '\\Draft']);
});

test('sync', async (t) => {
  await t.context.wsp.request(
    {
      action: 'sync',
      timeout: ms('10s'),
      session: t.context.session
    },
    0
  );
  t.pass();
});

test('temporary storage', async (t) => {
  // add some messages to tmp
  const now = new Date();
  const subject = randomUUID();
  const raw = Buffer.from(
    `
Date: ${now.toISOString()}
MIME-Version: 1.0
Content-Language: en-US
To: foo@foo.com
From: beep@beep.com
Subject: ${subject}
Content-Type: text/plain; charset=UTF-8; format=flowed
Content-Transfer-Encoding: 7bit

test
`.trim()
  );

  const result = await t.context.wsp.request(
    {
      action: 'tmp',
      aliases: [
        {
          address: `${t.context.alias.name}@${t.context.domain.name}`,
          id: t.context.alias.id
        }
      ],
      remoteAddress: IP_ADDRESS,
      date: now.toISOString(),
      raw
    },
    0
  );

  // errors should be empty object
  t.deepEqual(result, {});

  await t.context.wsp.request(
    {
      action: 'sync',
      session: t.context.session
    },
    0
  );

  // t.is(result.date, now.toISOString());
  // t.is(result.raw.type, 'Buffer');
  // t.deepEqual(raw, Buffer.from(result.raw.data));
  // t.is(result.remoteAddress, IP_ADDRESS);
  // t.true(typeof result._id === 'string');
  // t.true(typeof result.created_at === 'string');
  // t.true(typeof result.updated_at === 'string');

  // leverage existing connection to fetch
  await t.context.imapFlow.mailboxOpen('INBOX');

  // ensure message stored
  const msg = await Messages.findOne(t.context.imap, t.context.session, {
    subject
  });

  t.true(msg !== null);
  t.is(msg.subject, subject);
});

//
// Syncs of the temporary mailbox run one at a time per alias, across
// processes: one is asked for on each delivery by every IMAP process with a
// session for the alias, and two at once could both append a message before
// either removed it.  One asked for while another runs answers at once
// (each used to wait for the lock, polling Redis, for up to 30 seconds) and
// the one running goes round again for it.
//
test('a sync asked for while another runs answers at once', async (t) => {
  t.timeout(ms('2m'));
  const { client, alias, domain } = t.context;
  // (no open handle for the mailbox, so delivery uses the temporary mailbox)
  await pWaitFor(() => t.context.sqlite.databaseMap.evictAndClose(alias.id), {
    timeout: ms('10s')
  });

  const deliver = async (subject) => {
    const result = await t.context.wsp.request(
      {
        action: 'tmp',
        aliases: [{ address: `${alias.name}@${domain.name}`, id: alias.id }],
        remoteAddress: IP_ADDRESS,
        date: new Date().toISOString(),
        raw: Buffer.from(
          `Date: ${new Date().toUTCString()}\r\nFrom: a@example.com\r\nSubject: ${subject}\r\n\r\ntest`
        )
      },
      0
    );
    t.deepEqual(result, {});
  };

  const first = randomUUID();
  await deliver(first);

  // (the append of the first message waits 10 seconds)
  const { get } = client;
  let slowed = false;
  client.get = async function (...args) {
    if (!slowed && args[0] === `alias_quota_v3:${alias.id}`) {
      slowed = true;
      await setTimeout(ms('10s'));
    }

    return get.apply(this, args);
  };

  t.teardown(() => {
    client.get = get;
  });

  const running = t.context.wsp.request(
    { action: 'sync', session: t.context.session },
    0
  );
  await pWaitFor(() => slowed, { timeout: ms('10s') });

  const second = randomUUID();
  await deliver(second);
  const start = Date.now();
  t.is(
    await t.context.wsp.request(
      { action: 'sync', session: t.context.session },
      0
    ),
    0
  );
  t.true(Date.now() - start < ms('2s'));

  // the sync running (this one, or one the delivery asked for) stored the
  // first message once it could, the second was stored too, each once, and
  // the lock was freed once done
  await running;
  const count = (subject) =>
    Messages.countDocuments(t.context.imap, t.context.session, { subject });
  await pWaitFor(
    async () => (await count(first)) === 1 && (await count(second)) === 1,
    { timeout: ms('30s') }
  );
  await setTimeout(ms('1s'));
  t.is(await count(first), 1);
  t.is(await count(second), 1);
  await pWaitFor(
    async () =>
      (await client.get(`sync_temporary_mailbox:${alias.id}`)) === null,
    { timeout: ms('10s') }
  );
  t.is(await client.get(`sync_temporary_mailbox:${alias.id}:again`), null);
});

//
// A sync that finds the lock taken leaves nothing behind that could take the
// lock later (and then hold it with no sync running, so every sync of the
// alias waited for it to expire).
//
test('a sync that finds the lock taken does not take it later', async (t) => {
  t.timeout(ms('2m'));
  const { client } = t.context;
  const key = `sync_temporary_mailbox:${t.context.alias.id}`;
  await client.set(key, 'another-process', 'PX', ms('5m'));

  // (a slow Redis: a check of the lock is still on its way at the deadline)
  const { set } = client;
  client.set = async function (...args) {
    if (args[0] === key) await setTimeout(ms('5s'));
    return set.apply(this, args);
  };

  t.teardown(() => {
    client.set = set;
  });

  const result = await t.context.wsp
    .request({ action: 'sync', session: t.context.session }, 0)
    .catch((err) => err);
  t.is(result, 0);

  // the other process is done
  await client.del(key);
  await setTimeout(ms('6s'));
  t.is(await client.get(key), null);
});

//
// The lock is kept while a sync runs, however long one append takes (the
// lock lasts a minute, and an append waiting on a busy mailbox can take
// longer, so another sync could append the same messages meanwhile).
//
test('a sync keeps its lock while one append takes long', async (t) => {
  t.timeout(ms('2m'));
  const { client, alias, domain } = t.context;
  await pWaitFor(() => t.context.sqlite.databaseMap.evictAndClose(alias.id), {
    timeout: ms('10s')
  });
  const subject = randomUUID();
  const result = await t.context.wsp.request(
    {
      action: 'tmp',
      aliases: [{ address: `${alias.name}@${domain.name}`, id: alias.id }],
      remoteAddress: IP_ADDRESS,
      date: new Date().toISOString(),
      raw: Buffer.from(
        `Date: ${new Date().toUTCString()}\r\nFrom: a@example.com\r\nSubject: ${subject}\r\n\r\ntest`
      )
    },
    0
  );
  t.deepEqual(result, {});

  // (the append of the message waits 30 seconds)
  const { get } = client;
  let slowed = false;
  client.get = async function (...args) {
    if (!slowed && args[0] === `alias_quota_v3:${alias.id}`) {
      slowed = true;
      await setTimeout(ms('30s'));
    }

    return get.apply(this, args);
  };

  t.teardown(() => {
    client.get = get;
  });

  const sync = t.context.wsp.request(
    { action: 'sync', timeout: ms('1m'), session: t.context.session },
    0
  );
  await pWaitFor(() => slowed, { timeout: ms('10s') });
  await setTimeout(ms('28s'));
  t.true((await client.pttl(`sync_temporary_mailbox:${alias.id}`)) > ms('40s'));
  await sync;
  await pWaitFor(
    async () =>
      (await Messages.countDocuments(t.context.imap, t.context.session, {
        subject
      })) === 1,
    { timeout: ms('30s') }
  );
  t.pass();
});

//
// Adds a message to the temporary mailbox as a delivery does (without asking
// for a sync, so each test asks for one itself)
//
async function addTemporaryMessage(
  t,
  subject,
  date = new Date(),
  body = 'test'
) {
  const { imap, session } = t.context;
  const tmpDb = await getTemporaryDatabase.call(imap, session);
  const message = await TemporaryMessages.create({
    instance: imap,
    session: { user: session.user, db: tmpDb },
    date,
    raw: Buffer.from(
      `Date: ${date.toUTCString()}\r\nFrom: a@example.com\r\nSubject: ${subject}\r\n\r\n${body}`
    ),
    remoteAddress: session.remoteAddress,
    mailbox: 'INBOX',
    flags: []
  });
  return { tmpDb, id: message._id.toString() };
}

function countTemporaryMessages(tmpDb) {
  return tmpDb.prepare('SELECT count(*) FROM TemporaryMessages').pluck().get();
}

//
// A message in the temporary mailbox that cannot be stored is kept there, and
// the ones after it are still stored (a sync used to stop at it, so no mail
// reached the mailbox until it was removed), and it is not tried again on the
// next sync.  The error names the alias, and one named "timeout" was taken
// for a timeout of the mailbox, which stopped every sync at that message.
//
for (const [title, username] of [
  ['a temporary message that cannot be stored does not hold back the others'],
  [
    'a message over quota for an alias that says timeout does not hold back the others',
    'news@timeout.com'
  ]
])
  test(title, async (t) => {
    const { client, alias } = t.context;
    const session = username
      ? {
          ...t.context.session,
          user: { ...t.context.session.user, username }
        }
      : t.context.session;
    // (100 KB of quota left, and the storage used is not computed again)
    //
    // (the quota is the alias's own, used up but for that: a quota of
    //  100 KB written in its cache was replaced at times by the alias's
    //  quota, which a check started when the session signed in caches
    //  when it is done, so the message fitted)
    await client.set(`storage_debounce:${alias.id}`, '1', 'PX', ms('2m'));
    const { maxQuotaPerAlias } = await Aliases.isOverQuota(
      { id: alias.id, domain: alias.domain },
      0,
      client
    );
    await Aliases.findByIdAndUpdate(alias._id, {
      $set: { storage_used: maxQuotaPerAlias - bytes('100KB') }
    });

    // (the oldest one does not fit in the quota)
    const { tmpDb, id } = await addTemporaryMessage(
      t,
      randomUUID(),
      new Date(Date.now() - 1000),
      'a'.repeat(bytes('200KB'))
    );
    const first = randomUUID();
    const second = randomUUID();
    await addTemporaryMessage(t, first);
    await addTemporaryMessage(t, second);

    const err = await t.throwsAsync(
      t.context.wsp.request({ action: 'sync', session }, 0)
    );
    t.truthy(err);

    for (const subject of [first, second])
      t.is(
        await Messages.countDocuments(t.context.imap, session, { subject }),
        1
      );

    t.is(countTemporaryMessages(tmpDb), 1);
    t.is(tmpDb.prepare('SELECT _id FROM TemporaryMessages').pluck().get(), id);

    // the next sync leaves it for now
    t.is(await t.context.wsp.request({ action: 'sync', session }, 0), 0);
    t.is(countTemporaryMessages(tmpDb), 1);
  });

//
// Other errors of one message (here the second of three) are passed over the
// same way.  A folder whose name says timeout was taken for a timeout, and a
// DOMException could not be checked at all: the check threw, so the sync
// stopped before removing the messages it had stored.
//
// serial: it replaces `Mailboxes.findOne` for every test while it runs
for (const [name, createError] of [
  [
    'an error about a folder named "Timeouts"',
    () =>
      new IMAPError('Mailbox "Timeouts" could not be created', {
        imapResponse: 'CANNOT'
      })
  ],
  ['a document that does not validate', () => new Messages({}).validateSync()],
  [
    'a DOMException',
    () => {
      try {
        structuredClone(() => {});
      } catch (err) {
        return err;
      }
    }
  ]
]) {
  test.serial(`${name} passes over that message only`, async (t) => {
    const { client, alias, session, sqlite } = t.context;
    const key = `sync_temporary_mailbox:${alias.id}`;
    const subjects = [randomUUID(), randomUUID(), randomUUID()];
    const ids = [];
    let tmpDb;
    for (const [i, subject] of subjects.entries()) {
      let id;
      ({ tmpDb, id } = await addTemporaryMessage(
        t,
        subject,
        new Date(Date.now() - 1000 * (3 - i))
      ));
      ids.push(id);
    }

    // (the second one is told apart by the address it came from)
    tmpDb
      .prepare('UPDATE TemporaryMessages SET remoteAddress = ? WHERE _id = ?')
      .run('192.0.2.99', ids[1]);
    const { findOne } = Mailboxes;
    Mailboxes.findOne = async function (instance, s, ...args) {
      if (instance === sqlite && s?.remoteAddress === '192.0.2.99')
        throw createError();
      return findOne.call(this, instance, s, ...args);
    };

    t.teardown(() => {
      Mailboxes.findOne = findOne;
    });

    await t.throwsAsync(t.context.wsp.request({ action: 'sync', session }, 0));
    const counts = await Promise.all(
      subjects.map((subject) =>
        Messages.countDocuments(t.context.imap, session, { subject })
      )
    );
    t.deepEqual(counts, [1, 0, 1]);
    t.deepEqual(
      tmpDb.prepare('SELECT _id FROM TemporaryMessages').pluck().all(),
      [ids[1]]
    );
    t.is(await client.exists(`${key}:failed:${ids[1]}`), 1);
  });
}

//
// A sync whose lock was taken by another (it expired while this one was
// blocked) stops before the next append, as the other one reads the same
// messages and would store them too.
//
test('a sync that lost its lock stops before the next message', async (t) => {
  t.timeout(ms('2m'));
  const { client, alias, session } = t.context;
  const key = `sync_temporary_mailbox:${alias.id}`;
  const first = randomUUID();
  const second = randomUUID();
  const { tmpDb } = await addTemporaryMessage(
    t,
    first,
    new Date(Date.now() - 1000)
  );
  await addTemporaryMessage(t, second);

  // (another sync takes the lock while the first message is appended)
  const { get } = client;
  let taken = false;
  client.get = async function (...args) {
    if (!taken && args[0] === `alias_quota_v3:${alias.id}`) {
      taken = true;
      await client.set(key, 'another-process', 'PX', ms('5m'));
    }

    return get.apply(this, args);
  };

  t.teardown(() => {
    client.get = get;
  });

  await t.context.wsp.request({ action: 'sync', session }, 0);
  t.true(taken);
  const count = (subject) =>
    Messages.countDocuments(t.context.imap, session, { subject });
  t.is(await count(first), 1);
  t.is(await count(second), 0);
  t.is(countTemporaryMessages(tmpDb), 1);
  t.is(await client.get(key), 'another-process');
});

//
// An error of the mailbox or of a service (here on the first message) stops
// the sync without marking the message as failed: every SQLite, Redis and
// MongoDB error is refined as a code bug, so each message of a busy mailbox
// was marked failed and kept out of the mailbox for 10 minutes.
//
// serial: it replaces `Mailboxes.findOne` for every test while it runs
for (const [name, createError] of [
  [
    'a busy mailbox',
    () => new SqliteError('database is locked', 'SQLITE_BUSY')
  ],
  ['a Redis error', () => new ReplyError('LOADING Redis is loading')]
]) {
  test.serial(
    `${name} stops the sync without marking the message as failed`,
    async (t) => {
      const { client, alias, session, sqlite } = t.context;
      const key = `sync_temporary_mailbox:${alias.id}`;
      const subjects = [randomUUID(), randomUUID(), randomUUID()];
      const ids = [];
      let tmpDb;
      for (const [i, subject] of subjects.entries()) {
        let id;
        ({ tmpDb, id } = await addTemporaryMessage(
          t,
          subject,
          new Date(Date.now() - 1000 * (3 - i))
        ));
        ids.push(id);
      }

      const { findOne } = Mailboxes;
      let thrown = 0;
      Mailboxes.findOne = async function (instance, s, ...args) {
        if (instance === sqlite && s?.user?.alias_id === alias.id && !thrown) {
          thrown++;
          throw createError();
        }

        return findOne.call(this, instance, s, ...args);
      };

      t.teardown(() => {
        Mailboxes.findOne = findOne;
      });

      await t.throwsAsync(
        t.context.wsp.request({ action: 'sync', session }, 0)
      );
      t.is(thrown, 1);
      for (const id of ids) t.is(await client.exists(`${key}:failed:${id}`), 0);
      t.is(countTemporaryMessages(tmpDb), 3);

      // the next sync stores all of them
      t.is(await t.context.wsp.request({ action: 'sync', session }, 0), 3);
      for (const subject of subjects)
        t.is(
          await Messages.countDocuments(t.context.imap, session, { subject }),
          1
        );
      t.is(countTemporaryMessages(tmpDb), 0);
    }
  );
}

//
// A Redis error while checking the lock between two messages stops the sync,
// and the messages stored before it are still removed from the temporary
// mailbox (they were left there and read again by the next sync).
//
test('a Redis error between messages still removes the ones stored', async (t) => {
  const { client, alias, session } = t.context;
  const key = `sync_temporary_mailbox:${alias.id}`;
  const first = randomUUID();
  const second = randomUUID();
  const { tmpDb } = await addTemporaryMessage(
    t,
    first,
    new Date(Date.now() - 1000)
  );
  await addTemporaryMessage(t, second);

  const { mget } = client;
  let calls = 0;
  client.mget = async function (...args) {
    if (args[0] === key && ++calls === 2)
      throw new ReplyError('LOADING Redis is loading');
    return mget.apply(this, args);
  };

  t.teardown(() => {
    client.mget = mget;
  });

  await t.throwsAsync(t.context.wsp.request({ action: 'sync', session }, 0));
  t.is(calls, 2);
  const count = (subject) =>
    Messages.countDocuments(t.context.imap, session, { subject });
  t.is(await count(first), 1);
  t.is(countTemporaryMessages(tmpDb), 1);

  t.is(await t.context.wsp.request({ action: 'sync', session }, 0), 1);
  t.is(await count(first), 1);
  t.is(await count(second), 1);
  t.is(countTemporaryMessages(tmpDb), 0);
});

//
// A sync that ends with an error (here a message over quota) still goes
// round again when another sync was asked for while it ran, since that one
// found the lock taken and returned.  (Nothing else asks for a sync here,
// as the message is not delivered through the MX server.)
//
test('a sync that fails still syncs what was asked for while it ran', async (t) => {
  const { client, alias, session, sqlite } = t.context;
  const key = `sync_temporary_mailbox:${alias.id}`;
  // (100 KB of quota left, and the storage used is not computed again)
  await client.set(`storage_debounce:${alias.id}`, '1', 'PX', ms('2m'));
  await Aliases.findByIdAndUpdate(alias._id, { $set: { storage_used: 0 } });
  await client.set(
    `alias_quota_v3:${alias.id}`,
    JSON.stringify({ maxQuotaPerAlias: bytes('100KB') }),
    'PX',
    ms('2m')
  );
  const { tmpDb, id } = await addTemporaryMessage(
    t,
    randomUUID(),
    new Date(Date.now() - 1000),
    'a'.repeat(bytes('200KB'))
  );

  // a message arrives after the sync read its last page and before it
  // releases its lock, and a sync is asked for
  const subject = randomUUID();
  const copy = () => ({ ...session, user: { ...session.user } });
  const { eval: evalScript } = client;
  let isAsked = false;
  client.eval = async function (script, count, name, ...args) {
    if (name === key && script.includes("'del'") && !isAsked) {
      isAsked = true;
      await addTemporaryMessage(t, subject);
      t.is(await syncTemporaryMailbox.call(sqlite, copy()), 0);
    }

    return evalScript.call(this, script, count, name, ...args);
  };

  t.teardown(() => {
    client.eval = evalScript;
  });

  await t.throwsAsync(syncTemporaryMailbox.call(sqlite, copy()));
  t.true(isAsked);
  t.is(await Messages.countDocuments(t.context.imap, session, { subject }), 1);
  t.is(countTemporaryMessages(tmpDb), 1);
  t.is(tmpDb.prepare('SELECT _id FROM TemporaryMessages').pluck().get(), id);
});

//
// A sync reads the temporary mailbox a page at a time, after the last message
// of the page before by date and then id.  Here more than two pages of failed
// messages (passed over) have the same date as the one after them and ids
// that sort before it, so a page read after the date alone would end the
// sync before it.  (The list of the ones passed over that was sent with each
// query instead failed past 32766 of them, which a test would need far more
// messages to show.)  Each page is read from the index on `date`, rather
// than by sorting every message left.
//
test('a sync pages by date and id past failed messages of the same date', async (t) => {
  const { client, alias, session, sqlite } = t.context;
  const key = `sync_temporary_mailbox:${alias.id}`;
  const date = new Date(Date.now() - 1000);
  const { tmpDb, id } = await addTemporaryMessage(t, randomUUID(), date);

  // (copies of it, with ids that sort before the others)
  const columns = tmpDb
    .prepare('SELECT "name" FROM pragma_table_info(?) WHERE "name" != ?')
    .pluck()
    .all('TemporaryMessages', '_id')
    .map((name) => `"${name}"`)
    .join(', ');
  const insert = tmpDb.prepare(
    `INSERT INTO "TemporaryMessages" ("_id", ${columns}) SELECT ?, ${columns} FROM "TemporaryMessages" WHERE "_id" = ?`
  );
  const ids = [id];
  for (let i = 0; i < 60; i++)
    ids.push(`0${randomUUID().replace(/-/g, '').slice(0, 23)}`);
  for (const copy of ids.slice(1)) insert.run(copy, id);
  for (const failed of ids)
    await client.set(`${key}:failed:${failed}`, '1', 'PX', ms('5m'));

  const subject = randomUUID();
  await addTemporaryMessage(t, subject, date);

  // (the pages as the sync reads them)
  const syncDb = await getTemporaryDatabase.call(sqlite, session);
  const pages = [];
  const { prepare } = syncDb;
  syncDb.prepare = function (sql, ...args) {
    const stmt = prepare.call(this, sql, ...args);
    if (!sql.startsWith('select "_id", "date" from "TemporaryMessages"'))
      return stmt;
    const { all } = stmt;
    stmt.all = function (values) {
      pages.push({ sql, values });
      return all.call(this, values);
    };

    return stmt;
  };

  t.teardown(() => {
    delete syncDb.prepare;
  });

  const stored = await syncTemporaryMailbox.call(sqlite, {
    ...session,
    user: { ...session.user }
  });
  t.is(stored, 1);
  t.is(await Messages.countDocuments(t.context.imap, session, { subject }), 1);
  t.is(countTemporaryMessages(tmpDb), ids.length);

  // three pages of 25, 25 and 12, then an empty one
  t.is(pages.length, 4);
  for (const { sql, values } of pages.slice(1)) {
    const plan = syncDb
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(values)
      .map((row) => row.detail)
      .join(' | ');
    t.regex(plan, /USING INDEX TemporaryMessages_date \(date>\?\)/);
    t.notRegex(plan, /MULTI-INDEX OR|TEMP B-TREE FOR ORDER BY/);
  }
});

//
// A sync that stores nothing does not compute the storage used again (it
// asked for it on every sync, and most find nothing to store).
//
test('a sync with no temporary messages leaves the storage used as is', async (t) => {
  const { client, alias, session } = t.context;
  const debounceKey = `storage_debounce:${alias.id}`;
  await client.del(debounceKey);
  t.is(await t.context.wsp.request({ action: 'sync', session }, 0), 0);
  t.is(await client.get(debounceKey), null);
});

//
// GETQUOTAROOT asks for a sync at most once every 30 seconds per alias, as a
// sign-in does and with the same key (some clients send it often, and each
// one asked for a sync); new mail is synced as it is delivered.
//
test('GETQUOTAROOT asks for a sync at most once in 30 seconds', async (t) => {
  t.timeout(ms('2m'));
  const { client, alias, imapFlow, wsp, session } = t.context;
  await client.del(`sync_dedup:${alias.id}`);

  const { request } = wsp;
  let syncs = 0;
  wsp.request = function (data, ...args) {
    if (data?.action === 'sync') syncs++;
    return request.call(this, data, ...args);
  };

  t.teardown(() => {
    wsp.request = request;
  });

  await imapFlow.getQuota();
  await imapFlow.getQuota();
  await pWaitFor(() => syncs > 0, { timeout: ms('10s') });
  await setTimeout(ms('1s'));
  t.is(syncs, 1);
  t.true((await client.pttl(`sync_dedup:${alias.id}`)) > 0);

  // a message delivered meanwhile is synced as it is delivered
  const subject = randomUUID();
  const { tmpDb } = await addTemporaryMessage(t, subject);
  await client.publish('sqlite_sync_request', alias.id);
  await pWaitFor(() => countTemporaryMessages(tmpDb) === 0, {
    timeout: ms('30s')
  });
  t.is(await Messages.countDocuments(t.context.imap, session, { subject }), 1);

  // and GETQUOTAROOT asks again once the 30 seconds are over
  await client.del(`sync_dedup:${alias.id}`);
  const before = syncs;
  await imapFlow.getQuota();
  await pWaitFor(() => syncs > before, { timeout: ms('10s') });
  t.pass();
});

//
// A delivery to an alias with no session in this process does not look at
// each of its connections (every delivery to a temporary mailbox in the
// cluster is sent to every IMAP process).
//
test('a sync request for an alias with no session here skips the connections', async (t) => {
  const { client, imap } = t.context;
  const { connections } = imap.server;
  t.true(connections.size > 0);
  let looked = 0;
  connections[Symbol.iterator] = function () {
    looked++;
    return Set.prototype.values.call(this);
  };

  t.teardown(() => {
    delete connections[Symbol.iterator];
  });

  await client.publish(
    'sqlite_sync_request',
    randomUUID().replace(/-/g, '').slice(0, 24)
  );
  await setTimeout(ms('1s'));
  t.is(looked, 0);
});

//
// A FETCH of `1:*` on a mailbox with an expunged message asks for a list of
// uids; each page of the FETCH asks for its own part of that list, rather
// than the whole list again (which made a FETCH of a large mailbox take time
// in proportion to the square of its size).
//
test('a FETCH of a list of uids reads each page with its own uids', async (t) => {
  t.timeout(ms('5m'));
  const { imapFlow, sqlite, alias, domain } = t.context;
  for (let i = 0; i < 60; i++) {
    await imapFlow.append(
      'INBOX',
      Buffer.from(
        [
          `Date: ${new Date().toISOString()}`,
          `To: ${alias.name}@${domain.name}`,
          'From: sender@example.com',
          `Subject: paged ${i}`,
          '',
          `body ${i}`
        ].join('\r\n')
      )
    );
  }

  await imapFlow.mailboxOpen('INBOX');
  await imapFlow.messageDelete('2', { uid: true });

  const db = sqlite.databaseMap.get(alias.id);
  const { prepare } = db;
  const lists = [];
  db.prepare = function (query, ...args) {
    const match = /from "messages".* "uid" in \(([^)]*)\)/i.exec(query);
    if (match) lists.push(match[1].split(',').length);
    return prepare.call(this, query, ...args);
  };

  t.teardown(() => {
    db.prepare = prepare;
  });

  let count = 0;
  for await (const message of imapFlow.fetch(
    '1:*',
    { uid: true, source: true },
    { uid: true }
  )) {
    if (message.source) count++;
  }

  t.is(count, 59);
  t.true(lists.length >= 3);
  t.true(lists.every((length) => length <= 25));
});

//
// A Sieve script that files a message into several mailboxes stores it in
// each of them (RFC 5228), from the temporary mailbox as well, once each,
// and within the quota.
//
async function deliverWithSieve(
  t,
  content,
  count = 1,
  fromLines = ['From: sender@example.com']
) {
  const { alias, domain, user } = t.context;
  await SieveScripts.create({
    alias: alias._id,
    user: user._id,
    domain: domain._id,
    name: randomUUID(),
    content,
    is_active: true
  });
  const subject = randomUUID();
  const raw = Buffer.from(
    [
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <${subject}@example.com>`,
      `To: ${alias.name}@${domain.name}`,
      ...fromLines,
      `Subject: ${subject}`,
      '',
      'x'.repeat(10_000)
    ].join('\r\n')
  );
  const results = await Promise.all(
    Array.from({ length: count }, () =>
      t.context.wsp.request(
        {
          action: 'tmp',
          aliases: [{ address: `${alias.name}@${domain.name}`, id: alias.id }],
          remoteAddress: IP_ADDRESS,
          sender: 'sender@example.com',
          date: new Date().toISOString(),
          raw
        },
        0
      )
    )
  );
  for (const result of results) t.deepEqual(result, {});
  return { subject, size: raw.length };
}

async function countByMailbox(t, subject) {
  const { imap, session } = t.context;
  const mailboxes = await Mailboxes.find(imap, session, {});
  const paths = new Map(mailboxes.map((m) => [m._id.toString(), m.path]));
  const counts = {};
  for (const message of await Messages.find(imap, session, { subject })) {
    const path = paths.get(message.mailbox.toString());
    counts[path] = (counts[path] || 0) + 1;
  }

  return counts;
}

test('sieve copies of a message are stored once, with one alert', async (t) => {
  const events = utils.captureNotifications(
    t.context.client,
    t.context.alias.id
  );
  t.teardown(() => events.stop());
  const { subject } = await deliverWithSieve(
    t,
    'require ["fileinto", "mailbox", "copy"];\nfileinto :copy :create "A";\nfileinto :copy :create "B";\nfileinto :copy :create "C";',
    3
  );
  t.deepEqual(await countByMailbox(t, subject), { INBOX: 1, A: 1, B: 1, C: 1 });
  await pWaitFor(() => events.of('newMessage').length >= 4, {
    timeout: ms('10s')
  });
  t.is(events.of('newMessage').filter((e) => !e.suppressAlert).length, 1);
});

test('a sieve redirect is sent once, however many times the message is delivered', async (t) => {
  const { queue } = Emails;
  const sent = [];
  let release;
  const queued = new Promise((resolve) => {
    release = resolve;
  });
  Emails.queue = async ({ info }) => {
    sent.push(info.envelope.to);
    await queued;
    return {};
  };

  t.teardown(() => {
    Emails.queue = queue;
    release();
  });

  const { alias, domain, user } = t.context;
  const address = `${alias.name}@${domain.name}`;
  // (a redirect without :copy stores nothing, so each delivery ran it again)
  await SieveScripts.create({
    alias: alias._id,
    user: user._id,
    domain: domain._id,
    name: randomUUID(),
    content: 'redirect "elsewhere@example.net";',
    is_active: true
  });
  const subject = randomUUID();
  const raw = Buffer.from(
    [
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <${subject}@example.com>`,
      `To: ${address}`,
      'From: sender@example.com',
      `Subject: ${subject}`,
      '',
      'test'
    ].join('\r\n')
  );
  const deliver = () =>
    t.context.wsp.request(
      {
        action: 'tmp',
        aliases: [{ address, id: alias.id }],
        remoteAddress: IP_ADDRESS,
        sender: 'sender@example.com',
        date: new Date().toISOString(),
        raw
      },
      0
    );

  // while one delivery is redirecting it, another is deferred (the first can
  // still fail), and one after it does not redirect it again
  const first = deliver();
  await pWaitFor(() => sent.length > 0, { timeout: ms('10s') });
  const second = await deliver();
  t.is(second[address]?.responseCode, 421);
  release();
  t.deepEqual(await first, {});
  t.deepEqual(await deliver(), {});
  t.deepEqual(sent, [['elsewhere@example.net']]);
  t.deepEqual(await countByMailbox(t, subject), {});
});

// the message a redirect queued (with the outbound queue itself, which takes
// only a From of the alias)
async function getRedirected(t, to) {
  const emails = await Emails.find({ 'envelope.to': to }).lean();
  t.is(emails.length, 1);
  const [email] = emails;
  const message = await Emails.getMessage(email.message);
  const raw = message.toString();
  // (unfolded, RFC 5322 section 2.2.3)
  const headers = raw
    .slice(0, raw.indexOf('\r\n\r\n') + 2)
    .replaceAll(/\r\n[ \t]+/g, ' ');
  return { email, headers };
}

test('a sieve redirect sends a message from another sender as the alias, as a forward', async (t) => {
  const { alias, domain } = t.context;
  const address = `${alias.name}@${domain.name}`;
  const to = `redirected-${randomUUID()}@example.net`;
  const { subject } = await deliverWithSieve(
    t,
    `require ["copy"];\nredirect :copy "${to}";`
  );
  const { email, headers } = await getRedirected(t, to);
  t.is(email.envelope.from, address);
  t.is(email.alias.toString(), alias.id);
  t.is(email.domain.toString(), domain.id);
  t.is(email.subject, subject);
  t.regex(
    headers,
    new RegExp(`^From: "sender@example\\.com" <${address}>\r$`, 'm')
  );
  t.regex(headers, /^X-Original-From: sender@example\.com\r$/m);
  t.regex(headers, /^Reply-To: sender@example\.com\r$/m);
  // (with :copy it is also kept)
  t.deepEqual(await countByMailbox(t, subject), { INBOX: 1 });
});

test('a sieve redirect cannot send a message as someone else of the domain', async (t) => {
  const { alias, domain } = t.context;
  const address = `${alias.name}@${domain.name}`;
  const admin = `admin@${domain.name}`;
  const to = `redirected-${randomUUID()}@example.net`;
  // (a script cannot change who a message is from: From and Sender are
  // protected headers, and a script changing them is refused)
  for (const name of ['From', 'Sender']) {
    await t.throwsAsync(
      SieveScripts.create({
        alias: alias._id,
        user: t.context.user._id,
        domain: domain._id,
        name: randomUUID(),
        content: `require "editheader";\naddheader "${name}" "${admin}";`
      }),
      { message: new RegExp(`protected header: ${name}`, 'i') }
    );
  }

  await deliverWithSieve(t, `require ["copy"];\nredirect :copy "${to}";`, 1, [
    `From: "The Admin" <${admin}>`,
    `From: ${admin}`,
    `Sender: ${admin}`,
    'Reply-To: replies@example.com'
  ]);
  const { email, headers } = await getRedirected(t, to);
  t.is(email.envelope.from, address);
  const from = headers.match(/^From: .*$/gm);
  t.deepEqual(from, [`From: "${admin}" <${address}>`]);
  t.notRegex(headers, /^sender:/im);
  t.regex(headers, new RegExp(`^X-Original-From: ${admin}\r$`, 'm'));
  // (a Reply-To it had is kept)
  t.regex(headers, /^Reply-To: replies@example\.com\r$/m);
});

test('a sieve redirect names the sender by the From field as it was sent', async (t) => {
  const { alias, domain } = t.context;
  const address = `${alias.name}@${domain.name}`;
  const to = `redirected-${randomUUID()}@example.net`;
  const word = (text) => `=?utf-8?B?${Buffer.from(text).toString('base64')}?=`;
  // (sent by sender@example.com: with its encoded-words decoded first, a
  // comment hides that address and the field reads as the other one)
  await deliverWithSieve(t, `require ["copy"];\nredirect :copy "${to}";`, 1, [
    `From: ${word('ceo@example.org (')} <sender@example.com> (${word(')')})`
  ]);
  const { headers } = await getRedirected(t, to);
  t.regex(
    headers,
    new RegExp(`^From: "sender@example\\.com" <${address}>\r$`, 'm')
  );
  t.regex(headers, /^X-Original-From: sender@example\.com\r$/m);
  t.regex(headers, /^Reply-To: sender@example\.com\r$/m);
});

test('a sieve redirect that cannot be sent keeps the message', async (t) => {
  const { queue } = Emails;
  Emails.queue = async () => {
    throw new Error('the outbound queue refused it');
  };

  t.teardown(() => {
    Emails.queue = queue;
  });
  const { subject } = await deliverWithSieve(
    t,
    'redirect "elsewhere@example.net";'
  );
  t.deepEqual(await countByMailbox(t, subject), { INBOX: 1 });
});

test('a sieve copy to "Junk" goes to the spam folder', async (t) => {
  const { subject } = await deliverWithSieve(
    t,
    'require ["fileinto", "copy"];\nfileinto :copy "Junk";'
  );
  t.deepEqual(await countByMailbox(t, subject), { INBOX: 1, Spam: 1 });
});

test('a sieve copy to a mailbox that does not exist creates it', async (t) => {
  const { subject } = await deliverWithSieve(
    t,
    'require "fileinto";\nfileinto "Missing";\nkeep;'
  );
  t.deepEqual(await countByMailbox(t, subject), { INBOX: 1, Missing: 1 });
});

// (the folder is named by the message: its subject, written by the sender)
test('a sieve folder named by a message is bounded as a created one is', async (t) => {
  // (the first wildcard of the match, 40 levels deep)
  const folder = `${'$'.concat('{1}/').repeat(40)}x`;
  const { subject } = await deliverWithSieve(
    t,
    `require ["fileinto", "mailbox", "variables"];\nif header :matches "Subject" "*" { fileinto :create "${folder}"; }\nkeep;`
  );
  t.deepEqual(await countByMailbox(t, subject), { INBOX: 1 });
});

test('a sieve folder is not created past the limit of mailboxes', async (t) => {
  const { imap, session } = t.context;
  const { maxMailboxes } = config;
  config.maxMailboxes = await Mailboxes.countDocuments(imap, session, {});
  t.teardown(() => {
    config.maxMailboxes = maxMailboxes;
  });
  const { subject } = await deliverWithSieve(
    t,
    'require ["fileinto", "mailbox"];\nfileinto :create "OneMore";'
  );
  t.deepEqual(await countByMailbox(t, subject), { INBOX: 1 });
  t.is(await Mailboxes.countDocuments(imap, session, {}), config.maxMailboxes);
});

test('sieve copies of a message stay within the quota', async (t) => {
  const { alias, client } = t.context;
  const size = 10_200;
  await Aliases.updateOne({ _id: alias._id }, { $set: { storage_used: 0 } });
  await client.set(
    `alias_quota_v3:${alias.id}`,
    JSON.stringify({ maxQuotaPerAlias: size * 3, domainMaxQuota: 1e12 }),
    'PX',
    ms('1h')
  );
  const lines = ['require ["fileinto", "mailbox"];'];
  for (let i = 0; i < 10; i++) lines.push(`fileinto :create "F${i}";`);
  const { subject } = await deliverWithSieve(t, lines.join('\n'));
  const counts = await countByMailbox(t, subject);
  const stored = Object.values(counts).reduce((a, b) => a + b, 0);
  t.true(stored >= 1 && stored <= 3, `${stored} stored`);
});

test('sieve copies of a message in the temporary mailbox are stored on sync', async (t) => {
  await pWaitFor(
    () => t.context.sqlite.databaseMap.evictAndClose(t.context.alias.id),
    { timeout: ms('10s') }
  );
  const { subject } = await deliverWithSieve(
    t,
    'require ["fileinto", "mailbox", "copy"];\nfileinto :copy :create "Archive";'
  );
  await t.context.wsp.request(
    { action: 'sync', session: t.context.session },
    0
  );
  // (the sync the delivery asked for may be the one storing it, as a sync
  //  asked for while another runs answers at once)
  await pWaitFor(
    async () => {
      const counts = await countByMailbox(t, subject);
      return counts.Archive === 1;
    },
    { timeout: ms('30s') }
  ).catch(() => {});
  t.deepEqual(await countByMailbox(t, subject), { INBOX: 1, Archive: 1 });
});

test('a delivery without a sieve script does not list the mailboxes', async (t) => {
  const { find } = Mailboxes;
  let finds = 0;
  Mailboxes.find = function (...args) {
    finds++;
    return find.apply(this, args);
  };

  t.teardown(() => {
    Mailboxes.find = find;
  });

  const { alias, domain } = t.context;
  const result = await t.context.wsp.request(
    {
      action: 'tmp',
      aliases: [{ address: `${alias.name}@${domain.name}`, id: alias.id }],
      remoteAddress: IP_ADDRESS,
      date: new Date().toISOString(),
      raw: Buffer.from(
        `Date: ${new Date().toUTCString()}\r\nFrom: a@example.com\r\nSubject: ${randomUUID()}\r\n\r\ntest`
      )
    },
    0
  );
  t.deepEqual(result, {});
  t.is(finds, 0);
});

test('large mailbox', async (t) => {
  const { imapFlow, alias, domain } = t.context;

  let mailbox = await Mailboxes.findOne(t.context.imap, t.context.session, {
    path: 'INBOX'
  });

  // Get original storage used before appending the large message
  const originalStorageUsed = await Aliases.getStorageUsed(alias);

  const existingRaw = `Date: ${new Date().toISOString()}
To: ${alias.name}@${domain.name}
From: ${alias.name}@${domain.name}
Subject: test
Mime-Version: 1.0
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

`;
  const randomString = Array.from({
    length: bytes(env.SMTP_MESSAGE_MAX_SIZE) - existingRaw.length
  }).join('a');

  //
  // TODO: if we have the below then attachment gets created
  //
  /*
  const raw = `
Date: ${new Date().toISOString()}
MIME-Version: 1.0
Content-Language: en-US
To: ${alias.name}@${domain.name}
From: ${alias.name}@${domain.name}
Subject: test
Content-Type: text/plain; charset=UTF-8; format=flowed
Content-Transfer-Encoding: 7bit

${randomString}`.trim();
  */

  const raw = Buffer.from(`${existingRaw}${randomString}`.trim());

  await imapFlow.append('INBOX', raw, [], new Date());

  // Wait a bit for the background storage update
  await setTimeout(1000);

  // Get storage after append
  const storageUsed = await Aliases.getStorageUsed(alias);

  // Log storage info for debugging
  t.log(`Original storage: ${originalStorageUsed} bytes`);
  t.log(`Storage after append: ${storageUsed} bytes`);
  t.log(`Raw message size: ${raw.length} bytes`);

  // Verify brotli compression is working:
  // The raw message is ~1MB of repeated 'a' characters.
  // Without compression, storage would increase by ~1MB.
  // With brotli compression, the highly repetitive content compresses to almost nothing,
  // so the storage increase should be minimal (may even fit in existing SQLite pages).
  //
  // Key assertion: storage should NOT increase by anywhere near the raw message size.
  // If compression wasn't working, we'd see storage increase by ~1MB.
  const storageIncrease = storageUsed - originalStorageUsed;
  t.log(`Storage increase: ${storageIncrease} bytes`);

  // The storage increase should be much less than the raw message size.
  // Without compression: increase would be ~1MB (raw.length)
  // With compression: increase should be <50KB (the compressed data + metadata)
  t.true(
    storageIncrease < 50000,
    `Storage increase (${storageIncrease}) should be less than 50KB due to brotli compression of ${raw.length} byte message`
  );

  await imapFlow.mailboxOpen('INBOX');
  const download = await imapFlow.download('*');
  const content = await getStream(download.content);
  // There are 8 lines with line endings. If each \n (1 byte) is converted
  // to \r\n (2 bytes), that's 8 extra bytes.
  t.is(content.length, raw.length + 8);
  t.is(splitLines(content).join('\n'), splitLines(raw.toString()).join('\n'));

  mailbox = await Mailboxes.findById(
    t.context.imap,
    t.context.session,
    mailbox._id
  );

  t.is(mailbox.uidNext, 2);

  for (let i = 0; i < 10; i++) {
    const raw = Buffer.from(
      `Date: ${new Date().toISOString()}
To: ${alias.name}@${domain.name}
From: ${alias.name}@${domain.name}
Subject: test #${i}
Mime-Version: 1.0
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

${i}`.trim()
    );

    await imapFlow.append('INBOX', raw, [], new Date());
  }

  await imapFlow.mailboxOpen('INBOX');

  const uids = [];
  for await (const message of imapFlow.fetch('1:*', {
    envelope: true
  })) {
    uids.push(message.uid);
  }

  for (const uid of uids) {
    // <https://github.com/postalsys/imapflow/issues/203>

    const stream = await imapFlow.download(uid, undefined, {
      chunkSize: 12500049
    });

    await getStream(stream.content);
  }
});

test('jpeg', async (t) => {
  await t.context.imapFlow.mailboxCreate('jpg');
  await t.context.imapFlow.mailboxOpen('jpg');
  const base64image = fs
    .readFileSync(path.join(__dirname, 'test.jpeg'))
    .toString('base64');
  t.is(base64image.length, 169996);
  const raw = `
Content-Type: multipart/mixed; boundary="------------CCi27vuUgvvY8z40K2vKMsFm"
Message-ID: <85c6ad5f-915a-47ab-b32b-2dd4a7ca4602@forwardemail.net>
Date: Wed, 5 Feb 2025 15:44:07 -0600
MIME-Version: 1.0
Content-Language: en-US
To: jpg@forwardemail.dev
From: Forward Email <support@forwardemail.net>
Subject: test

This is a multi-part message in MIME format.
--------------CCi27vuUgvvY8z40K2vKMsFm
Content-Type: text/plain; charset=UTF-8; format=flowed
Content-Transfer-Encoding: 7bit

test

--------------CCi27vuUgvvY8z40K2vKMsFm
Content-Type: image/jpeg; name="test.jpeg"
Content-Disposition: attachment; filename="test.jpeg"
Content-Transfer-Encoding: base64

${base64image}
--------------CCi27vuUgvvY8z40K2vKMsFm--
`.trim();

  await t.context.imapFlow.append('jpg', Buffer.from(raw), [], new Date());

  // ensure that the attachment is stored properly
  const attachments = await Attachments.find(
    t.context.imap,
    t.context.session,
    { size: base64image.length }
  );
  t.is(attachments.length, 1);
  const base64 = Buffer.from(attachments[0].body, 'hex');
  t.is(base64.length, base64image.length);
  t.is(base64.toString(), base64image);

  await t.context.imapFlow.mailboxOpen('jpg');
  const download = await t.context.imapFlow.download('*');
  const content = await getStream(download.content);
  t.true(splitLines(raw).join('') === splitLines(content).join(''));
});

test('deduplicates attachments through IMAP append, FETCH, and expunge', async (t) => {
  const { imap, imapFlow, session } = t.context;
  const mailboxPath = `attachment-lifecycle-${randomUUID()}`;
  const body = Buffer.from(`attachment body ${randomUUID()}`);
  const encoded = body.toString('base64');
  const raw = `
MIME-Version: 1.0
From: sender@example.com
To: recipient@example.com
Subject: attachment lifecycle
Content-Type: multipart/mixed; boundary="attachment-lifecycle"

--attachment-lifecycle
Content-Type: text/plain; charset=UTF-8
Content-Transfer-Encoding: 7bit

attachment lifecycle message
--attachment-lifecycle
Content-Type: application/octet-stream; name="attachment.bin"
Content-Disposition: attachment; filename="attachment.bin"
Content-Transfer-Encoding: base64

${encoded}
--attachment-lifecycle--
`.trim();

  await imapFlow.mailboxCreate(mailboxPath);
  const first = await imapFlow.append(
    mailboxPath,
    Buffer.from(raw),
    [],
    new Date()
  );
  const second = await imapFlow.append(
    mailboxPath,
    Buffer.from(raw),
    [],
    new Date()
  );

  const attachments = await Attachments.find(imap, session, {});
  t.is(attachments.length, 1);
  t.is(attachments[0].counter, 2);
  t.deepEqual(Buffer.from(attachments[0].body), Buffer.from(encoded));

  await imapFlow.mailboxOpen(mailboxPath);
  const download = await imapFlow.download(String(second.uid), undefined, {
    uid: true
  });
  const content = await getStream(download.content);
  t.true(content.includes(encoded));

  await imapFlow.messageFlagsAdd(String(first.uid), ['\\Deleted'], {
    uid: true
  });
  await imapFlow.messageDelete(String(first.uid), { uid: true });
  let stored = await Attachments.findOne(imap, session, {
    hash: attachments[0].hash
  });
  t.truthy(stored);
  t.is(stored.counter, 1);

  await imapFlow.messageFlagsAdd(String(second.uid), ['\\Deleted'], {
    uid: true
  });
  await imapFlow.messageDelete(String(second.uid), { uid: true });
  stored = await Attachments.findOne(imap, session, {
    hash: attachments[0].hash
  });
  t.is(stored, null);
});

//
// The daily Trash/Spam/Junk purge (getDatabase deferred maintenance) used to
// delete the Messages rows without releasing their attachments, so the
// attachment rows (most of a mailbox's size) were never freed.
//
test('the Trash purge releases the attachments of purged messages', async (t) => {
  const { imap, imapFlow, session, sqlite, alias, client } = t.context;

  function message(label, encoded) {
    return Buffer.from(
      `
MIME-Version: 1.0
From: sender@example.com
To: recipient@example.com
Subject: ${label}
Content-Type: multipart/mixed; boundary="purge-boundary"

--purge-boundary
Content-Type: text/plain; charset=UTF-8

${label}
--purge-boundary
Content-Type: application/octet-stream; name="${label}.bin"
Content-Disposition: attachment; filename="${label}.bin"
Content-Transfer-Encoding: base64

${encoded}
--purge-boundary--
`.trim()
    );
  }

  const shared = Buffer.from(`shared ${randomUUID()}`).toString('base64');
  const unique = Buffer.from(`unique ${randomUUID()}`).toString('base64');

  // the shared attachment is also referenced by a message in INBOX
  await imapFlow.append('INBOX', message('kept', shared), [], new Date());
  await imapFlow.append('Trash', message('shared', shared), ['\\Deleted']);
  await imapFlow.append('Trash', message('unique', unique), ['\\Deleted']);

  const before = await Attachments.find(imap, session, {});
  t.is(before.length, 2);
  const sharedHash = before.find(
    (a) => Buffer.from(a.body).toString() === shared
  ).hash;
  const uniqueHash = before.find(
    (a) => Buffer.from(a.body).toString() === unique
  ).hash;

  // run the purge now rather than on the next day's first open
  await client.del(`trash_check:${alias.id}`);
  await getDatabase(sqlite, alias, session);

  const trash = await Mailboxes.findOne(imap, session, { path: 'Trash' });
  await pWaitFor(
    async () =>
      (await Messages.countDocuments(imap, session, {
        mailbox: trash._id
      })) === 0,
    { timeout: ms('30s') }
  );

  await pWaitFor(
    async () =>
      (await Attachments.findOne(imap, session, { hash: uniqueHash })) === null,
    { timeout: ms('10s') }
  );

  const kept = await Attachments.findOne(imap, session, { hash: sharedHash });
  t.truthy(kept);
  t.is(kept.counter, 1);

  // the message that still references it is intact
  await imapFlow.mailboxOpen('INBOX');
  const download = await imapFlow.download('*');
  const content = await getStream(download.content);
  t.true(content.includes(shared));
});

//
// Failed logins are only counted once verified, so parallel attempts used to
// all pass the failed-attempt check: the number verified at once per client
// is now bounded by the same limit.
//
test('bounds authentication attempts in progress from one client', async (t) => {
  const { alias, domain, port, pass, client } = t.context;
  const { smtpLimitAuth } = config;
  config.smtpLimitAuth = 2;
  t.teardown(() => {
    config.smtpLimitAuth = smtpLimitAuth;
  });

  function login(password) {
    return new Promise((resolve, reject) => {
      const socket = net.connect(port, IP_ADDRESS);
      let data = '';
      let sent = false;
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        data += chunk;
        if (!sent && data.includes('\r\n')) {
          sent = true;
          socket.write(
            `a LOGIN "${alias.name}@${domain.name}" "${password}"\r\n`
          );
        }

        const line = data.split('\r\n').find((l) => l.startsWith('a '));
        if (line) {
          socket.end('b LOGOUT\r\n');
          resolve(line);
        }
      });
      socket.on('error', reject);
    });
  }

  // (different passwords: the same one is verified by one attempt at a time)
  const responses = await Promise.all(
    Array.from({ length: 8 }, (_, i) => login(`wrong-password-${i}`))
  );
  t.true(responses.every((line) => line.startsWith('a NO')));
  t.true(
    responses.some((line) => /authentication attempts in progress/.test(line)),
    `${responses.join('\n')}`
  );

  // every slot was given back
  const { keyPrefix } = client.options;
  const getKeys = async (pattern) => {
    const keys = await client.keys(`${keyPrefix}${pattern}`);
    return keys.map((key) => key.slice(keyPrefix.length));
  };

  await pWaitFor(
    async () => {
      const keys = await getKeys(`auth_inflight_${config.env}:*`);
      const values = await Promise.all(keys.map((key) => client.get(key)));
      return values.every((value) => Number(value) === 0);
    },
    { timeout: ms('10s') }
  );

  // (the failed attempts counted above are forgotten)
  for (const key of [
    ...(await getKeys(`auth_limit_${config.env}:*`)),
    ...(await getKeys(`auth_attempts_${config.env}:*`))
  ])
    await client.del(key);

  // the same wrong password sent at once is refused as wrong every time
  const repeated = await Promise.all(
    Array.from({ length: 8 }, () => login('wrong-password'))
  );
  t.true(
    repeated.every((line) => line.startsWith('a NO [AUTHENTICATIONFAILED]')),
    `${repeated.join('\n')}`
  );

  // one distinct wrong password was counted, so the right one still works
  t.regex(await login(pass), /^a OK/);

  // and valid logins answered from the auth cache are never limited
  const valid = await Promise.all(Array.from({ length: 8 }, () => login(pass)));
  t.true(
    valid.every((line) => line.startsWith('a OK')),
    `${valid.join('\n')}`
  );

  // nor are the same valid logins sent at once before one is cached (as a
  // mail client opening several connections does): only one is verified
  await client.del(getAuthCacheKey(`${alias.name}@${domain.name}`, pass));
  const uncached = await Promise.all(
    Array.from({ length: 8 }, () => login(pass))
  );
  t.true(
    uncached.every((line) => line.startsWith('a OK')),
    `${uncached.join('\n')}`
  );
});

test('promotes an attachment-bearing temporary message into IMAP', async (t) => {
  const { imap, imapFlow, session } = t.context;
  const body = Buffer.from(`temporary attachment ${randomUUID()}`);
  const encoded = body.toString('base64');
  const raw = `
MIME-Version: 1.0
From: sender@example.com
To: recipient@example.com
Subject: temporary attachment promotion
Content-Type: multipart/mixed; boundary="temporary-attachment"

--temporary-attachment
Content-Type: text/plain; charset=UTF-8

queued message
--temporary-attachment
Content-Type: application/octet-stream; name="queued.bin"
Content-Disposition: attachment; filename="queued.bin"
Content-Transfer-Encoding: base64

${encoded}
--temporary-attachment--
`.trim();
  const tmpDb = await getTemporaryDatabase.call(imap, session);
  await TemporaryMessages.create({
    instance: imap,
    session: { user: session.user, db: tmpDb },
    date: new Date(),
    raw: Buffer.from(raw),
    remoteAddress: session.remoteAddress,
    mailbox: 'INBOX',
    flags: []
  });

  // (as a delivery asks for it, see `sqlite_sync_request` in imap-server.js)
  await t.context.client.publish('sqlite_sync_request', session.user.alias_id);
  await pWaitFor(
    () =>
      tmpDb
        .prepare('SELECT count(*) AS count FROM TemporaryMessages')
        .pluck()
        .get() === 0,
    { timeout: ms('30s') }
  );

  const attachments = await Attachments.find(imap, session, {});
  t.is(attachments.length, 1);
  t.is(attachments[0].counter, 1);

  await imapFlow.mailboxOpen('INBOX');
  const download = await imapFlow.download('*');
  const content = await getStream(download.content);
  t.true(content.includes(encoded));
});

test('atomically deduplicates concurrent attachment writes', async (t) => {
  const { imap, session } = t.context;
  const body = Buffer.from(`attachment-${randomUUID()}`);
  const magic = 1;
  const createNode = (attachmentId, value) => ({
    attachmentId,
    body: value,
    contentType: 'application/octet-stream',
    lineCount: 1,
    magic,
    transferEncoding: 'base64'
  });

  const attachments = await Promise.all([
    imap.attachmentStorage.create(imap, session, createNode('ATT00001', body)),
    imap.attachmentStorage.create(
      imap,
      session,
      createNode('ATT00002', new Uint8Array(body))
    ),
    imap.attachmentStorage.create(
      imap,
      session,
      createNode('ATT00003', { type: 'Buffer', data: [...body] })
    ),
    imap.attachmentStorage.create(
      imap,
      session,
      createNode('ATT00004', Buffer.from(body))
    )
  ]);

  const hashes = new Set(attachments.map((attachment) => attachment.hash));
  t.is(hashes.size, 1);
  t.true(attachments[0].hash.startsWith('sha256:'));

  const stored = await Attachments.findOne(imap, session, {
    hash: attachments[0].hash
  });
  t.truthy(stored);
  t.is(stored.counter, attachments.length);
  t.is(stored.magic, magic * attachments.length);
  t.deepEqual(Buffer.from(stored.body), body);
});

test('rejects unsupported attachment body values before storage', async (t) => {
  const error = await t.throwsAsync(
    t.context.imap.attachmentStorage.create(t.context.imap, t.context.session, {
      attachmentId: 'ATT00001',
      body: 'not a binary body',
      contentType: 'application/octet-stream',
      lineCount: 1,
      magic: 1,
      transferEncoding: 'base64'
    })
  );

  t.true(error.isCodeBug);
  t.is(
    error.message,
    'Attachment body must be a Buffer, an ArrayBuffer view, or a serialized Buffer'
  );
});

test('FETCH parses a legacy raw MIME-tree string before rebuilding', async (t) => {
  const { alias, domain, imap, imapFlow, session } = t.context;
  const raw = `
Date: ${new Date().toISOString()}
MIME-Version: 1.0
To: ${alias.name}@${domain.name}
From: ${alias.name}@${domain.name}
Subject: legacy MIME-tree fetch
Content-Type: multipart/mixed; boundary="legacy-boundary"

--legacy-boundary
Content-Type: text/plain; charset=UTF-8

legacy MIME-tree body
--legacy-boundary
Content-Type: application/octet-stream; name="test.txt"
Content-Disposition: attachment; filename="test.txt"
Content-Transfer-Encoding: base64

dGVzdC1hdHRhY2htZW50
--legacy-boundary--
`.trim();

  const appended = await imapFlow.append('INBOX', Buffer.from(raw), []);
  const message = await Messages.findOne(imap, session, { uid: appended.uid });
  t.truthy(message);

  // Simulate a legacy record whose packed MIME metadata decodes to raw source.
  await Messages.findOneAndUpdate(
    imap,
    session,
    { _id: message._id },
    { $set: { mimeTree: raw } }
  );

  await imapFlow.mailboxOpen('INBOX');
  const download = await imapFlow.download(String(appended.uid), undefined, {
    uid: true
  });
  const content = await getStream(download.content);

  t.true(splitLines(content).join('').includes('legacy MIME-tree body'));
  t.true(splitLines(content).join('').includes('dGVzdC1hdHRhY2htZW50'));
});

test('imap_flag_consistency_test', async (t) => {
  const { imapFlow, alias, domain } = t.context;
  const mailboxPath = 'INBOX'; // Or a dedicated test mailbox

  // 1. Append multiple messages
  const messageContent1 = `To: ${alias.name}@${domain.name}\nFrom: test1@example.com\nSubject: Test Message 1\n\nBody 1`;
  const messageContent2 = `To: ${alias.name}@${domain.name}\nFrom: test2@example.com\nSubject: Test Message 2\n\nBody 2`;
  const messageContent3 = `To: ${alias.name}@${domain.name}\nFrom: test3@example.com\nSubject: Test Message 3\n\nBody 3`;

  await imapFlow.append(
    mailboxPath,
    Buffer.from(messageContent1),
    [],
    new Date()
  );
  await imapFlow.append(
    mailboxPath,
    Buffer.from(messageContent2),
    [],
    new Date()
  );
  await imapFlow.append(
    mailboxPath,
    Buffer.from(messageContent3),
    [],
    new Date()
  );

  // Open mailbox to get message counts and UIDs if needed for store by UID
  await imapFlow.mailboxOpen(mailboxPath);
  t.is(imapFlow.mailbox.exists, 3, 'Should have 3 messages initially');

  // 2. Initial Flag Verification (Optional)
  let messages = [];
  for await (const msg of imapFlow.fetch('1:*', { flags: true })) {
    messages.push(msg);
  } // End of first fetch loop

  // Assuming UIDs are 1, 2, 3. If using sequence numbers, ensure mailbox is open.
  // Using sequence number for simplicity here, ensure mailbox is selected.
  await imapFlow.messageFlagsAdd('2', ['\\Answered']);
  // Or using UID: const storeResult = await imapFlow.messageStore("2", { flags: ["\\Answered"] }, { byUid: true });
  // Check storeResult if necessary, though the main check is fetching flags again.

  // 4. Verify Flags on All Messages
  messages = [];
  for await (const msg of imapFlow.fetch('1:*', { flags: true })) {
    messages.push(msg);
  }

  t.is(messages.length, 3, 'Should still have 3 messages');

  // Message 1 (sequence 1) should NOT be answered
  t.false(
    messages[0].flags.has('\\Answered'),
    'Msg 1 (seq 1) should NOT have \\Answered flag'
  );

  // Message 2 (sequence 2) SHOULD be answered
  t.true(
    messages[1].flags.has('\\Answered'),
    'Msg 2 (seq 2) SHOULD have \\Answered flag'
  );

  // Message 3 (sequence 3) should NOT be answered
  t.false(
    messages[2].flags.has('\\Answered'),
    'Msg 3 (seq 3) should NOT have \\Answered flag'
  );
});

test('imap_flag_consistency_large_mailbox_test', async (t) => {
  const { imapFlow, alias, domain } = t.context;
  const mailboxPath = 'INBOX'; // Or a dedicated test mailbox
  const numberOfMessages = 150; // Using 150 messages for a large mailbox test
  const targetMessageSequence = Math.floor(numberOfMessages / 2) + 1; // e.g., message 76 for 150 messages

  // 1. Append many messages
  t.log(`Appending ${numberOfMessages} messages...`);
  for (let i = 1; i <= numberOfMessages; i++) {
    const messageContent = `To: ${alias.name}@${domain.name}\nFrom: testuser${i}@example.com\nSubject: Large Mailbox Test Message ${i}\n\nThis is body of message ${i}.`;

    await imapFlow.append(
      mailboxPath,
      Buffer.from(messageContent),
      [],
      new Date()
    );
  }

  t.log(`${numberOfMessages} messages appended.`);

  // 2. Open Mailbox and verify count
  await imapFlow.mailboxOpen(mailboxPath);
  t.is(
    imapFlow.mailbox.exists,
    numberOfMessages,
    `Should have ${numberOfMessages} messages initially after append`
  );

  // 3. Initial Flag Verification (Optional but good for sanity)
  t.log('Verifying initial flags...');
  const initialMessages = [];
  for await (const msg of imapFlow.fetch(`1:${numberOfMessages}`, {
    flags: true
  })) {
    initialMessages.push(msg);
  }

  t.is(
    initialMessages.length,
    numberOfMessages,
    'Fetched all messages for initial flag check'
  );
  for (const initialMessage of initialMessages) {
    t.false(
      initialMessage.flags.has('\\Answered'),
      `Msg ${initialMessage.seq} should not have Answered flag initially`
    );
  }

  t.log('Initial flags verified.');

  // 4. Mark One Message as Answered
  t.log(
    `Marking message with sequence number ${targetMessageSequence} as \\Answered...`
  );
  await imapFlow.messageFlagsAdd(targetMessageSequence.toString(), [
    '\\Answered'
  ]);
  t.log(`Message ${targetMessageSequence} marked.`);

  // 5. Verify Flags on All Messages Post-Update
  t.log('Verifying flags on all messages post-update...');
  const updatedMessages = [];
  for await (const msg of imapFlow.fetch(`1:${numberOfMessages}`, {
    flags: true
  })) {
    updatedMessages.push(msg);
  }

  t.is(
    updatedMessages.length,
    numberOfMessages,
    'Fetched all messages for final flag check'
  );

  let unexpectedAnsweredFlags = 0;
  for (const updatedMessage of updatedMessages) {
    const currentMessageSeq = updatedMessage.seq;
    if (currentMessageSeq === targetMessageSequence) {
      t.true(
        updatedMessage.flags.has('\\Answered'),
        `Target Msg ${currentMessageSeq} SHOULD have \\Answered flag`
      );
    } else {
      if (updatedMessage.flags.has('\\Answered')) {
        unexpectedAnsweredFlags++;
        t.log(
          `ERROR: Msg ${currentMessageSeq} UNEXPECTEDLY has \\Answered flag`
        );
      }

      t.false(
        updatedMessage.flags.has('\\Answered'),
        `Msg ${currentMessageSeq} should NOT have \\Answered flag`
      );
    }
  }

  t.is(
    unexpectedAnsweredFlags,
    0,
    'No other messages should have the \\Answered flag'
  );
  t.log('All flags verified post-update.');
});

test('imap_thunderbird_simulation_answered_flag_large_mailbox', async (t) => {
  t.log(
    'Starting imap_thunderbird_simulation_answered_flag_large_mailbox test'
  );
  // eslint-disable-next-line unicorn/prefer-add-event-listener
  t.context.imapFlow.onerror = (err) => {
    console.error(
      'IMAPFlow client error during test imap_thunderbird_simulation_answered_flag_large_mailbox:',
      err
    );
    t.log('IMAPFlow client error occurred');
  };

  const { imapFlow, alias, domain } = t.context;
  const mailboxName = `INBOX`;
  const client = imapFlow;
  t.log('IMAP client initialized.');

  if (client.mailbox?.path === mailboxName) {
    t.log(`${mailboxName} is already open.`);
  } else {
    t.log(
      `Mailbox path is ${client.mailbox?.path}, attempting to open ${mailboxName}`
    );
    await client.mailboxOpen(mailboxName);
    t.log(`${mailboxName} opened.`);
  }

  t.log(`Attempting to get lock for ${mailboxName}`);
  const lock = await client.getMailboxLock(mailboxName);
  t.log(`Lock for ${mailboxName} acquired.`);

  try {
    const numMessages = 50;
    const targetMessageSequence = 26;

    t.log(`Populating ${mailboxName} with ${numMessages} messages...`);
    for (let i = 1; i <= numMessages; i++) {
      const subject = `Test Email Large Sim ${i}`;
      const body = `This is test email number ${i} for the large mailbox simulation.`;
      const message = `Subject: ${subject}\r\nTo: ${alias.name}@${domain.name}\r\nFrom: testuser${i}@example.com\r\n\r\n${body}`;

      await client.append(mailboxName, Buffer.from(message), []);
      if (i % 10 === 0 || i === numMessages) {
        t.log(`Appended ${i} of ${numMessages} messages to ${mailboxName}.`);
      }
    }

    t.log(`${numMessages} messages appended to ${mailboxName}.`);

    t.log(`Fetching status for ${mailboxName} to verify message count.`);
    await client.mailboxOpen(mailboxName);
    t.log(
      `Mailbox ${mailboxName} re-opened/selected. Current message count: ${client.mailbox.exists}`
    );
    t.is(
      client.mailbox.exists,
      numMessages,
      `Should have ${numMessages} messages after append in ${mailboxName}. Actual: ${client.mailbox.exists}`
    );

    t.log(`Determining UID for target sequence ${targetMessageSequence}...`);
    let targetUid = null;
    const fetchedMessagesForUidScan = [];
    for await (const msg of client.fetch(`1:${numMessages}`, {
      uid: true,
      seq: true
    })) {
      fetchedMessagesForUidScan.push(msg);
      if (msg.seq === targetMessageSequence) {
        targetUid = msg.uid;
      }
    }

    t.log(
      `Scanned ${fetchedMessagesForUidScan.length} messages to find UID for sequence ${targetMessageSequence}.`
    );
    t.truthy(
      targetUid,
      `Target UID for message sequence ${targetMessageSequence} should be found. Messages scanned: ${fetchedMessagesForUidScan
        .map((m) => `seq ${m.seq} uid ${m.uid}`)
        .join(', ')}`
    );
    if (!targetUid) {
      t.fail(
        `Could not determine UID for target sequence ${targetMessageSequence}. Aborting test.`
      );
      return;
    }

    t.log(
      `Target message sequence ${targetMessageSequence} has UID ${targetUid}.`
    );

    t.log(`Fetching initial flags for UID ${targetUid}.`);
    const initialTargetFlagsMsg = await client.fetchOne(targetUid.toString(), {
      flags: true,
      uid: true
    });

    t.truthy(
      initialTargetFlagsMsg,
      `Should fetch message with UID ${targetUid} to check initial flags.`
    );
    if (initialTargetFlagsMsg) {
      t.false(
        initialTargetFlagsMsg.flags.has('\\Answered'),
        `Msg UID ${targetUid} (seq ${targetMessageSequence}) should NOT initially have \\Answered flag. Current flags: ${[
          ...initialTargetFlagsMsg.flags
        ].join(', ')}`
      );
    }

    t.log(`Initial flags for UID ${targetUid} verified (not \\Answered).`);

    t.log(`Adding \\Answered flag to UID ${targetUid}.`);
    await client.messageFlagsAdd(targetUid.toString(), ['\\Answered'], {
      uid: true
    });
    t.log(`\\Answered flag added to UID ${targetUid}.`);

    t.log('Verifying flags on all messages post-update...');
    const allMessagesPostUpdate = [];
    for await (const msg of client.fetch(`1:${numMessages}`, {
      flags: true,
      uid: true,
      seq: true
    })) {
      allMessagesPostUpdate.push(msg);
    }

    t.is(
      allMessagesPostUpdate.length,
      numMessages,
      'Fetched all messages for final flag check'
    );
    t.log(
      `Fetched ${allMessagesPostUpdate.length} messages for final verification.`
    );

    let unexpectedAnsweredFlags = 0;
    let foundTargetFlagged = false;
    for (const msg of allMessagesPostUpdate) {
      if (msg.uid === targetUid) {
        foundTargetFlagged = true;
        t.true(
          msg.flags.has('\\Answered'),
          `Target Msg UID ${msg.uid} (seq ${
            msg.seq
          }) SHOULD have \\Answered flag. Flags: ${[...msg.flags].join(', ')}`
        );
      } else if (msg.flags.has('\\Answered')) {
        t.log(
          `ERROR: Msg UID ${msg.uid} (seq ${
            msg.seq
          }) UNEXPECTEDLY has \\Answered flag. Flags: ${[...msg.flags].join(
            ', '
          )}`
        );
        unexpectedAnsweredFlags++;
      }
    }

    t.true(
      foundTargetFlagged,
      `The target message (UID ${targetUid}) must be found in the final verification set.`
    );

    if (unexpectedAnsweredFlags > 0) {
      t.fail(
        `Found ${unexpectedAnsweredFlags} messages unexpectedly flagged as \\Answered. This indicates the bug is reproduced.`
      );
    } else {
      t.pass(
        `No other messages were unexpectedly flagged. Target message UID ${targetUid} correctly flagged.`
      );
    }

    t.log('Flag verification complete.');
  } catch (err) {
    t.log(
      `Test execution failed with error: ${err.message}. Stack: ${err.stack}`
    );
    t.fail(`Test failed with error: ${err.message}\nStack: ${err.stack}`);
  } finally {
    if (lock) {
      t.log(`Releasing lock for ${mailboxName}.`);
      await lock.release();
      t.log(`Lock for ${mailboxName} released.`);
    }

    t.log(
      'Exiting imap_thunderbird_simulation_answered_flag_large_mailbox test.'
    );
  }
});

test('imap_sequence_store_single_message_flag_consistency', async (t) => {
  const { imapFlow, alias, domain } = t.context;
  const mailboxPath = 'INBOX';

  // 1. Setup: Append 5 messages
  const numMessages = 5;
  const appendedMessages = [];
  for (let i = 0; i < numMessages; i++) {
    const raw = `To: ${alias.name}@${
      domain.name
    }\nFrom: test@example.com\nSubject: Test Message ${
      i + 1
    }\n\nThis is test message ${i + 1}.`;

    const appendResult = await imapFlow.append(
      mailboxPath,
      Buffer.from(raw),
      [],
      new Date()
    );
    appendedMessages.push(appendResult);
    t.log(`Appended message ${i + 1}, UID: ${appendResult.uid}`);
  }

  // 2. Client Connect & Initial State Fetch
  // Connection is already established in beforeEach
  // Select INBOX (usually default, but good to be explicit if needed, though append implies selection)
  const lock = await imapFlow.getMailboxLock(mailboxPath);
  try {
    t.log('Fetching initial state of all messages...');
    const initialMessagesState = [];
    for await (const msg of imapFlow.fetch('1:*', {
      uid: true,
      flags: true,
      envelope: true
    })) {
      initialMessagesState.push({
        uid: msg.uid,
        flags: new Set(msg.flags),
        seq: msg.seq,
        subject: msg.envelope.subject
      });
    }

    t.is(
      initialMessagesState.length,
      numMessages,
      'Should have fetched initial state for all messages'
    );
    t.log(
      'Initial messages state:',
      initialMessagesState.map((m) => ({
        seq: m.seq,
        uid: m.uid,
        flags: [...m.flags]
      }))
    );

    // 3. Target Selection
    const targetSeq = 3; // Target the 3rd message by sequence number
    const targetMessageInitial = initialMessagesState.find(
      (m) => m.seq === targetSeq
    );
    if (!targetMessageInitial) {
      t.fail(
        `Could not find message with sequence number ${targetSeq} in initial fetch.`
      );
      return;
    }

    const targetUid = targetMessageInitial.uid;
    t.log(`Targeting message with Seq: ${targetSeq}, UID: ${targetUid}`);

    // 4. Client Action (STORE by Sequence Number)
    const flagToAdd = '\\Flagged';
    t.log(`Adding flag '${flagToAdd}' to message with Seq: ${targetSeq}`);
    // Using 'STORE <sequence> +FLAGS (<flag>)' equivalent
    // imapflow's store command takes a sequence set string
    const storeResult = await imapFlow.messageFlagsAdd(String(targetSeq), [
      flagToAdd
    ]);
    t.log('Store command result:', storeResult);
    // storeResult for imapflow is an array of objects like [{seq, flags, uid (if fetched)}]
    // We should verify the command was successful, though imapflow throws on error.

    // 5. Verification
    t.log('Fetching final state of all messages...');
    const finalMessagesState = [];
    for await (const msg of imapFlow.fetch('1:*', {
      uid: true,
      flags: true,
      envelope: true
    })) {
      finalMessagesState.push({
        uid: msg.uid,
        flags: new Set(msg.flags),
        seq: msg.seq,
        subject: msg.envelope.subject
      });
    }

    t.is(
      finalMessagesState.length,
      numMessages,
      'Should have fetched final state for all messages'
    );
    t.log(
      'Final messages state:',
      finalMessagesState.map((m) => ({
        seq: m.seq,
        uid: m.uid,
        flags: [...m.flags]
      }))
    );

    // Assertion 1 (Target Message)
    const targetMessageFinal = finalMessagesState.find(
      (m) => m.uid === targetUid
    );
    if (!targetMessageFinal) {
      t.fail(`Could not find target message UID ${targetUid} in final fetch.`);
      return;
    }

    t.true(
      targetMessageFinal.flags.has(flagToAdd),
      `Target message (UID: ${targetUid}, Seq: ${targetMessageFinal.seq}) should have the '${flagToAdd}' flag.`
    );
    // Check that other original flags are preserved
    for (const initialFlag of targetMessageInitial.flags) {
      if (initialFlag !== flagToAdd) {
        // if it was already flagged, it's fine
        t.true(
          targetMessageFinal.flags.has(initialFlag),
          `Target message (UID: ${targetUid}) should still have original flag '${initialFlag}'.`
        );
      }
    }

    // Assertion 2 (Other Messages)
    for (const finalMsg of finalMessagesState) {
      if (finalMsg.uid === targetUid) continue; // Skip the target message

      const initialMsg = initialMessagesState.find(
        (m) => m.uid === finalMsg.uid
      );
      if (!initialMsg) {
        t.fail(
          `Found a message in final state (UID: ${finalMsg.uid}) that was not in initial state.`
        );
        continue;
      }

      t.deepEqual(
        [...finalMsg.flags].sort(),
        [...initialMsg.flags].sort(),
        `Flags for non-target message (UID: ${finalMsg.uid}, Seq: ${finalMsg.seq}) should be unchanged.`
      );
    }

    // Assertion 3 (Connection Stability) - Implicitly tested by commands not throwing connection errors.
    t.pass('Test completed, connection remained stable.');
  } finally {
    if (lock) await lock.release();
  }
});

// Bug fix tests for message deletion and folder rename issues

// RFC 6154 COMPLIANT IMAP BEHAVIOR TESTS
// These tests verify that:
// 1. INBOX cannot be renamed (RFC 3501 / wildduck implementation restriction)
// 2. Essential folders (Trash/Drafts/Sent Mail) are auto-recreated after rename
// 3. Essential folders are auto-recreated after deletion
// 4. Optional folders (Junk/Spam/Archive) are NOT auto-recreated after deletion
// 5. Message flags are synchronized properly during MOVE operations

// Test 1: INBOX cannot be renamed but essential folders can be renamed and are auto-recreated
test('INBOX cannot be renamed but essential folders can be renamed and are auto-recreated (RFC 6154 compliant)', async (t) => {
  // Create Trash and Drafts folders (INBOX already exists)
  await t.context.imapFlow.mailboxCreate('Trash');
  await t.context.imapFlow.mailboxCreate('Drafts');

  // Test INBOX - should still fail (wildduck implementation restriction)
  const inboxErr = await t.throwsAsync(
    t.context.imapFlow.mailboxRename('INBOX', 'Inbox2')
  );
  t.is(
    inboxErr.serverResponseCode,
    'CANNOT',
    'INBOX rename should return CANNOT (wildduck implementation restriction)'
  );

  // Rename Trash - should succeed and be recreated
  await t.notThrowsAsync(
    t.context.imapFlow.mailboxRename('Trash', 'Trash2'),
    'Trash rename should succeed (RFC 6154 compliant)'
  );

  // Verify Trash was recreated
  const mailboxes1 = await t.context.imapFlow.list();
  const trashExists = mailboxes1.some((box) => box.path === 'Trash');
  t.true(trashExists, 'Trash should be auto-recreated after rename');

  // Rename Drafts - should succeed and be recreated
  await t.notThrowsAsync(
    t.context.imapFlow.mailboxRename('Drafts', 'Drafts2'),
    'Drafts rename should succeed (RFC 6154 compliant)'
  );

  // Verify Drafts was recreated
  const mailboxes2 = await t.context.imapFlow.list();
  const draftsExists = mailboxes2.some((box) => box.path === 'Drafts');
  t.true(draftsExists, 'Drafts should be auto-recreated after rename');
});

// Test 2: Essential folders are auto-recreated after deletion (RFC 6154 compliant)
test('essential folders are auto-recreated after deletion (RFC 6154 compliant)', async (t) => {
  // Create Trash and Drafts folders (INBOX already exists)
  await t.context.imapFlow.mailboxCreate('Trash');
  await t.context.imapFlow.mailboxCreate('Drafts');

  // Delete Trash - should succeed and be recreated
  await t.notThrowsAsync(
    t.context.imapFlow.mailboxDelete('Trash'),
    'Trash deletion should succeed (RFC 6154 compliant)'
  );

  // Verify Trash was recreated
  const mailboxes1 = await t.context.imapFlow.list();
  const trashExists = mailboxes1.some((box) => box.path === 'Trash');
  t.true(trashExists, 'Trash should be auto-recreated after deletion');

  // Delete Drafts - should succeed and be recreated
  await t.notThrowsAsync(
    t.context.imapFlow.mailboxDelete('Drafts'),
    'Drafts deletion should succeed (RFC 6154 compliant)'
  );

  // Verify Drafts was recreated
  const mailboxes2 = await t.context.imapFlow.list();
  const draftsExists = mailboxes2.some((box) => box.path === 'Drafts');
  t.true(draftsExists, 'Drafts should be auto-recreated after deletion');
});

// Test 3: Optional folders are NOT auto-recreated after deletion (RFC 6154 compliant)
test('optional folders are NOT auto-recreated after deletion (RFC 6154 compliant)', async (t) => {
  // Create optional folders (Junk, Spam, Archive)
  await t.context.imapFlow.mailboxCreate('Junk');
  await t.context.imapFlow.mailboxCreate('Spam');
  await t.context.imapFlow.mailboxCreate('Archive');

  // Delete Junk - should succeed and NOT be recreated
  await t.notThrowsAsync(
    t.context.imapFlow.mailboxDelete('Junk'),
    'Junk deletion should succeed'
  );

  // Verify Junk was NOT recreated
  const mailboxes1 = await t.context.imapFlow.list();
  const junkExists = mailboxes1.some((box) => box.path === 'Junk');
  t.false(junkExists, 'Junk should NOT be auto-recreated (optional folder)');

  // Delete Spam - should succeed and NOT be recreated
  await t.notThrowsAsync(
    t.context.imapFlow.mailboxDelete('Spam'),
    'Spam deletion should succeed'
  );

  // Verify Spam was NOT recreated
  const mailboxes2 = await t.context.imapFlow.list();
  const spamExists = mailboxes2.some((box) => box.path === 'Spam');
  t.false(spamExists, 'Spam should NOT be auto-recreated (optional folder)');

  // Delete Archive - should succeed and NOT be recreated
  await t.notThrowsAsync(
    t.context.imapFlow.mailboxDelete('Archive'),
    'Archive deletion should succeed'
  );

  // Verify Archive was NOT recreated
  const mailboxes3 = await t.context.imapFlow.list();
  const archiveExists = mailboxes3.some((box) => box.path === 'Archive');
  t.false(
    archiveExists,
    'Archive should NOT be auto-recreated (optional folder)'
  );
});

// Test 4: Message flags synchronized when moving to Trash (Bug #1 fix)
test('message flags are synchronized when moving to Trash', async (t) => {
  // Create a test folder
  await t.context.imapFlow.mailboxCreate('TestFolder');

  // Append a message to TestFolder with flags
  const appendResult = await t.context.imapFlow.append(
    'TestFolder',
    Buffer.from('Subject: Test\r\n\r\nTest body'),
    ['\\Seen', '\\Flagged']
  );

  t.truthy(appendResult.uid, 'Message should be appended successfully');

  // Open TestFolder mailbox before moving
  await t.context.imapFlow.mailboxOpen('TestFolder');

  // Verify message has correct flags in TestFolder
  const testFolderStatus = await t.context.imapFlow.status('TestFolder', {
    messages: true
  });
  t.is(testFolderStatus.messages, 1, 'TestFolder should have 1 message');

  // Verify flags are set correctly before moving
  const messagesBeforeMove = [];
  for await (const msg of t.context.imapFlow.fetch('1:*', { flags: true })) {
    messagesBeforeMove.push(msg);
  }

  t.is(messagesBeforeMove.length, 1, 'Should have 1 message in TestFolder');
  t.true(
    messagesBeforeMove[0].flags.has('\\Seen'),
    'Message should have Seen flag before move'
  );
  t.true(
    messagesBeforeMove[0].flags.has('\\Flagged'),
    'Message should have Flagged flag before move'
  );

  // Move message to Trash (mailbox must be open)
  await t.context.imapFlow.messageMove(`${appendResult.uid}`, 'Trash', {
    uid: true
  });

  // Verify message exists in Trash
  const trashStatus = await t.context.imapFlow.status('Trash', {
    messages: true
  });
  t.is(trashStatus.messages, 1, 'Trash should have 1 message');

  // Select Trash and fetch the message
  await t.context.imapFlow.mailboxOpen('Trash');
  const messages = [];
  for await (const msg of t.context.imapFlow.fetch('1:*', { flags: true })) {
    messages.push(msg);
  }

  t.is(messages.length, 1, 'Should fetch 1 message from Trash');
  t.true(
    messages[0].flags.has('\\Seen'),
    'Message should still be marked as Seen'
  );
  t.true(
    messages[0].flags.has('\\Flagged'),
    'Message should still be marked as Flagged'
  );
});

// Test 5: Cannot rename folder to itself (path validation)
test('cannot rename folder to itself (path validation)', async (t) => {
  // Create a test folder
  await t.context.imapFlow.mailboxCreate('TestFolder2');

  // Try to rename to itself
  const err = await t.throwsAsync(
    t.context.imapFlow.mailboxRename('TestFolder2', 'TestFolder2')
  );

  t.is(
    err.serverResponseCode,
    'ALREADYEXISTS',
    'Renaming to same path should return ALREADYEXISTS'
  );
});

// ===== MOVE Flag Preservation Tests =====
// These tests verify that the IMAP MOVE command correctly preserves message flags
// This addresses the bug where moved messages lose their flags and reappear as unread

test('MOVE preserves unseen flag - unseen message stays unseen', async (t) => {
  // Create source and destination mailboxes
  await t.context.imapFlow.mailboxCreate('source-unseen');
  await t.context.imapFlow.mailboxCreate('dest-unseen');

  const raw = `
Date: ${new Date().toISOString()}
MIME-Version: 1.0
To: ${t.context.alias.name}@${t.context.domain.name}
From: ${t.context.alias.name}@${t.context.domain.name}
Subject: test-unseen-move
Content-Type: text/plain; charset=UTF-8

test message
`.trim();

  // Append message WITHOUT \\Seen flag (message is unseen)
  await t.context.imapFlow.append(
    'source-unseen',
    Buffer.from(raw),
    [], // No flags - message is unseen
    new Date()
  );

  // Verify message is unseen in source
  await t.context.imapFlow.mailboxOpen('source-unseen');
  let status = await t.context.imapFlow.status('source-unseen', {
    unseen: true
  });
  t.is(status.unseen, 1, 'Source mailbox should have 1 unseen message');

  // MOVE message to destination using IMAP protocol
  await t.context.imapFlow.messageMove('1', 'dest-unseen');

  // Verify message is STILL unseen in destination
  await t.context.imapFlow.mailboxOpen('dest-unseen');
  status = await t.context.imapFlow.status('dest-unseen', {
    unseen: true
  });
  t.is(
    status.unseen,
    1,
    'Destination mailbox should have 1 unseen message - flag should be preserved'
  );

  // Verify source is empty
  status = await t.context.imapFlow.status('source-unseen', {
    messages: true
  });
  t.is(status.messages, 0, 'Source mailbox should be empty after MOVE');
});

test('MOVE preserves seen flag - seen message stays seen', async (t) => {
  // Create source and destination mailboxes
  await t.context.imapFlow.mailboxCreate('source-seen');
  await t.context.imapFlow.mailboxCreate('dest-seen');

  const raw = `
Date: ${new Date().toISOString()}
MIME-Version: 1.0
To: ${t.context.alias.name}@${t.context.domain.name}
From: ${t.context.alias.name}@${t.context.domain.name}
Subject: test-seen-move
Content-Type: text/plain; charset=UTF-8

test message
`.trim();

  // Append message WITH \\Seen flag (message is seen)
  await t.context.imapFlow.append(
    'source-seen',
    Buffer.from(raw),
    ['\\Seen'], // Message is seen
    new Date()
  );

  // Verify message is seen in source (unseen count = 0)
  await t.context.imapFlow.mailboxOpen('source-seen');
  let status = await t.context.imapFlow.status('source-seen', {
    unseen: true
  });
  t.is(status.unseen, 0, 'Source mailbox should have 0 unseen messages');

  // MOVE message to destination using IMAP protocol
  await t.context.imapFlow.messageMove('1', 'dest-seen');

  // Verify message is STILL seen in destination (unseen count = 0)
  await t.context.imapFlow.mailboxOpen('dest-seen');
  status = await t.context.imapFlow.status('dest-seen', {
    unseen: true
  });
  t.is(
    status.unseen,
    0,
    'Destination mailbox should have 0 unseen messages - flag should be preserved'
  );
});

test('MOVE preserves flagged flag - flagged message stays flagged', async (t) => {
  // Create source and destination mailboxes
  await t.context.imapFlow.mailboxCreate('source-flagged');
  await t.context.imapFlow.mailboxCreate('dest-flagged');

  const raw = `
Date: ${new Date().toISOString()}
MIME-Version: 1.0
To: ${t.context.alias.name}@${t.context.domain.name}
From: ${t.context.alias.name}@${t.context.domain.name}
Subject: test-flagged-move
Content-Type: text/plain; charset=UTF-8

test message
`.trim();

  // Append message WITH \\Flagged flag
  await t.context.imapFlow.append(
    'source-flagged',
    Buffer.from(raw),
    ['\\Flagged', '\\Seen'], // Flagged and seen
    new Date()
  );

  // Verify message has flagged flag in source
  await t.context.imapFlow.mailboxOpen('source-flagged');
  let messages = await t.context.imapFlow.fetchAll('1:*', { flags: true });
  t.true(
    messages[0].flags.has('\\Flagged'),
    'Source message should be flagged'
  );

  // MOVE message to destination using IMAP protocol
  await t.context.imapFlow.messageMove('1', 'dest-flagged');

  // Verify message STILL has flagged flag in destination
  await t.context.imapFlow.mailboxOpen('dest-flagged');
  messages = await t.context.imapFlow.fetchAll('1:*', { flags: true });
  t.true(
    messages[0].flags.has('\\Flagged'),
    'Destination message should still be flagged'
  );
  t.true(
    messages[0].flags.has('\\Seen'),
    'Destination message should still be seen'
  );
});

test('MOVE preserves draft flag - draft message stays draft', async (t) => {
  // Create source and destination mailboxes
  await t.context.imapFlow.mailboxCreate('source-draft');
  await t.context.imapFlow.mailboxCreate('dest-draft');

  const raw = `
Date: ${new Date().toISOString()}
MIME-Version: 1.0
To: ${t.context.alias.name}@${t.context.domain.name}
From: ${t.context.alias.name}@${t.context.domain.name}
Subject: test-draft-move
Content-Type: text/plain; charset=UTF-8

test message
`.trim();

  // Append message WITH \\Draft flag
  await t.context.imapFlow.append(
    'source-draft',
    Buffer.from(raw),
    ['\\Draft'], // Draft message
    new Date()
  );

  // Verify message has draft flag in source
  await t.context.imapFlow.mailboxOpen('source-draft');
  let messages = await t.context.imapFlow.fetchAll('1:*', { flags: true });
  t.true(messages[0].flags.has('\\Draft'), 'Source message should be draft');

  // MOVE message to destination using IMAP protocol
  await t.context.imapFlow.messageMove('1', 'dest-draft');

  // Verify message STILL has draft flag in destination
  await t.context.imapFlow.mailboxOpen('dest-draft');
  messages = await t.context.imapFlow.fetchAll('1:*', { flags: true });
  t.true(
    messages[0].flags.has('\\Draft'),
    'Destination message should still be draft'
  );
});

// ===== APPEND and STORE Handler Comprehensive Tests =====

test('APPEND creates message with correct flags', async (t) => {
  const { imapFlow } = t.context;

  // Append a message with multiple flags
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Test\r\n\r\nTest body'),
    ['\\Seen', '\\Flagged']
  );

  t.true(result.uid > 0, 'Message should have UID');

  // Fetch the message to verify flags
  await imapFlow.mailboxOpen('INBOX');
  const message = await imapFlow.fetchOne(String(result.uid), { flags: true });
  t.true(message.flags.has('\\Seen'), 'Should have \\Seen flag');
  t.true(message.flags.has('\\Flagged'), 'Should have \\Flagged flag');
  t.false(message.flags.has('\\Deleted'), 'Should not have \\Deleted flag');
});

test('APPEND to Drafts folder automatically adds Draft flag', async (t) => {
  const { imapFlow } = t.context;

  // Append a message to Drafts without Draft flag
  const result = await imapFlow.append(
    'Drafts',
    Buffer.from('Subject: Draft Test\r\n\r\nDraft body'),
    []
  );

  t.true(result.uid > 0, 'Message should have UID');

  // Select Drafts mailbox first
  await imapFlow.mailboxOpen('Drafts');

  // Fetch the message to verify Draft flag was added
  const message = await imapFlow.fetchOne(String(result.uid), { flags: true });

  t.true(
    message.flags.has('\\Draft'),
    'Should automatically have \\Draft flag'
  );
});

test('APPEND with no flags creates unseen message', async (t) => {
  const { imapFlow } = t.context;

  // Append a message with no flags
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Unseen Test\r\n\r\nUnseen body'),
    []
  );

  t.true(result.uid > 0, 'Message should have UID');

  // Fetch the message to verify it's unseen
  await imapFlow.mailboxOpen('INBOX');
  const message = await imapFlow.fetchOne(String(result.uid), { flags: true });

  t.false(message.flags.has('\\Seen'), 'Should not have \\Seen flag (unseen)');
});

test('STORE replaces flags correctly', async (t) => {
  const { imapFlow } = t.context;

  // Append a message with initial flags
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Store Test\r\n\r\nStore body'),
    ['\\Seen']
  );

  const uid = String(result.uid);

  // Replace flags with new set
  await imapFlow.mailboxOpen('INBOX');
  await imapFlow.messageFlagsSet(uid, ['\\Flagged', '\\Deleted']);

  // Fetch the message to verify flags were replaced
  const message = await imapFlow.fetchOne(uid, { flags: true });
  t.false(
    message.flags.has('\\Seen'),
    'Should not have \\Seen flag (replaced)'
  );
  t.true(message.flags.has('\\Flagged'), 'Should have \\Flagged flag');
  t.true(message.flags.has('\\Deleted'), 'Should have \\Deleted flag');
});

test('STORE adds flags correctly', async (t) => {
  const { imapFlow } = t.context;

  // Append a message without flags
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Add Flags Test\r\n\r\nAdd flags body'),
    []
  );

  const uid = String(result.uid);

  // Open INBOX to operate on the message
  await imapFlow.mailboxOpen('INBOX');

  // Add flags
  await imapFlow.messageFlagsAdd(uid, ['\\Seen', '\\Flagged']);

  // Fetch the message to verify flags were added
  const message = await imapFlow.fetchOne(uid, { flags: true });

  t.true(message.flags.has('\\Seen'), 'Should have \\Seen flag (added)');
  t.true(message.flags.has('\\Flagged'), 'Should have \\Flagged flag (added)');
});

test('STORE removes flags correctly', async (t) => {
  const { imapFlow } = t.context;

  // Append a message with multiple flags
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Remove Flags Test\r\n\r\nRemove flags body'),
    ['\\Seen', '\\Flagged']
  );

  const uid = String(result.uid);

  // Open INBOX to operate on the message
  await imapFlow.mailboxOpen('INBOX');

  // Remove one flag
  await imapFlow.messageFlagsRemove(uid, ['\\Flagged']);

  // Fetch the message to verify flag was removed
  const message = await imapFlow.fetchOne(uid, { flags: true });

  t.true(message.flags.has('\\Seen'), 'Should still have \\Seen flag');
  t.false(
    message.flags.has('\\Flagged'),
    'Should not have \\Flagged flag (removed)'
  );
});

test('STORE marks message as deleted', async (t) => {
  const { imapFlow } = t.context;

  // Append a message
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Delete Test\r\n\r\nDelete body'),
    []
  );

  const uid = String(result.uid);

  // Open INBOX to operate on the message
  await imapFlow.mailboxOpen('INBOX');

  // Mark as deleted
  await imapFlow.messageFlagsAdd(uid, ['\\Deleted']);

  // Fetch the message to verify deleted flag
  const message = await imapFlow.fetchOne(uid, { flags: true });

  t.true(message.flags.has('\\Deleted'), 'Should have \\Deleted flag');
});

test('STORE marks message as seen', async (t) => {
  const { imapFlow } = t.context;

  // Append an unseen message
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Mark Seen Test\r\n\r\nMark seen body'),
    []
  );

  const uid = String(result.uid);

  // Open INBOX to operate on the message
  await imapFlow.mailboxOpen('INBOX');

  // Mark as seen
  await imapFlow.messageFlagsAdd(uid, ['\\Seen']);

  // Fetch the message to verify seen flag
  const message = await imapFlow.fetchOne(uid, { flags: true });

  t.true(message.flags.has('\\Seen'), 'Should have \\Seen flag');
});

test('STORE multiple flag operations', async (t) => {
  const { imapFlow } = t.context;

  // Append a message
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Multiple Ops Test\r\n\r\nMultiple ops body'),
    []
  );

  const uid = String(result.uid);

  // Open INBOX to operate on the message
  await imapFlow.mailboxOpen('INBOX');

  // Add multiple flags
  await imapFlow.messageFlagsAdd(uid, ['\\Seen', '\\Flagged']);

  // Verify flags were added
  let message = await imapFlow.fetchOne(uid, { flags: true });
  t.true(message.flags.has('\\Seen'), 'Should have \\Seen flag');
  t.true(message.flags.has('\\Flagged'), 'Should have \\Flagged flag');

  // Remove one flag
  await imapFlow.messageFlagsRemove(uid, ['\\Seen']);

  // Verify flag was removed
  message = await imapFlow.fetchOne(uid, { flags: true });
  t.false(message.flags.has('\\Seen'), 'Should not have \\Seen flag (removed)');
  t.true(message.flags.has('\\Flagged'), 'Should still have \\Flagged flag');

  // Replace all flags
  await imapFlow.messageFlagsSet(uid, ['\\Draft']);

  // Verify flags were replaced
  message = await imapFlow.fetchOne(uid, { flags: true });
  t.false(
    message.flags.has('\\Flagged'),
    'Should not have \\Flagged flag (replaced)'
  );
  t.true(message.flags.has('\\Draft'), 'Should have \\Draft flag');
});

test('COPY preserves flags correctly', async (t) => {
  const { imapFlow } = t.context;

  // Append a message with flags
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Copy Test\r\n\r\nCopy body'),
    ['\\Seen', '\\Flagged']
  );

  const uid = String(result.uid);

  // Open INBOX to operate on the message
  await imapFlow.mailboxOpen('INBOX');

  // Copy to Archive (not Drafts to avoid auto-Draft flag)
  const copyResult = await imapFlow.messageCopy(uid, 'Archive', { uid: true });

  t.true(copyResult.uidMap.size > 0, 'Should have UID mapping');

  // Get the new UID
  const newUid = String(copyResult.uidMap.get(Number(uid)));

  // Select Archive mailbox
  await imapFlow.mailboxOpen('Archive');

  // Fetch the copied message to verify flags were preserved
  const message = await imapFlow.fetchOne(newUid, { flags: true });

  t.true(message.flags.has('\\Seen'), 'Should preserve \\Seen flag');
  t.true(message.flags.has('\\Flagged'), 'Should preserve \\Flagged flag');
});

test('APPEND with Deleted flag makes message searchable=false', async (t) => {
  const { imapFlow } = t.context;

  // Append a message with Deleted flag
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Deleted Test\r\n\r\nDeleted body'),
    ['\\Deleted']
  );

  t.true(result.uid > 0, 'Message should have UID');

  // Open INBOX to fetch the message
  await imapFlow.mailboxOpen('INBOX');

  const mailbox = await Mailboxes.findOne(t.context.imap, t.context.session, {
    path: 'INBOX'
  });

  // Fetch the message from database to verify searchable field
  const message = await Messages.findOne(t.context.imap, t.context.session, {
    uid: result.uid,
    mailbox: mailbox._id
  });
  t.true(message.flags.includes('\\Deleted'), 'Should have \\Deleted flag');
  t.is(message.searchable, false, 'Should have searchable=false');
  t.is(message.undeleted, false, 'Should have undeleted=false');
});

// Add these tests to the end of test/imap/index.js

test('STORE +FLAGS (\\Deleted) and EXPUNGE deletes message', async (t) => {
  const { imapFlow } = t.context;

  // Append a test message
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Test Delete\r\n\r\nBody'),
    []
  );

  const uid = String(result.uid);

  // Mark as deleted
  await imapFlow.messageFlagsAdd(uid, ['\\Deleted'], { uid: true });

  // Get count before EXPUNGE
  let box = await imapFlow.mailboxOpen('INBOX');
  const countBefore = box.exists;

  // Set up expunge event listener
  const expungedMessages = [];
  const expungeHandler = (data) => {
    expungedMessages.push(data);
  };

  imapFlow.on('expunge', expungeHandler);

  try {
    // EXPUNGE the specific UID
    await imapFlow.messageDelete(uid, { uid: true });

    // Verify expunge event was fired
    t.is(expungedMessages.length, 1, 'Should have received 1 expunge event');
    t.is(expungedMessages[0].path, 'INBOX', 'Expunge should be from INBOX');

    // Verify message was deleted
    box = await imapFlow.mailboxOpen('INBOX');
    t.is(box.exists, countBefore - 1, 'Message should be deleted');

    // Verify UID no longer exists
    const remaining = await imapFlow.fetchAll('1:*', { uid: true });
    const remainingUids = new Set(remaining.map((m) => String(m.uid)));
    t.false(remainingUids.has(uid), 'Deleted UID should not exist');
  } finally {
    imapFlow.off('expunge', expungeHandler);
  }
});

test('STORE updates undeleted field in database', async (t) => {
  const { imapFlow, imap, session } = t.context;

  // Append a test message
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Undeleted Test\r\n\r\nBody'),
    []
  );

  const uid = String(result.uid);

  // Get mailbox
  const mailbox = await Mailboxes.findOne(imap, session, { path: 'INBOX' });

  // Check initial state
  let dbMessage = await Messages.findOne(imap, session, {
    uid: Number(uid),
    mailbox: mailbox._id
  });

  t.is(dbMessage.undeleted, true, 'Should start with undeleted=true');
  t.false(
    dbMessage.flags.includes('\\Deleted'),
    'Should not have \\Deleted flag'
  );

  // Add \Deleted flag
  await imapFlow.mailboxOpen('INBOX');
  await imapFlow.messageFlagsAdd(uid, ['\\Deleted'], { uid: true });

  // Check database was updated
  dbMessage = await Messages.findOne(imap, session, {
    uid: Number(uid),
    mailbox: mailbox._id
  });

  t.is(dbMessage.undeleted, false, 'Should have undeleted=false after STORE');
  t.true(dbMessage.flags.includes('\\Deleted'), 'Should have \\Deleted flag');

  // Remove \Deleted flag
  await imapFlow.messageFlagsRemove(uid, ['\\Deleted'], { uid: true });

  // Check database was updated again
  dbMessage = await Messages.findOne(imap, session, {
    uid: Number(uid),
    mailbox: mailbox._id
  });

  t.is(
    dbMessage.undeleted,
    true,
    'Should have undeleted=true after removing flag'
  );
  t.false(
    dbMessage.flags.includes('\\Deleted'),
    'Should not have \\Deleted flag'
  );
});

test('UID EXPUNGE only deletes specified message', async (t) => {
  const { imapFlow } = t.context;

  // Append 3 messages
  const r1 = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Test1\r\n\r\nBody1'),
    []
  );
  const r2 = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Test2\r\n\r\nBody2'),
    []
  );
  const r3 = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Test3\r\n\r\nBody3'),
    []
  );

  const uid1 = String(r1.uid);
  const uid2 = String(r2.uid);
  const uid3 = String(r3.uid);

  // Mark all as deleted
  await imapFlow.mailboxOpen('INBOX');
  await imapFlow.messageFlagsAdd(uid1, ['\\Deleted'], { uid: true });
  await imapFlow.messageFlagsAdd(uid2, ['\\Deleted'], { uid: true });
  await imapFlow.messageFlagsAdd(uid3, ['\\Deleted'], { uid: true });

  // Set up expunge event listener
  const expungedMessages = [];
  const expungeHandler = (data) => {
    expungedMessages.push(data);
  };

  imapFlow.on('expunge', expungeHandler);

  try {
    // UID EXPUNGE only message 2
    await imapFlow.messageDelete(uid2, { uid: true });

    // Verify only 1 expunge event was fired
    t.is(
      expungedMessages.length,
      1,
      'Should have received exactly 1 expunge event'
    );
    t.is(expungedMessages[0].path, 'INBOX', 'Expunge should be from INBOX');

    // Verify only UID 2 was deleted
    const remaining = await imapFlow.fetchAll('1:*', { uid: true });
    const remainingUids = new Set(remaining.map((m) => String(m.uid)));

    t.true(remainingUids.has(uid1), 'UID 1 should still exist');
    t.false(remainingUids.has(uid2), 'UID 2 should be deleted');
    t.true(remainingUids.has(uid3), 'UID 3 should still exist');
  } finally {
    imapFlow.off('expunge', expungeHandler);
  }
});

test('EXPUNGE only deletes messages with \\Deleted flag', async (t) => {
  const { imapFlow } = t.context;

  // Get initial count
  let box = await imapFlow.mailboxOpen('INBOX');
  const countBefore = box.exists;

  // Append 3 messages
  const r1 = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Keep1\r\n\r\nBody1'),
    []
  );
  const r2 = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Delete\r\n\r\nBody2'),
    ['\\Deleted'] // Only this one has \Deleted flag
  );
  const r3 = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Keep2\r\n\r\nBody3'),
    []
  );

  const uid1 = String(r1.uid);
  const uid2 = String(r2.uid);
  const uid3 = String(r3.uid);

  // Set up expunge event listener
  const expungedMessages = [];
  const expungeHandler = (data) => {
    expungedMessages.push(data);
  };

  imapFlow.on('expunge', expungeHandler);

  try {
    // EXPUNGE - should only delete message 2
    const expungeResult = await imapFlow.run('EXPUNGE', []);
    t.true(expungeResult);

    // Verify only 1 expunge event was fired
    t.is(
      expungedMessages.length,
      1,
      'Should have received exactly 1 expunge event'
    );
    t.is(expungedMessages[0].path, 'INBOX', 'Expunge should be from INBOX');

    // Verify only 1 message was deleted
    await imapFlow.mailboxClose();
    box = await imapFlow.mailboxOpen('INBOX');
    t.is(
      box.exists,
      countBefore + 2,
      'Should have 2 new messages (deleted 1 of 3 appended)'
    );

    // Verify remaining messages
    const remaining = await imapFlow.fetchAll('1:*', { uid: true });
    const remainingUids = new Set(remaining.map((m) => String(m.uid)));

    t.true(remainingUids.has(uid1), 'UID 1 (Keep1) should still exist');
    t.false(remainingUids.has(uid2), 'UID 2 (Delete) should be deleted');
    t.true(remainingUids.has(uid3), 'UID 3 (Keep2) should still exist');
  } finally {
    imapFlow.off('expunge', expungeHandler);
  }
});

test('Messages moved to Trash should be permanently deleted on EXPUNGE', async (t) => {
  const { imapFlow, imap, session } = t.context;

  // Ensure Trash mailbox exists
  await imapFlow.mailboxCreate('Trash');

  // Append a message to INBOX
  await imapFlow.mailboxOpen('INBOX');
  const appendResult = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Delete Me\r\n\r\nThis message should be deleted'),
    []
  );

  const originalUid = appendResult.uid;

  // Get INBOX mailbox
  const inboxMailbox = await Mailboxes.findOne(imap, session, {
    path: 'INBOX'
  });

  // Verify message exists in INBOX
  let inboxMessage = await Messages.findOne(imap, session, {
    uid: originalUid,
    mailbox: inboxMailbox._id
  });
  t.truthy(inboxMessage, 'Message should exist in INBOX');
  t.is(inboxMessage.undeleted, true, 'Message should have undeleted=true');

  // Move message to Trash using MOVE command (RFC 6851)
  await imapFlow.mailboxOpen('INBOX');
  const moveResult = await imapFlow.messageMove(originalUid, 'Trash', {
    uid: true
  });
  const trashUid = moveResult.uidMap.get(originalUid);

  // Verify message is gone from INBOX
  inboxMessage = await Messages.findOne(imap, session, {
    uid: originalUid,
    mailbox: inboxMailbox._id
  });
  t.is(inboxMessage, null, 'Message should be moved from INBOX');

  // Get Trash mailbox
  const trashMailbox = await Mailboxes.findOne(imap, session, {
    path: 'Trash'
  });

  // Verify message exists in Trash
  let trashMessage = await Messages.findOne(imap, session, {
    uid: trashUid,
    mailbox: trashMailbox._id
  });
  t.truthy(trashMessage, 'Message should exist in Trash');
  t.is(
    trashMessage.undeleted,
    true,
    'Trash message should have undeleted=true (no \\Deleted flag yet)'
  );
  t.false(
    trashMessage.flags.includes('\\Deleted'),
    'Trash message should not have \\Deleted flag after MOVE'
  );

  // Now delete from Trash: mark as deleted
  await imapFlow.mailboxOpen('Trash');
  await imapFlow.messageFlagsAdd(trashUid, ['\\Deleted'], { uid: true });

  // Verify undeleted field is updated
  trashMessage = await Messages.findOne(imap, session, {
    uid: trashUid,
    mailbox: trashMailbox._id
  });
  t.is(
    trashMessage.undeleted,
    false,
    'Trash message should have undeleted=false after adding \\Deleted flag'
  );
  t.true(
    trashMessage.flags.includes('\\Deleted'),
    'Trash message should have \\Deleted flag'
  );

  // Expunge Trash to permanently delete
  await imapFlow.mailboxOpen('Trash');
  const expungeResult = await imapFlow.run('EXPUNGE', []);
  t.true(expungeResult);

  // Verify message is permanently deleted from Trash
  trashMessage = await Messages.findOne(imap, session, {
    uid: trashUid,
    mailbox: trashMailbox._id
  });
  t.is(
    trashMessage,
    null,
    'Message should be permanently deleted from Trash after EXPUNGE'
  );

  // Verify Trash is empty
  const trashBox = await imapFlow.mailboxOpen('Trash');
  t.is(trashBox.exists, 0, 'Trash should be empty');
});

test('COPY sets modseq to target mailbox modifyIndex (not source)', async (t) => {
  const { imapFlow } = t.context;

  // Step 1: Create high activity in INBOX to increase its modifyIndex
  for (let i = 0; i < 10; i++) {
    await imapFlow.append(
      'INBOX',
      Buffer.from(`Subject: Activity ${i}\r\n\r\nBody ${i}`),
      []
    );
  }

  // Step 2: Open INBOX and mark some messages to increase modifyIndex further
  await imapFlow.mailboxOpen('INBOX');
  for (let i = 1; i <= 5; i++) {
    await imapFlow.messageFlagsAdd(String(i), [String.raw`\Seen`], {
      uid: true
    });
  }

  // Step 3: Get INBOX modifyIndex from database
  const inboxMailbox = await Mailboxes.findOne(
    t.context.imap,
    t.context.session,
    {
      path: 'INBOX'
    }
  );
  const inboxModifyIndex = inboxMailbox.modifyIndex;
  t.true(
    inboxModifyIndex > 10,
    `INBOX modifyIndex should be > 10, got ${inboxModifyIndex}`
  );

  // Step 4: Get Trash modifyIndex (should be low since it's unused)
  const trashMailbox = await Mailboxes.findOne(
    t.context.imap,
    t.context.session,
    {
      path: 'Trash'
    }
  );
  const trashModifyIndex = trashMailbox.modifyIndex;
  t.true(
    trashModifyIndex < inboxModifyIndex,
    `Trash modifyIndex (${trashModifyIndex}) should be < INBOX (${inboxModifyIndex})`
  );

  // Step 5: Append a test message to INBOX
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Copy modseq Test\r\n\r\nTest body'),
    [String.raw`\Seen`]
  );
  const uid = String(result.uid);

  // Step 6: Get the message's modseq from database
  const originalMessage = await Messages.findOne(
    t.context.imap,
    t.context.session,
    {
      uid: result.uid,
      mailbox: inboxMailbox._id
    }
  );
  t.true(
    originalMessage.modseq >= inboxModifyIndex,
    `Original message modseq (${originalMessage.modseq}) should be >= INBOX modifyIndex (${inboxModifyIndex})`
  );

  // Step 7: Copy message from INBOX to Trash
  const copyResult = await imapFlow.messageCopy(uid, 'Trash', { uid: true });
  t.true(copyResult.uidMap.size > 0, 'Should have UID mapping');

  // Step 8: Get the copied message from database
  const copiedUid = copyResult.uidMap.get(Number(uid));
  const copiedMessage = await Messages.findOne(
    t.context.imap,
    t.context.session,
    {
      uid: copiedUid,
      mailbox: trashMailbox._id
    }
  );

  // Step 9: CRITICAL TEST: Copied message modseq should be based on the
  // TARGET mailbox modifyIndex, NOT the source INBOX modifyIndex.
  // The key assertion: copiedMessage.modseq must be significantly less than
  // the source INBOX modifyIndex (which is >10 due to all the appends/flags).
  t.true(
    copiedMessage.modseq < inboxModifyIndex,
    `Copied message modseq (${copiedMessage.modseq}) should be < INBOX modifyIndex (${inboxModifyIndex}), proving target mailbox modifyIndex was used`
  );

  // Step 10: Verify STORE works on the copied message
  await imapFlow.mailboxOpen('Trash');

  // This should NOT fail with "concurrent modification" error
  await t.notThrowsAsync(async () => {
    await imapFlow.messageFlagsAdd(String(copiedUid), [String.raw`\Flagged`], {
      uid: true
    });
  }, 'STORE should succeed on copied message');

  // Step 11: Verify the flag was actually set
  const updatedMessage = await Messages.findOne(
    t.context.imap,
    t.context.session,
    {
      uid: copiedUid,
      mailbox: trashMailbox._id
    }
  );
  t.true(
    updatedMessage.flags.includes(String.raw`\Flagged`),
    String.raw`Should have \Flagged flag after STORE`
  );
});

test('MOVE sets modseq to target mailbox modifyIndex (verification)', async (t) => {
  const { imapFlow } = t.context;

  // Step 1: Create high activity in INBOX
  for (let i = 0; i < 10; i++) {
    await imapFlow.append(
      'INBOX',
      Buffer.from(`Subject: Activity ${i}\r\n\r\nBody ${i}`),
      []
    );
  }

  // Step 2: Open INBOX and mark some messages
  await imapFlow.mailboxOpen('INBOX');
  for (let i = 1; i <= 5; i++) {
    await imapFlow.messageFlagsAdd(String(i), [String.raw`\Seen`], {
      uid: true
    });
  }

  // Step 3: Get mailbox modifyIndex values
  const inboxMailbox = await Mailboxes.findOne(
    t.context.imap,
    t.context.session,
    {
      path: 'INBOX'
    }
  );
  const trashMailbox = await Mailboxes.findOne(
    t.context.imap,
    t.context.session,
    {
      path: 'Trash'
    }
  );

  t.true(
    inboxMailbox.modifyIndex > trashMailbox.modifyIndex,
    'INBOX should have higher modifyIndex than Trash'
  );

  // Step 4: Append a test message
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Move modseq Test\r\n\r\nTest body'),
    [String.raw`\Seen`]
  );
  const uid = String(result.uid);

  // Step 5: Move message from INBOX to Trash
  const moveResult = await imapFlow.messageMove(uid, 'Trash', { uid: true });
  t.true(moveResult.uidMap.size > 0, 'Should have UID mapping');

  // Step 6: Get the moved message from database
  const movedUid = moveResult.uidMap.get(Number(uid));
  const movedMessage = await Messages.findOne(
    t.context.imap,
    t.context.session,
    {
      uid: movedUid,
      mailbox: trashMailbox._id
    }
  );

  // Step 7: Verify moved message modseq matches TARGET mailbox modifyIndex
  t.true(
    movedMessage.modseq <= trashMailbox.modifyIndex + 1,
    `Moved message modseq (${
      movedMessage.modseq
    }) should be <= Trash modifyIndex + 1 (${trashMailbox.modifyIndex + 1})`
  );

  // Step 8: Verify STORE works on the moved message
  await imapFlow.mailboxOpen('Trash');
  await t.notThrowsAsync(async () => {
    await imapFlow.messageFlagsAdd(String(movedUid), [String.raw`\Flagged`], {
      uid: true
    });
  }, 'STORE should succeed on moved message');
});

test('STORE succeeds on messages with high modseq from COPY bug (production scenario)', async (t) => {
  const { imapFlow } = t.context;

  // This test reproduces the exact scenario from production logs:
  // - Mailbox: Trash (modifyIndex: 34)
  // - Message: uid 20 (modseq: 93)
  // - Expected: STORE should work, not fail with "concurrent modification"
  //
  // From production log:
  // "mailbox": "Trash", "expectedModseq": 35, "actualModseq": 93
  // "selected": { "modifyIndex": 34 }

  // Step 1: Create high activity in INBOX to get high modifyIndex
  for (let i = 0; i < 100; i++) {
    await imapFlow.append(
      'INBOX',
      Buffer.from(`Subject: High Activity ${i}\r\n\r\nBody ${i}`),
      []
    );
  }

  // Step 2: Mark many messages to drive up modifyIndex even more
  await imapFlow.mailboxOpen('INBOX');
  for (let i = 1; i <= 50; i++) {
    await imapFlow.messageFlagsAdd(String(i), [String.raw`\Seen`], {
      uid: true
    });
  }

  // Step 3: Get INBOX modifyIndex (should be ~150 or higher)
  const inboxMailbox = await Mailboxes.findOne(
    t.context.imap,
    t.context.session,
    {
      path: 'INBOX'
    }
  );
  t.true(
    inboxMailbox.modifyIndex > 90,
    `INBOX modifyIndex should be > 90, got ${inboxMailbox.modifyIndex}`
  );

  // Step 4: Append a test message to INBOX
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from(
      'Subject: Production Bug Test\r\n\r\nThis message will be copied to Trash'
    ),
    [String.raw`\Seen`]
  );
  const sourceUid = String(result.uid);

  // Step 5: COPY message to Trash (this triggers the bug in unfixed code)
  const copyResult = await imapFlow.messageCopy(sourceUid, 'Trash', {
    uid: true
  });
  t.true(copyResult.uidMap.size > 0, 'Should have UID mapping');
  const copiedUid = String(copyResult.uidMap.get(Number(sourceUid)));

  // Step 6: Get Trash mailbox state
  const trashMailbox = await Mailboxes.findOne(
    t.context.imap,
    t.context.session,
    {
      path: 'Trash'
    }
  );

  // Step 7: Get the copied message from database
  const copiedMessage = await Messages.findOne(
    t.context.imap,
    t.context.session,
    {
      uid: Number(copiedUid),
      mailbox: trashMailbox._id
    }
  );

  t.log(`Trash modifyIndex: ${trashMailbox.modifyIndex}`);
  t.log(`Copied message modseq: ${copiedMessage.modseq}`);
  t.log(`Expected modseq after STORE: ${trashMailbox.modifyIndex + 1}`);

  // Step 8: This is the critical test - STORE should NOT fail
  // In production, this was failing with:
  // "STORE failed due to concurrent modification"
  // "expectedModseq": 35, "actualModseq": 93
  await imapFlow.mailboxOpen('Trash');

  await t.notThrowsAsync(async () => {
    await imapFlow.messageFlagsAdd(copiedUid, [String.raw`\Flagged`], {
      uid: true
    });
  }, 'STORE should succeed even if message has high modseq from COPY bug');

  // Step 9: Verify the flag was actually set
  const updatedMessage = await Messages.findOne(
    t.context.imap,
    t.context.session,
    {
      uid: Number(copiedUid),
      mailbox: trashMailbox._id
    }
  );
  t.true(
    updatedMessage.flags.includes(String.raw`\Flagged`),
    String.raw`Should have \Flagged flag after STORE`
  );

  // Step 10: Verify modseq was updated correctly
  t.true(
    updatedMessage.modseq > copiedMessage.modseq,
    `Updated modseq (${updatedMessage.modseq}) should be > original modseq (${copiedMessage.modseq})`
  );
});

test('STORE handles messages with modseq > mailbox.modifyIndex (edge case)', async (t) => {
  const { imapFlow } = t.context;

  // This test verifies the on-store.js fix handles the edge case where
  // a message's modseq is higher than the mailbox's current modifyIndex.
  // This can happen with:
  // 1. Messages copied before the on-copy.js fix
  // 2. Database migrations
  // 3. Manual data corrections

  // Step 1: Create a message in INBOX with high activity
  for (let i = 0; i < 50; i++) {
    await imapFlow.append(
      'INBOX',
      Buffer.from(`Subject: Activity ${i}\r\n\r\nBody ${i}`),
      []
    );
  }

  await imapFlow.mailboxOpen('INBOX');
  for (let i = 1; i <= 25; i++) {
    await imapFlow.messageFlagsAdd(String(i), [String.raw`\Seen`], {
      uid: true
    });
  }

  // Step 2: Append test message
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Edge Case Test\r\n\r\nTest body'),
    []
  );
  const sourceUid = String(result.uid);

  // Step 3: Copy to Trash
  const copyResult = await imapFlow.messageCopy(sourceUid, 'Trash', {
    uid: true
  });
  const copiedUid = String(copyResult.uidMap.get(Number(sourceUid)));

  // Step 4: Verify the fix handles this correctly

  // With the on-store.js fix, STORE should use exact match instead of $lt
  await imapFlow.mailboxOpen('Trash');

  // First STORE - should succeed
  await t.notThrowsAsync(async () => {
    await imapFlow.messageFlagsAdd(copiedUid, [String.raw`\Seen`], {
      uid: true
    });
  }, 'First STORE should succeed');

  // Second STORE - should also succeed
  await t.notThrowsAsync(async () => {
    await imapFlow.messageFlagsAdd(copiedUid, [String.raw`\Flagged`], {
      uid: true
    });
  }, 'Second STORE should also succeed');

  // Step 6: Verify both flags are set
  const trashMailbox = await Mailboxes.findOne(
    t.context.imap,
    t.context.session,
    {
      path: 'Trash'
    }
  );
  const finalMessage = await Messages.findOne(
    t.context.imap,
    t.context.session,
    {
      uid: Number(copiedUid),
      mailbox: trashMailbox._id
    }
  );
  t.true(
    finalMessage.flags.includes(String.raw`\Seen`),
    String.raw`Should have \Seen flag`
  );
  t.true(
    finalMessage.flags.includes(String.raw`\Flagged`),
    String.raw`Should have \Flagged flag`
  );
});

test('Multiple STORE operations work correctly after COPY (regression test)', async (t) => {
  const { imapFlow } = t.context;

  // This test ensures that multiple STORE operations work correctly
  // on copied messages, which was failing in production with the bug.

  // Step 1: Create high activity in INBOX
  for (let i = 0; i < 30; i++) {
    await imapFlow.append(
      'INBOX',
      Buffer.from(`Subject: Activity ${i}\r\n\r\nBody ${i}`),
      []
    );
  }

  await imapFlow.mailboxOpen('INBOX');
  for (let i = 1; i <= 15; i++) {
    await imapFlow.messageFlagsAdd(String(i), [String.raw`\Seen`], {
      uid: true
    });
  }

  // Step 2: Append test message
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: Multi-STORE Test\r\n\r\nTest body'),
    []
  );
  const sourceUid = String(result.uid);

  // Step 3: Copy to Trash
  const copyResult = await imapFlow.messageCopy(sourceUid, 'Trash', {
    uid: true
  });
  const copiedUid = String(copyResult.uidMap.get(Number(sourceUid)));

  await imapFlow.mailboxOpen('Trash');

  // Step 4: Perform multiple STORE operations in sequence
  // All should succeed without "concurrent modification" errors

  await t.notThrowsAsync(async () => {
    await imapFlow.messageFlagsAdd(copiedUid, [String.raw`\Seen`], {
      uid: true
    });
  }, String.raw`STORE 1: Add \Seen`);

  await t.notThrowsAsync(async () => {
    await imapFlow.messageFlagsAdd(copiedUid, [String.raw`\Flagged`], {
      uid: true
    });
  }, String.raw`STORE 2: Add \Flagged`);

  await t.notThrowsAsync(async () => {
    await imapFlow.messageFlagsRemove(copiedUid, [String.raw`\Seen`], {
      uid: true
    });
  }, String.raw`STORE 3: Remove \Seen`);

  await t.notThrowsAsync(async () => {
    await imapFlow.messageFlagsAdd(copiedUid, [String.raw`\Seen`], {
      uid: true
    });
  }, String.raw`STORE 4: Add \Seen again`);

  await t.notThrowsAsync(async () => {
    await imapFlow.messageFlagsSet(copiedUid, [String.raw`\Answered`], {
      uid: true
    });
  }, String.raw`STORE 5: Set flags to \Answered only`);

  // Step 5: Verify final state
  const trashMailbox = await Mailboxes.findOne(
    t.context.imap,
    t.context.session,
    {
      path: 'Trash'
    }
  );
  const finalMessage = await Messages.findOne(
    t.context.imap,
    t.context.session,
    {
      uid: Number(copiedUid),
      mailbox: trashMailbox._id
    }
  );

  t.deepEqual(
    finalMessage.flags.sort(),
    [String.raw`\Answered`].sort(),
    String.raw`Final flags should be [\Answered] only`
  );
});

test('UIDVALIDITY remains stable across operations (should NOT change)', async (t) => {
  const { imapFlow } = t.context;

  // UIDVALIDITY should remain constant for a mailbox unless it's deleted and recreated
  // This test ensures the modseq fixes don't accidentally change UIDVALIDITY

  // Step 1: Get initial UIDVALIDITY for INBOX
  let box = await imapFlow.mailboxOpen('INBOX');
  const initialUidValidity = box.uidValidity;
  t.true(initialUidValidity > 0, 'UIDVALIDITY should be positive');

  // Step 2: Perform various operations
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: UIDVALIDITY Test\r\n\r\nTest body'),
    []
  );
  const uid = String(result.uid);

  await imapFlow.messageFlagsAdd(uid, [String.raw`\Seen`], { uid: true });
  await imapFlow.messageFlagsAdd(uid, [String.raw`\Flagged`], { uid: true });
  await imapFlow.messageCopy(uid, 'Trash', { uid: true });

  // Step 3: Reopen INBOX and verify UIDVALIDITY hasn't changed
  box = await imapFlow.mailboxOpen('INBOX');
  t.is(
    box.uidValidity,
    initialUidValidity,
    'UIDVALIDITY should remain unchanged after normal operations'
  );

  // Step 4: Check Trash UIDVALIDITY
  const trashBox = await imapFlow.mailboxOpen('Trash');
  t.true(trashBox.uidValidity > 0, 'Trash should have UIDVALIDITY');

  // Step 5: Reopen Trash and verify UIDVALIDITY is stable
  const trashBox2 = await imapFlow.mailboxOpen('Trash');
  t.is(
    trashBox2.uidValidity,
    trashBox.uidValidity,
    'Trash UIDVALIDITY should remain stable'
  );
});

test('UIDVALIDITY is unique per mailbox', async (t) => {
  const { imapFlow } = t.context;

  // Each mailbox should have its own UIDVALIDITY value
  // They may be the same if created at the same time, but should be independent

  const inboxBox = await imapFlow.mailboxOpen('INBOX');
  const sentBox = await imapFlow.mailboxOpen('Sent Mail');
  const trashBox = await imapFlow.mailboxOpen('Trash');
  const draftsBox = await imapFlow.mailboxOpen('Drafts');

  t.true(inboxBox.uidValidity > 0, 'INBOX should have UIDVALIDITY');
  t.true(sentBox.uidValidity > 0, 'Sent Mail should have UIDVALIDITY');
  t.true(trashBox.uidValidity > 0, 'Trash should have UIDVALIDITY');
  t.true(draftsBox.uidValidity > 0, 'Drafts should have UIDVALIDITY');

  // Verify they're all valid Unix timestamps (reasonable range)
  const now = Math.floor(Date.now() / 1000);
  const oneYearAgo = now - 365 * 24 * 60 * 60;

  t.true(
    inboxBox.uidValidity >= oneYearAgo && inboxBox.uidValidity <= now,
    'INBOX UIDVALIDITY should be a reasonable Unix timestamp'
  );
});

test('modifyIndex increments correctly after STORE operations', async (t) => {
  const { imapFlow } = t.context;

  // This test verifies that modifyIndex (HIGHESTMODSEQ) increments correctly
  // after STORE operations, which is critical for CONDSTORE clients

  // Step 1: Get initial mailbox state
  const inboxMailbox = await Mailboxes.findOne(
    t.context.imap,
    t.context.session,
    {
      path: 'INBOX'
    }
  );
  const initialModifyIndex = inboxMailbox.modifyIndex;

  // Step 2: Append a message
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: modifyIndex Test\r\n\r\nTest body'),
    []
  );
  const uid = String(result.uid);

  // Step 3: Verify modifyIndex incremented after APPEND
  const afterAppend = await Mailboxes.findOne(
    t.context.imap,
    t.context.session,
    {
      path: 'INBOX'
    }
  );
  t.true(
    afterAppend.modifyIndex > initialModifyIndex,
    `modifyIndex should increment after APPEND (was ${initialModifyIndex}, now ${afterAppend.modifyIndex})`
  );

  // Step 4: Perform STORE operation
  await imapFlow.mailboxOpen('INBOX');
  await imapFlow.messageFlagsAdd(uid, [String.raw`\Seen`], { uid: true });

  // Step 5: Verify modifyIndex incremented after STORE
  const afterStore = await Mailboxes.findOne(
    t.context.imap,
    t.context.session,
    {
      path: 'INBOX'
    }
  );
  t.true(
    afterStore.modifyIndex > afterAppend.modifyIndex,
    `modifyIndex should increment after STORE (was ${afterAppend.modifyIndex}, now ${afterStore.modifyIndex})`
  );

  // Step 6: Perform another STORE
  await imapFlow.messageFlagsAdd(uid, [String.raw`\Flagged`], { uid: true });

  // Step 7: Verify modifyIndex incremented again
  const afterStore2 = await Mailboxes.findOne(
    t.context.imap,
    t.context.session,
    {
      path: 'INBOX'
    }
  );
  t.true(
    afterStore2.modifyIndex > afterStore.modifyIndex,
    `modifyIndex should increment after second STORE (was ${afterStore.modifyIndex}, now ${afterStore2.modifyIndex})`
  );
});

test('Message modseq never exceeds mailbox modifyIndex after fixes', async (t) => {
  const { imapFlow } = t.context;

  // This is the key test that verifies the modseq fixes work correctly
  // After the fixes, no message should ever have modseq > mailbox.modifyIndex

  // Step 1: Create high activity in INBOX
  for (let i = 0; i < 20; i++) {
    await imapFlow.append(
      'INBOX',
      Buffer.from(`Subject: Activity ${i}\r\n\r\nBody ${i}`),
      []
    );
  }

  await imapFlow.mailboxOpen('INBOX');
  for (let i = 1; i <= 10; i++) {
    await imapFlow.messageFlagsAdd(String(i), [String.raw`\Seen`], {
      uid: true
    });
  }

  // Step 2: Append test message
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: modseq Boundary Test\r\n\r\nTest body'),
    []
  );
  const sourceUid = String(result.uid);

  // Step 3: Copy to Trash
  const copyResult = await imapFlow.messageCopy(sourceUid, 'Trash', {
    uid: true
  });
  const copiedUid = copyResult.uidMap.get(Number(sourceUid));

  // Step 4: Verify message modseq <= mailbox modifyIndex in Trash
  const trashMailbox = await Mailboxes.findOne(
    t.context.imap,
    t.context.session,
    {
      path: 'Trash'
    }
  );
  const copiedMessage = await Messages.findOne(
    t.context.imap,
    t.context.session,
    {
      uid: copiedUid,
      mailbox: trashMailbox._id
    }
  );

  t.true(
    copiedMessage.modseq <= trashMailbox.modifyIndex,
    `Message modseq (${copiedMessage.modseq}) should be <= mailbox modifyIndex (${trashMailbox.modifyIndex})`
  );

  // Step 5: Perform STORE and verify modseq is still within bounds
  await imapFlow.mailboxOpen('Trash');
  await imapFlow.messageFlagsAdd(String(copiedUid), [String.raw`\Flagged`], {
    uid: true
  });

  const updatedMailbox = await Mailboxes.findOne(
    t.context.imap,
    t.context.session,
    {
      path: 'Trash'
    }
  );
  const updatedMessage = await Messages.findOne(
    t.context.imap,
    t.context.session,
    {
      uid: copiedUid,
      mailbox: trashMailbox._id
    }
  );

  t.true(
    updatedMessage.modseq <= updatedMailbox.modifyIndex,
    `Updated message modseq (${updatedMessage.modseq}) should be <= mailbox modifyIndex (${updatedMailbox.modifyIndex})`
  );

  // Step 6: Verify all messages in Trash have modseq <= modifyIndex
  const allTrashMessages = await Messages.find(
    t.context.imap,
    t.context.session,
    {
      mailbox: trashMailbox._id
    }
  );

  for (const message of allTrashMessages) {
    t.true(
      message.modseq <= updatedMailbox.modifyIndex,
      `All messages should have modseq <= modifyIndex (message uid=${message.uid}, modseq=${message.modseq}, modifyIndex=${updatedMailbox.modifyIndex})`
    );
  }
});

test('MOVE operation maintains modseq integrity', async (t) => {
  const { imapFlow } = t.context;

  // Verify MOVE operations correctly set modseq to target mailbox modifyIndex

  // Step 1: Create high activity in INBOX
  for (let i = 0; i < 15; i++) {
    await imapFlow.append(
      'INBOX',
      Buffer.from(`Subject: Activity ${i}\r\n\r\nBody ${i}`),
      []
    );
  }

  await imapFlow.mailboxOpen('INBOX');
  for (let i = 1; i <= 7; i++) {
    await imapFlow.messageFlagsAdd(String(i), [String.raw`\Seen`], {
      uid: true
    });
  }

  // Step 2: Append test message
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from('Subject: MOVE modseq Test\r\n\r\nTest body'),
    []
  );
  const sourceUid = String(result.uid);

  // Step 3: Get INBOX and Trash modifyIndex
  const inboxMailbox = await Mailboxes.findOne(
    t.context.imap,
    t.context.session,
    {
      path: 'INBOX'
    }
  );
  const trashMailbox = await Mailboxes.findOne(
    t.context.imap,
    t.context.session,
    {
      path: 'Trash'
    }
  );

  t.log(`INBOX modifyIndex: ${inboxMailbox.modifyIndex}`);
  t.log(`Trash modifyIndex: ${trashMailbox.modifyIndex}`);

  // Step 4: MOVE message from INBOX to Trash
  const moveResult = await imapFlow.messageMove(sourceUid, 'Trash', {
    uid: true
  });
  const movedUid = moveResult.uidMap.get(Number(sourceUid));

  // Step 5: Verify moved message has modseq matching Trash modifyIndex
  const movedMessage = await Messages.findOne(
    t.context.imap,
    t.context.session,
    {
      uid: movedUid,
      mailbox: trashMailbox._id
    }
  );

  const updatedTrashMailbox = await Mailboxes.findOne(
    t.context.imap,
    t.context.session,
    {
      path: 'Trash'
    }
  );

  t.true(
    movedMessage.modseq <= updatedTrashMailbox.modifyIndex,
    `Moved message modseq (${movedMessage.modseq}) should be <= Trash modifyIndex (${updatedTrashMailbox.modifyIndex})`
  );

  // Step 6: Verify STORE works on moved message
  await imapFlow.mailboxOpen('Trash');
  await t.notThrowsAsync(async () => {
    await imapFlow.messageFlagsAdd(String(movedUid), [String.raw`\Flagged`], {
      uid: true
    });
  }, 'STORE should work on moved message');
});

// ─── E2E tests for single-message .get() fast path and streaming flush ──────
// These tests exercise the optimized code paths in on-fetch, on-store, on-copy,
// and on-move that use stmt.get() for single-message operations and byte-based
// streaming flush for multi-message FETCH.

test('single-message FETCH returns correct envelope and body', async (t) => {
  const { imapFlow, alias, domain } = t.context;
  const subject = `single-fetch-test-${randomUUID()}`;
  const body = 'This is the body of the single fetch test message.';
  const raw = `Date: ${new Date().toISOString()}
MIME-Version: 1.0
To: ${alias.name}@${domain.name}
From: ${alias.name}@${domain.name}
Subject: ${subject}
Content-Type: text/plain; charset=UTF-8
Content-Transfer-Encoding: 7bit

${body}`.trim();
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from(raw),
    [],
    new Date()
  );
  t.true(result.uid > 0, 'Appended message should have a UID');
  await imapFlow.mailboxOpen('INBOX');
  // Single-message FETCH by UID (exercises stmt.get() fast path in on-fetch)
  const message = await imapFlow.fetchOne(String(result.uid), {
    envelope: true,
    uid: true
  });
  t.truthy(message, 'fetchOne should return a message');
  t.is(message.uid, result.uid, 'UID should match');
  t.is(message.envelope.subject, subject, 'Subject should match');
  // Verify body download works for single-message FETCH (BODY[] path)
  const download = await imapFlow.download(String(result.uid), undefined, {
    uid: true
  });
  const content = await getStream(download.content);
  t.true(content.includes(body), 'Downloaded body should contain message text');
  t.true(content.includes(subject), 'Downloaded body should contain subject');
});

test('single-message STORE updates flags correctly via .get() path', async (t) => {
  const { imapFlow } = t.context;
  // Append a message with no flags
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from(
      `Subject: store-get-test-${randomUUID()}\r\n\r\nStore test body`
    ),
    []
  );
  const uid = String(result.uid);
  await imapFlow.mailboxOpen('INBOX');
  // Single-message STORE by UID (exercises stmt.get() fast path in on-store)
  await imapFlow.messageFlagsAdd(uid, ['\\Seen'], { uid: true });
  let message = await imapFlow.fetchOne(uid, { flags: true });
  t.true(
    message.flags.has('\\Seen'),
    'Should have \\Seen after single-msg STORE add'
  );
  // Replace flags on single message
  await imapFlow.messageFlagsSet(uid, ['\\Flagged', '\\Draft']);
  message = await imapFlow.fetchOne(uid, { flags: true });
  t.true(
    message.flags.has('\\Flagged'),
    'Should have \\Flagged after single-msg STORE set'
  );
  t.true(
    message.flags.has('\\Draft'),
    'Should have \\Draft after single-msg STORE set'
  );
  t.false(message.flags.has('\\Seen'), 'Should NOT have \\Seen after replace');
  // Remove a flag on single message
  await imapFlow.messageFlagsRemove(uid, ['\\Draft']);
  message = await imapFlow.fetchOne(uid, { flags: true });
  t.false(
    message.flags.has('\\Draft'),
    'Should NOT have \\Draft after single-msg STORE remove'
  );
  t.true(message.flags.has('\\Flagged'), '\\Flagged should remain');
});

test('single-message COPY via .get() path preserves content and flags', async (t) => {
  const { imapFlow } = t.context;
  const subject = `copy-get-test-${randomUUID()}`;
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from(`Subject: ${subject}\r\n\r\nCopy test body`),
    ['\\Seen', '\\Flagged']
  );
  const uid = String(result.uid);
  await imapFlow.mailboxOpen('INBOX');
  // Single-message COPY by UID (exercises stmt.get() fast path in on-copy)
  const copyResult = await imapFlow.messageCopy(uid, 'Archive', { uid: true });
  t.truthy(copyResult, 'Copy should succeed');
  t.is(copyResult.uidMap.size, 1, 'Should copy exactly 1 message');
  const newUid = String(copyResult.uidMap.get(Number(uid)));
  // Verify the copied message in Archive
  await imapFlow.mailboxOpen('Archive');
  const message = await imapFlow.fetchOne(newUid, {
    flags: true,
    envelope: true
  });
  t.truthy(message, 'Copied message should exist in Archive');
  t.is(message.envelope.subject, subject, 'Subject should be preserved');
  t.true(message.flags.has('\\Seen'), '\\Seen flag should be preserved');
  t.true(message.flags.has('\\Flagged'), '\\Flagged flag should be preserved');
  // Verify original still exists in INBOX
  await imapFlow.mailboxOpen('INBOX');
  const original = await imapFlow.fetchOne(uid, { flags: true });
  t.truthy(original, 'Original message should still exist after COPY');
});

test('COPY copies more messages than a statement takes values', async (t) => {
  t.timeout(ms('5m'));
  const { imapFlow, sqlite, alias } = t.context;
  await imapFlow.mailboxCreate('large');
  await imapFlow.mailboxCreate('copies');
  await imapFlow.append('large', spamMessage(t), ['\\Flagged']);

  // (copies of its row, 32,800 messages in all)
  const db = sqlite.databaseMap.get(alias.id);
  const list = db
    .pragma('table_info(Messages)')
    .map((column) => column.name)
    .filter((name) => name !== '_id' && name !== 'uid')
    .map((name) => `"${name}"`)
    .join(', ');
  const total = 32800;
  db.prepare(
    `with recursive n(i) as (select 1 union all select i + 1 from n where i < $last) insert into Messages ("_id", "uid", ${list}) select printf('%024x', i), "uid" + i, ${list} from Messages, n;`
  ).run({ last: total - 1 });

  await imapFlow.mailboxOpen('large');
  const copy = await imapFlow.messageCopy('1:*', 'copies', { uid: true });
  t.is(copy.uidMap.size, total);

  const counts = db
    .prepare(
      'select Mailboxes.path, count(*) as messages, count(distinct uid) as uids, sum(copied) as copied, sum(flagged) as flagged, Mailboxes.uidNext from Messages, Mailboxes where Mailboxes._id = Messages.mailbox group by Mailboxes.path order by Mailboxes.path;'
    )
    .all();
  const [copies, large] = counts;
  t.is(copies.path, 'copies');
  t.is(copies.messages, total);
  t.is(copies.uids, total);
  t.is(copies.flagged, total);
  t.is(copies.copied, 0);
  t.is(copies.uidNext, total + 1);
  t.is(large.path, 'large');
  t.is(large.messages, total);
  t.is(large.copied, total);
});

test('single-message MOVE via .get() path preserves content and flags', async (t) => {
  const { imapFlow } = t.context;
  const subject = `move-get-test-${randomUUID()}`;
  const result = await imapFlow.append(
    'INBOX',
    Buffer.from(`Subject: ${subject}\r\n\r\nMove test body`),
    ['\\Seen']
  );
  const uid = String(result.uid);
  await imapFlow.mailboxOpen('INBOX');
  // Single-message MOVE by UID (exercises stmt.get() fast path in on-move)
  const moveResult = await imapFlow.messageMove(uid, 'Trash', { uid: true });
  t.truthy(moveResult, 'Move should succeed');
  t.is(moveResult.uidMap.size, 1, 'Should move exactly 1 message');
  const newUid = String(moveResult.uidMap.get(Number(uid)));
  // Verify the moved message in Trash
  await imapFlow.mailboxOpen('Trash');
  const message = await imapFlow.fetchOne(newUid, {
    flags: true,
    envelope: true
  });
  t.truthy(message, 'Moved message should exist in Trash');
  t.is(message.envelope.subject, subject, 'Subject should be preserved');
  t.true(message.flags.has('\\Seen'), '\\Seen flag should be preserved');
  // Verify original is gone from INBOX
  await imapFlow.mailboxOpen('INBOX');
  const status = await imapFlow.status('INBOX', { messages: true });
  t.is(status.messages, 0, 'INBOX should be empty after MOVE');
});

test('multi-message FETCH returns all messages correctly (streaming flush path)', async (t) => {
  const { imapFlow, alias, domain } = t.context;
  const messageCount = 20;
  // Append multiple messages to exercise the multi-message iterate + flush path
  for (let i = 0; i < messageCount; i++) {
    const raw = `Date: ${new Date().toISOString()}
MIME-Version: 1.0
To: ${alias.name}@${domain.name}
From: ${alias.name}@${domain.name}
Subject: multi-fetch-${i}
Content-Type: text/plain; charset=UTF-8
Content-Transfer-Encoding: 7bit

Message body number ${i}`.trim();
    await imapFlow.append('INBOX', Buffer.from(raw), [], new Date());
  }

  await imapFlow.mailboxOpen('INBOX');
  // FETCH all messages (exercises stmt.iterate() + byte-based flush in on-fetch)
  const fetched = [];
  for await (const message of imapFlow.fetch('1:*', {
    envelope: true,
    uid: true
  })) {
    fetched.push(message);
  }

  t.is(
    fetched.length,
    messageCount,
    `Should fetch all ${messageCount} messages`
  );
  // Verify each message has correct subject
  const subjects = new Set(fetched.map((m) => m.envelope.subject).sort());
  for (let i = 0; i < messageCount; i++) {
    t.true(
      subjects.has(`multi-fetch-${i}`),
      `Should contain message with subject multi-fetch-${i}`
    );
  }

  // Verify UIDs are unique and sequential
  const uids = fetched.map((m) => m.uid).sort((a, b) => a - b);
  t.is(new Set(uids).size, messageCount, 'All UIDs should be unique');
  t.is(uids[0], 1, 'First UID should be 1');
  t.is(
    uids[uids.length - 1],
    messageCount,
    `Last UID should be ${messageCount}`
  );
});

test('multi-message FETCH with body download works correctly', async (t) => {
  const { imapFlow, alias, domain } = t.context;
  const messageCount = 5;
  const bodies = [];
  // Append messages with distinct bodies
  for (let i = 0; i < messageCount; i++) {
    const body = `Unique body content for message ${i}: ${randomUUID()}`;
    bodies.push(body);
    const raw = `Date: ${new Date().toISOString()}
MIME-Version: 1.0
To: ${alias.name}@${domain.name}
From: ${alias.name}@${domain.name}
Subject: body-fetch-${i}
Content-Type: text/plain; charset=UTF-8
Content-Transfer-Encoding: 7bit

${body}`.trim();
    await imapFlow.append('INBOX', Buffer.from(raw), [], new Date());
  }

  await imapFlow.mailboxOpen('INBOX');
  // Download each message body individually (single-message .get() path per download)
  for (let i = 0; i < messageCount; i++) {
    const uid = i + 1;
    const download = await imapFlow.download(String(uid), undefined, {
      uid: true
    });
    const content = await getStream(download.content);
    t.true(
      content.includes(bodies[i]),
      `Message ${uid} body should contain expected content`
    );
  }
});

test('multi-message STORE updates all messages correctly', async (t) => {
  const { imapFlow } = t.context;
  const messageCount = 10;
  // Append multiple messages with no flags
  for (let i = 0; i < messageCount; i++) {
    await imapFlow.append(
      'INBOX',
      Buffer.from(`Subject: multi-store-${i}\r\n\r\nBody ${i}`),
      []
    );
  }

  await imapFlow.mailboxOpen('INBOX');
  // STORE flags on all messages at once (exercises .all() multi-message path in on-store)
  await imapFlow.messageFlagsAdd('1:*', ['\\Seen']);
  // Verify all messages have the flag
  for await (const message of imapFlow.fetch('1:*', {
    flags: true,
    uid: true
  })) {
    t.true(
      message.flags.has('\\Seen'),
      `Message UID ${message.uid} should have \\Seen flag`
    );
  }

  // STORE flags on a range (still multi-message)
  await imapFlow.messageFlagsAdd('1:5', ['\\Flagged']);
  const flagged = [];
  const unflagged = [];
  for await (const message of imapFlow.fetch('1:*', {
    flags: true,
    uid: true
  })) {
    if (message.flags.has('\\Flagged')) {
      flagged.push(message.uid);
    } else {
      unflagged.push(message.uid);
    }
  }

  t.is(flagged.length, 5, 'First 5 messages should be flagged');
  t.is(unflagged.length, 5, 'Last 5 messages should not be flagged');
});

test('multi-message COPY copies all messages correctly', async (t) => {
  const { imapFlow } = t.context;
  const messageCount = 10;
  // Append multiple messages
  for (let i = 0; i < messageCount; i++) {
    await imapFlow.append(
      'INBOX',
      Buffer.from(`Subject: multi-copy-${i}\r\n\r\nBody ${i}`),
      ['\\Seen']
    );
  }

  await imapFlow.mailboxOpen('INBOX');
  // COPY all messages (exercises .all() multi-message path in on-copy)
  const copyResult = await imapFlow.messageCopy('1:*', 'Archive', {
    uid: true
  });
  t.truthy(copyResult, 'Multi-message COPY should succeed');
  t.is(
    copyResult.uidMap.size,
    messageCount,
    `Should copy all ${messageCount} messages`
  );
  // Verify all messages exist in Archive with correct flags
  await imapFlow.mailboxOpen('Archive');
  const fetched = [];
  for await (const message of imapFlow.fetch('1:*', {
    flags: true,
    envelope: true
  })) {
    fetched.push(message);
  }

  t.is(
    fetched.length,
    messageCount,
    `Archive should have ${messageCount} messages`
  );
  for (const message of fetched) {
    t.true(
      message.flags.has('\\Seen'),
      'Copied messages should preserve \\Seen flag'
    );
  }

  // Verify originals still exist in INBOX
  await imapFlow.mailboxOpen('INBOX');
  const inboxStatus = await imapFlow.status('INBOX', { messages: true });
  t.is(
    inboxStatus.messages,
    messageCount,
    'INBOX should still have all messages'
  );
});

test('multi-message MOVE moves all messages correctly', async (t) => {
  const { imapFlow } = t.context;
  const messageCount = 10;
  await imapFlow.mailboxCreate('move-source');
  // Append multiple messages
  for (let i = 0; i < messageCount; i++) {
    await imapFlow.append(
      'move-source',
      Buffer.from(`Subject: multi-move-${i}\r\n\r\nBody ${i}`),
      ['\\Seen']
    );
  }

  await imapFlow.mailboxOpen('move-source');
  // MOVE all messages (exercises [...stmt.iterate()] multi-message path in on-move)
  await imapFlow.mailboxCreate('move-dest');
  const moveResult = await imapFlow.messageMove('1:*', 'move-dest');
  t.truthy(moveResult, 'Multi-message MOVE should succeed');
  t.is(
    moveResult.uidMap.size,
    messageCount,
    `Should move all ${messageCount} messages`
  );
  // Verify source is empty
  const sourceStatus = await imapFlow.status('move-source', { messages: true });
  t.is(sourceStatus.messages, 0, 'Source should be empty after MOVE');
  // Verify all messages exist in destination with correct flags
  await imapFlow.mailboxOpen('move-dest');
  const fetched = [];
  for await (const message of imapFlow.fetch('1:*', {
    flags: true,
    envelope: true
  })) {
    fetched.push(message);
  }

  t.is(
    fetched.length,
    messageCount,
    `Destination should have ${messageCount} messages`
  );
  for (const message of fetched) {
    t.true(
      message.flags.has('\\Seen'),
      'Moved messages should preserve \\Seen flag'
    );
  }
});

test('single-message FETCH with large body exercises .get() without streaming flush', async (t) => {
  const { imapFlow, alias, domain } = t.context;
  // Create a message that stays under APPENDLIMIT but is large enough to
  // exercise the .get() path with a non-trivial body size.
  // Use 80% of SMTP_MESSAGE_MAX_SIZE to stay safely under the server limit.
  const maxMsg = bytes(env.SMTP_MESSAGE_MAX_SIZE);
  const headerSize = 256; // approximate header overhead
  const bodySize = Math.min(Math.floor(maxMsg * 0.8) - headerSize, 500 * 1024);
  const largeBody = 'X'.repeat(bodySize);
  const raw = `Date: ${new Date().toISOString()}
MIME-Version: 1.0
To: ${alias.name}@${domain.name}
From: ${alias.name}@${domain.name}
Subject: large-single-fetch
Content-Type: text/plain; charset=UTF-8
Content-Transfer-Encoding: 7bit

${largeBody}`.trim();
  await imapFlow.append('INBOX', Buffer.from(raw), [], new Date());
  await imapFlow.mailboxOpen('INBOX');
  // Single-message FETCH of large body (exercises .get() path, no flush)
  const download = await imapFlow.download('1', undefined, { uid: true });
  const content = await getStream(download.content);
  t.true(
    content.length > bodySize,
    `Downloaded content should be > ${bodySize} bytes`
  );
  t.true(content.includes('XXXXXXXX'), 'Content should contain the large body');
});

test('multi-message FETCH with large bodies exercises streaming flush', async (t) => {
  const { imapFlow, alias, domain } = t.context;
  const messageCount = 5;
  // Create multiple messages with bodies that collectively exceed FLUSH_BYTES (1MB)
  // Each message must stay under APPENDLIMIT individually.
  // Use 50% of SMTP_MESSAGE_MAX_SIZE per message (safe margin for headers).
  const maxMsg = bytes(env.SMTP_MESSAGE_MAX_SIZE);
  const bodySize = Math.min(Math.floor(maxMsg * 0.5), 300 * 1024);
  for (let i = 0; i < messageCount; i++) {
    const body = String(i).repeat(bodySize);
    const raw = `Date: ${new Date().toISOString()}
MIME-Version: 1.0
To: ${alias.name}@${domain.name}
From: ${alias.name}@${domain.name}
Subject: large-multi-fetch-${i}
Content-Type: text/plain; charset=UTF-8
Content-Transfer-Encoding: 7bit

${body}`.trim();
    await imapFlow.append('INBOX', Buffer.from(raw), [], new Date());
  }

  await imapFlow.mailboxOpen('INBOX');
  // FETCH all messages with body (exercises iterate + byte-based flush)
  const fetched = [];
  for await (const message of imapFlow.fetch('1:*', {
    envelope: true,
    uid: true
  })) {
    fetched.push(message);
  }

  t.is(
    fetched.length,
    messageCount,
    `Should fetch all ${messageCount} large messages`
  );
  // Verify each message can be downloaded individually
  for (let i = 0; i < messageCount; i++) {
    const download = await imapFlow.download(String(i + 1), undefined, {
      uid: true
    });
    const content = await getStream(download.content);
    t.true(
      content.length > bodySize,
      `Message ${i + 1} body should be > ${bodySize} bytes`
    );
  }
});

test('interleaved single-message operations work correctly', async (t) => {
  const { imapFlow } = t.context;
  // This test verifies that rapid single-message operations (the most common
  // real-world pattern: user clicks through messages) all work correctly
  const messageCount = 5;
  const uids = [];
  for (let i = 0; i < messageCount; i++) {
    const result = await imapFlow.append(
      'INBOX',
      Buffer.from(`Subject: interleave-${i}\r\n\r\nBody ${i}`),
      []
    );
    uids.push(result.uid);
  }

  await imapFlow.mailboxOpen('INBOX');
  // Simulate user clicking through messages: FETCH envelope, mark as read, FETCH next
  for (const uid of uids) {
    // Single-message FETCH (on-fetch .get() path)
    const message = await imapFlow.fetchOne(String(uid), {
      envelope: true,
      flags: true
    });
    t.truthy(message, `Should fetch message UID ${uid}`);
    t.false(
      message.flags.has('\\Seen'),
      `Message ${uid} should be unseen initially`
    );
    // Single-message STORE (on-store .get() path)
    await imapFlow.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
    // Verify the flag was set
    const updated = await imapFlow.fetchOne(String(uid), { flags: true });
    t.true(
      updated.flags.has('\\Seen'),
      `Message ${uid} should be seen after STORE`
    );
  }

  // Verify all messages are now seen
  for await (const message of imapFlow.fetch('1:*', { flags: true })) {
    t.true(message.flags.has('\\Seen'), 'All messages should be seen');
  }
});

//
// Every existing mailbox is converted to auto_vacuum=FULL: opening one that
// is still at NONE queues the compaction job even when the cached state
// (Redis and the alias) says it was done, e.g. after a restore from an older
// backup, and the job converts it in place.
//
test('an existing mailbox at auto_vacuum=NONE is converted on open', async (t) => {
  const { sqlite, alias, session, client } = t.context;
  const dbFilePath = getPathToDatabase(alias);

  // close the cached handle (SQLite reads auto_vacuum when a handle opens)
  const cached = sqlite.databaseMap.get(alias.id);
  sqlite.databaseMap.delete(alias.id);
  if (cached && cached.open) cached.close();
  delete session.db;

  // make the live mailbox a legacy one (auto_vacuum=NONE)
  {
    const db = await openDatabaseHandle(dbFilePath, session);
    db.pragma('auto_vacuum=NONE');
    db.exec('VACUUM');
    t.is(db.pragma('auto_vacuum', { simple: true }), 0);
    db.close();
  }

  // cached state that claims the conversion already happened
  await client.set(`vacuum_check:${alias.id}`, 'true', 'PX', ms('30d'));
  await Aliases.findByIdAndUpdate(alias._id, {
    $set: { has_auto_vacuum_migration: true }
  });
  // (the setup's own open already queued this alias for the hour)
  await client.del(`vacuum_queued:${alias.id}`);

  const jobs = [];
  const { publish } = client;
  client.publish = function (channel, message) {
    if (channel.startsWith('sqlite_vacuum_queue:'))
      jobs.push(JSON.parse(message));
    return publish.call(this, channel, message);
  };

  t.teardown(() => {
    client.publish = publish;
  });

  await getDatabase(sqlite, alias, session);
  await pWaitFor(() => jobs.length > 0, { timeout: ms('10s') });
  t.is(jobs.length, 1);
  t.is(jobs[0].session.user.alias_id, alias.id);

  // a second open within the hour does not queue it again
  await getDatabase(sqlite, alias, session);
  t.is(jobs.length, 1);

  // the sqlite-worker job converts it in place
  await vacuum(jobs[0]);
  const db = await openDatabaseHandle(dbFilePath, session);
  t.teardown(() => db.open && db.close());
  t.is(db.pragma('auto_vacuum', { simple: true }), 1);
  t.is(db.pragma('integrity_check', { simple: true }), 'ok');
});

//
// FETCH CHANGEDSINCE (CONDSTORE/QRESYNC clients on every sync) finds the
// changed messages in the (mailbox, uid, modseq) index instead of reading
// every row of the mailbox, and APPEND and STORE no longer update indexes on
// the compressed flags and labels, which are never queried in SQL.
//
test('mailbox indexes serve CHANGEDSINCE and skip flags and labels', async (t) => {
  const { sqlite, alias, session } = t.context;
  const db = await getDatabase(sqlite, alias, session);
  const getIndexes = () =>
    new Set(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'Messages'"
        )
        .pluck()
        .all()
    );
  // (built in the background after the mailbox is opened)
  await pWaitFor(() => getIndexes().has('Messages_mailbox_uid_modseq'), {
    timeout: ms('10s')
  });

  const indexes = getIndexes();
  t.false(indexes.has('Messages_mailbox_uid'));
  t.false(indexes.has('Messages_flags'));
  t.false(indexes.has('Messages_labels'));

  const plan = db
    .prepare(
      'EXPLAIN QUERY PLAN SELECT "_id", "uid", "modseq" FROM "Messages" WHERE "mailbox" = ? AND "modseq" > ? ORDER BY "uid"'
    )
    .all('mailbox', 1)
    .map((row) => row.detail)
    .join('\n');
  t.regex(plan, /USING (COVERING )?INDEX Messages_mailbox_uid_modseq /);
  t.notRegex(plan, /TEMP B-TREE/);
});

// (building it reads every message, which blocks for seconds on a large one)
test('a mailbox with the (mailbox, uid) index keeps it', async (t) => {
  const { sqlite, alias, session, client } = t.context;
  let db = await getDatabase(sqlite, alias, session);
  const getIndexes = () =>
    new Set(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'Messages'"
        )
        .pluck()
        .all()
    );
  await pWaitFor(() => getIndexes().has('Messages_mailbox_uid_modseq'), {
    timeout: ms('10s')
  });

  // (a mailbox as it was before)
  db.exec('DROP INDEX "Messages_mailbox_uid_modseq"');
  db.exec(
    'CREATE INDEX "Messages_mailbox_uid" ON "Messages" ("mailbox", "uid")'
  );
  db.exec('CREATE INDEX "Messages_flags" ON "Messages" ("flags")');

  // opened again once its migration is due
  sqlite.databaseMap.release(alias.id, db);
  await pWaitFor(() => sqlite.databaseMap.evictAndClose(alias.id), {
    timeout: ms('10s')
  });
  await client.del(`migrate_check:${alias.id}`);
  delete session.db;
  db = await getDatabase(sqlite, alias, session);
  t.teardown(() => sqlite.databaseMap.release(alias.id, db));
  await pWaitFor(() => !getIndexes().has('Messages_flags'), {
    timeout: ms('10s')
  });

  const indexes = getIndexes();
  t.true(indexes.has('Messages_mailbox_uid'));
  t.false(indexes.has('Messages_mailbox_uid_modseq'));
});

const onAppendPromise = pify(onAppend, { multiArgs: true });

function spamMessage(t) {
  const { alias, domain } = t.context;
  return Buffer.from(
    [
      'From: someone@example.com',
      `To: ${alias.name}@${domain.name}`,
      'Subject: buy now',
      'Message-ID: <spam-test@example.com>',
      '',
      'spam',
      ''
    ].join('\r\n')
  );
}

test('a new mailbox has one spam folder, named Spam', async (t) => {
  const list = await t.context.imapFlow.list();
  const paths = list.map((box) => box.path).sort();
  t.deepEqual(paths, [
    'Archive',
    'Drafts',
    'INBOX',
    'Sent Mail',
    'Spam',
    'Trash'
  ]);
  const spam = list.find((box) => box.path === 'Spam');
  t.is(spam.specialUse, '\\Junk');
});

test('mail delivered to "Junk" is stored in the Spam folder', async (t) => {
  // (e.g. a Sieve script with `fileinto "Junk"` on a mailbox without Junk)
  await t.context.imapFlow.list();
  await onAppendPromise.call(
    t.context.imap,
    'Junk',
    [],
    new Date(),
    spamMessage(t),
    { ...t.context.session, checkForExisting: true }
  );

  const spam = await Mailboxes.findOne(t.context.imap, t.context.session, {
    path: 'Spam'
  });
  const messages = await Messages.find(t.context.imap, t.context.session, {
    mailbox: spam._id
  });
  t.is(messages.length, 1);
  t.true(messages[0].junk);

  const junk = await Mailboxes.findOne(t.context.imap, t.context.session, {
    path: 'Junk'
  });
  t.falsy(junk);
});

//
// The UID of a message is taken before it is stored: stored seconds later, it
// would be below one that clients have seen by then
//
test('an append that meets a lock is not stored later under an old UID', async (t) => {
  const { sqlite, alias } = t.context;
  const session = { ...t.context.session };
  const db = await getDatabase(sqlite, alias, session);
  const { prepare } = db;
  let locked = 0;
  db.prepare = function (sql) {
    if (locked === 0 && /^insert into "?messages"?\s/i.test(sql)) {
      locked++;
      throw new SqliteError('database is locked', 'SQLITE_BUSY');
    }

    return prepare.call(this, sql);
  };

  t.teardown(() => {
    db.prepare = prepare;
  });
  const append = () =>
    onAppendPromise.call(sqlite, 'INBOX', [], new Date(), spamMessage(t), {
      ...session,
      db
    });

  const [err] = await append().catch((err) => err);
  t.is(err?.code, 'SQLITE_BUSY');
  t.is(locked, 1);
  const [, response] = await append();
  const uids = db.prepare('select uid from Messages').pluck().all();
  t.deepEqual(uids, [response.uid]);
});

test('an IMAP client cannot append to a "Junk" folder that does not exist', async (t) => {
  await t.context.imapFlow.list();
  const err = await t.throwsAsync(
    t.context.imapFlow.append('Junk', spamMessage(t), [], new Date())
  );
  t.regex(
    String(err.serverResponseCode || err.response?.code || err),
    /trycreate/i
  );
});

//
// A client that enables UTF8=ACCEPT (imapflow does) sends the name of a
// folder as UTF-8. APPEND read it one character per byte, did not find the
// folder and answered NO [TRYCREATE].
//
test('an IMAP client can append to a folder named in UTF-8', async (t) => {
  const { path } = await t.context.imapFlow.mailboxCreate(
    'Envoy\u00E9s \u4E2D\u6587'
  );
  const appended = await t.context.imapFlow.append(
    path,
    Buffer.from(
      [
        'From: sender@example.com',
        'To: recipient@example.com',
        'Subject: test',
        '',
        'test',
        ''
      ].join('\r\n')
    ),
    [],
    new Date()
  );
  t.truthy(appended.uid);

  const mailbox = await Mailboxes.findOne(t.context.imap, t.context.session, {
    path
  });
  const messages = await Messages.find(t.context.imap, t.context.session, {
    mailbox: mailbox._id
  });
  t.is(messages.length, 1);
});

// (NIL as the name threw in the server, outside any handler, and the client
// got no answer)
test('an IMAP client that appends to NIL gets an answer', async (t) => {
  const err = await t.throwsAsync(
    t.context.imapFlow.exec('APPEND', [
      null,
      { type: 'LITERAL', value: Buffer.from('test') }
    ])
  );
  t.regex(String(err.responseText || err.response || err), /mailbox argument/i);
  await t.notThrowsAsync(t.context.imapFlow.noop());
});

test('mail delivered to "junk" goes to an existing Junk folder in any case', async (t) => {
  // (older mailboxes have both Spam and Junk)
  await t.context.imapFlow.mailboxCreate('Junk');
  await onAppendPromise.call(
    t.context.imap,
    'junk',
    [],
    new Date(),
    spamMessage(t),
    { ...t.context.session, checkForExisting: true }
  );

  const junk = await Mailboxes.findOne(t.context.imap, t.context.session, {
    path: 'Junk'
  });
  const messages = await Messages.find(t.context.imap, t.context.session, {
    mailbox: junk._id
  });
  t.is(messages.length, 1);
});

test('onSearch answers as many keys that each read the whole mailbox as a client sends', async (t) => {
  const { imapFlow } = t.context;
  await imapFlow.mailboxOpen('INBOX');
  // (the keywords read once for all of them)
  const keywords = [];
  for (let i = 0; i < 32; i++)
    keywords.push(
      { type: 'ATOM', value: i % 2 ? 'UNKEYWORD' : 'KEYWORD' },
      { type: 'ATOM', value: `k${i}` }
    );
  const answered = await imapFlow.exec('SEARCH', keywords);
  t.is(answered.response.command, 'OK');
  answered.next();
  // (nor are the values searched for keys, however they are named: 32 keys)
  const values = [];
  for (let i = 0; i < 16; i++)
    values.push(
      { type: 'ATOM', value: 'SUBJECT' },
      { type: 'STRING', value: ['to', 'from', 'text', 'body'][i % 4] },
      { type: 'ATOM', value: 'HEADER' },
      { type: 'ATOM', value: 'cc' },
      { type: 'STRING', value: 'subject' }
    );
  const searched = await imapFlow.exec('SEARCH', values);
  t.is(searched.response.command, 'OK');
  searched.next();
});

test('onFetch refuses an item asked for many times, and more of a message than twice over', async (t) => {
  const { imapFlow } = t.context;
  await imapFlow.mailboxOpen('INBOX');
  // a message of parts that each hold the next, the last one a long text
  const depth = 5;
  const lines = ['From: a@example.com', 'Subject: s', 'MIME-Version: 1.0'];
  for (let i = 1; i <= depth; i++)
    lines.push(
      `Content-Type: multipart/mixed; boundary="b${i}"`,
      '',
      `--b${i}`
    );
  lines.push('Content-Type: text/plain', '');
  for (let i = 0; i < 8000; i++) lines.push('x'.repeat(74));
  for (let i = depth; i >= 1; i--) lines.push(`--b${i}--`);
  const raw = Buffer.from(lines.join('\r\n') + '\r\n');
  await imapFlow.append('INBOX', raw);

  const atom = (value, extra = {}) => ({ type: 'ATOM', value, ...extra });
  const section = (path, extra = {}) =>
    atom('BODY.PEEK', { section: path ? [atom(path)] : [], ...extra });
  const fetch = (items) =>
    imapFlow.exec('FETCH', [{ type: 'SEQUENCE', value: '1' }, items]);
  const fetched = async (items) => {
    const res = await fetch(items);
    t.is(res.response.command, 'OK');
    res.next();
  };

  // (as a client asks: the message, or each of its parts with its header,
  // of which a message can have many)
  await fetched([
    atom('UID'),
    atom('FLAGS'),
    atom('RFC822.SIZE'),
    section('HEADER'),
    section('TEXT', { partial: [0, 100] }),
    section('')
  ]);
  await fetched([
    section('HEADER'),
    ...Array.from({ length: 200 }, (_, i) => [
      section(`${i + 1}.MIME`),
      section(String(i + 1))
    ]).flat()
  ]);

  const fields = (name) =>
    atom('BODY.PEEK', {
      section: [atom('HEADER.FIELDS'), [atom('SUBJECT'), atom(name)]]
    });
  await fetched(Array.from({ length: 8 }, (_, i) => fields(`X-${i}`)));

  // one item many times (each a little different, or its part number
  // written another way), more items than any message has parts, and more
  // lists of header fields than a client asks for
  for (const items of [
    Array.from({ length: 5 }, (_, i) =>
      section('', { partial: [i, 1_000_000] })
    ),
    Array.from({ length: 5 }, () => atom('flags')),
    Array.from({ length: 5 }, (_, i) => section(`${'0'.repeat(i)}1.1`)),
    Array.from({ length: 1025 }, (_, i) => section(String(i + 1))),
    Array.from({ length: 9 }, (_, i) => fields(`X-${i}`))
  ]) {
    const err = await t.throwsAsync(fetch(items));
    t.is(err.responseText, 'Too many fetch items');
  }

  // parts that hold each other: a few of them are less than the message
  // twice over, and all of them are it seven times
  const nested = ['', 'TEXT', '1', '1.1', '1.1.1', '1.1.1.1', '1.1.1.1.1'];
  const refused = async (items) => {
    const err = await t.throwsAsync(fetch(items));
    t.is(err.response.attributes[0].section[0].value, 'LIMIT');
  };

  await fetched(nested.slice(0, 3).map((path) => section(path)));
  await refused(nested.map((path) => section(path)));
  // (a byte of a section counts as the section: it is read whole for it)
  await refused(
    nested.slice(0, 4).map((path) => section(path, { partial: [0, 1] }))
  );

  // (and the session goes on)
  await fetched([section('')]);
});

//
// The bytes of a FETCH were counted when it ended, and only if it ended
// well: one that failed at its last message had sent the others for free.
//
test('onFetch counts what it sent before it ended in an error', async (t) => {
  const { imapFlow } = t.context;
  await imapFlow.mailboxOpen('INBOX');
  const message = (lines) =>
    Buffer.from(
      [
        'From: a@example.com',
        'Subject: s',
        '',
        ...Array.from({ length: lines }, () => 'x'.repeat(74))
      ].join('\r\n') + '\r\n'
    );
  // (each is sent four times over, which the last one is too large for)
  for (let i = 0; i < 7; i++) await imapFlow.append('INBOX', message(6000));
  await imapFlow.append('INBOX', message(12_500));

  const usage = async () => {
    const { hourlyUsed } = await getBandwidthUsage(t.context.client, {
      userId: t.context.user.id,
      service: 'imap_download'
    });
    return hourlyUsed;
  };

  t.is(await usage(), 0);
  const err = await t.throwsAsync(
    imapFlow.exec('FETCH', [
      { type: 'SEQUENCE', value: '1:*' },
      Array.from({ length: 4 }, () => ({
        type: 'ATOM',
        value: 'BODY.PEEK',
        section: []
      }))
    ])
  );
  t.is(err.response.attributes[0].section[0].value, 'LIMIT');
  await pWaitFor(async () => (await usage()) >= 10 * 1024 * 1024, {
    timeout: ms('10s')
  });
  t.pass();
});

// (four messages: from pat or sam, about quince or plum)
async function appendFruit(t) {
  const { imapFlow } = t.context;
  await imapFlow.mailboxCreate('fruit');
  for (const [from, subject] of [
    ['pat', 'quince'],
    ['pat', 'plum'],
    ['sam', 'quince'],
    ['sam', 'plum']
  ])
    await imapFlow.append(
      'fruit',
      Buffer.from(
        [
          `Date: ${new Date().toISOString()}`,
          'MIME-Version: 1.0',
          `From: ${from}@example.com`,
          'To: someone@example.com',
          `Subject: ${subject}`,
          'Content-Type: text/plain; charset=UTF-8',
          '',
          'test'
        ].join('\r\n')
      ),
      subject === 'plum' ? ['\\Seen'] : []
    );
  await imapFlow.mailboxOpen('fruit');
}

test('onSearch negates a group of keys as one', async (t) => {
  await appendFruit(t);
  const { imap, session } = t.context;
  const mailbox = await Mailboxes.findOne(imap, session, { path: 'fruit' });
  const search = async (query) => {
    const { uidList } = await pify(imap.server.onSearch)(
      mailbox._id,
      { query, terms: [], isUid: true },
      { ...session, selected: { uidList: [1, 2, 3, 4] } }
    );
    return uidList.sort((a, b) => a - b);
  };

  const pat = { key: 'header', header: 'from', value: 'pat' };
  const quince = { key: 'header', header: 'subject', value: 'quince' };
  const seen = { key: 'flag', value: '\\Seen', exists: true };
  const not = (value) => ({ key: 'not', value });
  const or = (...value) => ({ key: 'or', value });

  t.deepEqual(await search([not([pat, quince])]), [2, 3, 4]);
  t.deepEqual(await search([not([pat, seen])]), [1, 3, 4]);
  t.deepEqual(await search([not(not([pat, quince]))]), [1]);
  t.deepEqual(await search([not([pat])]), [3, 4]);
  t.deepEqual(await search([not(or(pat, quince))]), [4]);
  // (neither about quince from pat, nor one that is seen)
  t.deepEqual(await search([not(or([pat, quince], seen))]), [3]);
  t.deepEqual(await search([not([pat, quince]), quince]), [3]);
});

test('SEARCH keeps keys in parentheses together', async (t) => {
  await appendFruit(t);
  const atoms = (list) =>
    list.map((value) =>
      Array.isArray(value) ? atoms(value) : { type: 'ATOM', value }
    );
  const search = async (...keys) => {
    const uids = [];
    const res = await t.context.imapFlow.exec('UID SEARCH', atoms(keys), {
      untagged: {
        async SEARCH(untagged) {
          for (const { value } of untagged.attributes || [])
            uids.push(Number(value));
        }
      }
    });
    res.next();
    return uids.sort((a, b) => a - b);
  };

  const both = ['FROM', 'pat', 'SUBJECT', 'quince'];
  t.deepEqual(await search('NOT', both), [2, 3, 4]);
  t.deepEqual(await search('OR', both, 'SUBJECT', 'plum'), [1, 2, 4]);
  t.deepEqual(await search('OR', 'SUBJECT', 'plum', both), [1, 2, 4]);
  t.deepEqual(await search('NOT', ['OR', both, 'SEEN']), [3]);
  // (at the top level they are keys like any other)
  t.deepEqual(await search(both), [1]);
  t.deepEqual(await search(both, 'SEEN'), []);
  await t.throwsAsync(search('FROM', ['pat']));
});

test('onSearch refuses more keys that each read the whole mailbox, however few terms in all', async (t) => {
  const { imapFlow } = t.context;
  await imapFlow.mailboxOpen('INBOX');
  const scans = [];
  for (let i = 0; i < 33; i++)
    scans.push(
      { type: 'ATOM', value: ['FROM', 'SUBJECT', 'TEXT'][i % 3] },
      { type: 'ATOM', value: `k${i}` }
    );
  const err = await t.throwsAsync(imapFlow.exec('SEARCH', scans));
  t.is(err.responseText, 'Too many search terms');
  // (and the flags read as keywords are: \Answered and \Recent)
  const flags = [];
  for (let i = 0; i < 33; i++)
    flags.push({
      type: 'ATOM',
      value: ['ANSWERED', 'UNANSWERED', 'RECENT', 'NEW', 'OLD'][i % 5]
    });
  const flagged = await t.throwsAsync(imapFlow.exec('SEARCH', flags));
  t.is(flagged.responseText, 'Too many search terms');
});

test('onSearch of a large mailbox lets other requests run meanwhile, with the same results', async (t) => {
  t.timeout(ms('5m'));
  const { imapFlow, sqlite, alias } = t.context;
  await imapFlow.mailboxCreate('pages');
  await imapFlow.mailboxCreate('elsewhere');

  // 250 messages (read 100 at a time): every 7th has the word in its body
  // and every 11th in its subject; and between them messages of another
  // mailbox with both
  const build = (i, word, subject) =>
    Buffer.from(
      [
        `Date: ${new Date().toISOString()}`,
        'MIME-Version: 1.0',
        'From: pat@example.com',
        'To: someone@example.com',
        `Subject: ${subject ? 'quince' : 'message'} ${i}`,
        'Content-Type: text/plain; charset=UTF-8',
        '',
        word ? 'a pineapple' : 'nothing'
      ].join('\r\n')
    );
  const withWord = [];
  const withSubject = [];
  for (let i = 1; i <= 250; i++) {
    if (i % 7 === 0) withWord.push(i);
    if (i % 11 === 0) withSubject.push(i);
    await imapFlow.append('pages', build(i, i % 7 === 0, i % 11 === 0));
    if (i % 50 === 0) await imapFlow.append('elsewhere', build(i, true, true));
  }

  await imapFlow.mailboxOpen('pages');
  const search = async (query) => {
    const seq = await imapFlow.search(query);
    return seq.sort((a, b) => a - b);
  };

  const all = Array.from({ length: 250 }, (_, i) => i + 1);
  const without = (list) => all.filter((i) => !list.includes(i));

  t.deepEqual(await search({ body: 'pineapple' }), withWord);
  t.deepEqual(await search({ text: 'pineapple' }), withWord);
  t.deepEqual(await search({ not: { body: 'pineapple' } }), without(withWord));
  t.deepEqual(await search({ header: { subject: 'quince' } }), withSubject);
  t.deepEqual(
    await search({ not: { header: { subject: 'quince' } } }),
    without(withSubject)
  );
  t.deepEqual(
    await search({ body: 'pineapple', header: { subject: 'quince' } }),
    [77, 154, 231]
  );

  //
  // The mailbox many times over (copies of its rows, 64,000 messages): a
  // search that reads them all must not hold the process for the time it
  // takes, during which every other mailbox on it waits
  //
  const db = sqlite.databaseMap.get(alias.id);
  const columns = db
    .pragma('table_info(Messages)')
    .map((column) => column.name)
    .filter((name) => name !== '_id' && name !== 'uid');
  const list = columns.map((name) => `"${name}"`).join(', ');
  for (let copy = 1; copy < 256; copy++)
    db.prepare(
      `insert into Messages ("_id", "uid", ${list}) select "_id" || '-' || $copy, "uid" + $copy * 1000, ${list} from Messages where "_id" not like '%-%';`
    ).run({ copy });

  const delay = monitorEventLoopDelay({ resolution: 1 });
  const started = Date.now();
  delay.enable();
  const answered = await imapFlow.exec('SEARCH', [
    { type: 'ATOM', value: 'BODY' },
    { type: 'STRING', value: 'pineapple' },
    { type: 'ATOM', value: 'HEADER' },
    { type: 'ATOM', value: 'subject' },
    { type: 'STRING', value: 'quince' }
  ]);
  delay.disable();
  const elapsed = Date.now() - started;
  t.is(answered.response.command, 'OK');
  answered.next();
  const longest = delay.max / 1e6;
  t.true(longest < elapsed / 4, `held for ${longest} ms of ${elapsed} ms`);

  // (and all of the matches are found, more than one statement reads)
  await imapFlow.mailboxClose();
  await imapFlow.mailboxOpen('pages');
  const found = await imapFlow.search({ body: 'pineapple' }, { uid: true });
  t.is(found.length, withWord.length * 256);
  t.is(new Set(found).size, found.length);
  const seen = await imapFlow.search(
    { body: 'pineapple', seen: false, header: { subject: 'quince' } },
    { uid: true }
  );
  t.is(seen.length, 3 * 256);
});

//
// Requests of one mailbox run at the same time (webmail moves several
// messages at once), and each has read the mailbox before any of them
// changed it
//
test('messages moved or copied at the same time each get a UID of their own', async (t) => {
  const { sqlite, session, alias, imapFlow } = t.context;
  for (let i = 0; i < 5; i++)
    await imapFlow.append('INBOX', Buffer.from(`Subject: ${i}\r\n\r\nhi`));

  const db = await getDatabase(sqlite, alias, { ...session });
  const inbox = db
    .prepare(`select _id from Mailboxes where path = 'INBOX'`)
    .pluck()
    .get();
  const run = async (fn, prefix) => {
    let resume;
    let waiting = 0;
    const resumed = new Promise((resolve) => {
      resume = resolve;
    });
    const instance = Object.create(sqlite, {
      refreshSession: {
        async value() {
          if (++waiting === 5) resume();
          await resumed;
        }
      }
    });
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((uid) =>
        pify(fn).call(
          instance,
          ...prefix,
          inbox,
          { destination: 'Trash', messages: [uid] },
          { ...session, db }
        )
      )
    );
    t.deepEqual(results, [true, true, true, true, true]);
  };

  await run(onCopy, [{}]);
  await run(onMove, []);
  const { _id, uidNext } = db
    .prepare(`select _id, uidNext from Mailboxes where path = 'Trash'`)
    .get();
  t.is(uidNext, 11);
  t.deepEqual(
    db
      .prepare('select uid from Messages where mailbox = ? order by uid')
      .pluck()
      .all(_id),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  );
});

test('a folder with as many keywords as it can hold still takes flags', async (t) => {
  const { imapFlow } = t.context;
  await imapFlow.append('INBOX', Buffer.from('Subject: x\r\n\r\nhi'));
  await imapFlow.mailboxOpen('INBOX');
  const keywords = Array.from({ length: 95 }, (_, i) => `keyword${i}`);
  t.true(await imapFlow.messageFlagsAdd('1', keywords));
  t.false(await imapFlow.messageFlagsAdd('1', ['keyword95']));
  t.true(await imapFlow.messageFlagsAdd('1', ['\\Seen']));
  t.true(await imapFlow.messageFlagsAdd('1', ['\\Deleted', 'keyword1']));
  const { flags } = await imapFlow.fetchOne('1', { flags: true });
  t.true(flags.has('\\Seen'));
  t.true(flags.has('\\Deleted'));
  t.false(flags.has('keyword95'));
});

test('onSearch > BODY and TEXT outside of ASCII, and NOT of a UID that is gone', async (t) => {
  const { imapFlow, imap } = t.context;
  for (const body of ['un café', 'un the', 'привет'])
    await imapFlow.append(
      'INBOX',
      Buffer.from(
        `Subject: x\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${body}`
      ),
      body === 'un the' ? ['\\Seen'] : []
    );
  await imapFlow.mailboxOpen('INBOX');
  const search = async (query) => {
    const uids = await imapFlow.search(query, { uid: true });
    return uids.sort((a, b) => a - b);
  };

  t.deepEqual(await search({ body: 'café' }), [1]);
  t.deepEqual(await search({ text: 'привет' }), [3]);
  t.deepEqual(await search({ not: { body: 'café' } }), [2, 3]);

  // (as ISO-8859-1, one byte for the "é")
  for (const key of ['BODY', 'TEXT']) {
    const uids = [];
    const searched = await imapFlow.exec(
      'UID SEARCH',
      [
        { type: 'ATOM', value: 'CHARSET' },
        { type: 'ATOM', value: 'ISO-8859-1' },
        { type: 'ATOM', value: key },
        { type: 'LITERAL', value: Buffer.from('café', 'latin1') }
      ],
      {
        untagged: {
          async SEARCH(untagged) {
            for (const { value } of untagged.attributes || [])
              uids.push(Number(value));
          }
        }
      }
    );
    searched.next();
    t.deepEqual(uids, [1], `${key}`);
  }

  t.deepEqual(await search({ uid: '999' }), []);
  t.deepEqual(await search({ not: { uid: '999' } }), [1, 2, 3]);
  t.deepEqual(await search({ or: [{ uid: '999' }, { seen: false }] }), [1, 3]);
  t.deepEqual(await search({ uid: '999', seen: false }), []);

  //
  // the SQLite server is not sent the UID of every message of the folder
  // for the commands that do not read it
  //
  const { request } = imap.wsp;
  const lists = {};
  imap.wsp.request = function (data, ...args) {
    lists[data.action] = data.session?.selected?.uidList;
    return request.call(this, data, ...args);
  };

  t.teardown(() => {
    imap.wsp.request = request;
  });
  t.deepEqual(await search({ uid: '1:*' }), [1, 2, 3]);
  t.truthy(await imapFlow.messageMove('1', 'Trash', { uid: true }));
  t.true(await imapFlow.messageDelete('2', { uid: true }));
  t.deepEqual(lists.search, { length: 3 });
  t.true('move' in lists);
  t.is(lists.move, undefined);
  t.true('expunge' in lists);
  t.is(lists.expunge, undefined);
  t.is(imapFlow.mailbox.exists, 1);
});

//
// A message is purged from Trash by the time it has been there, not by its
// age
//
test('an old message moved to Trash stays there for its retention', async (t) => {
  const { sqlite, session, alias, client, imapFlow } = t.context;
  for (const subject of ['moved', 'copied', 'expired', 'full'])
    await imapFlow.append(
      'INBOX',
      Buffer.from(`Subject: ${subject}\r\n\r\nhi`)
    );
  const db = await getDatabase(sqlite, alias, { ...session });
  db.prepare('update Messages set created_at = ?').run(
    dayjs().subtract(1, 'year').toDate().toISOString()
  );
  await imapFlow.mailboxOpen('INBOX');
  await imapFlow.messageCopy('2', 'Trash', { uid: true });
  await imapFlow.messageMove('1,3:4', 'Trash', { uid: true });

  const trash = db
    .prepare(`select _id from Mailboxes where path = 'Trash'`)
    .pluck()
    .get();
  const getSubjects = () =>
    db
      .prepare('select subject from Messages where mailbox = ? order by uid')
      .pluck()
      .all(trash);
  // as if moved there `days` ago (`rdate` is 30 days after that)
  const movedAgo = (subject, days) =>
    db
      .prepare(
        'update Messages set rdate = ? where mailbox = ? and subject = ?'
      )
      .run(
        dayjs()
          .add(30 - days, 'days')
          .toDate()
          .toISOString(),
        trash,
        subject
      );
  const purge = async () => {
    await client.del(`trash_check:${alias.id}`);
    await getDatabase(sqlite, alias, { ...session });
  };

  movedAgo('expired', 31);
  movedAgo('full', 20);
  await purge();
  await pWaitFor(() => !getSubjects().includes('expired'), {
    timeout: ms('30s')
  });
  t.deepEqual(getSubjects(), ['copied', 'moved', 'full']);

  // a mailbox that is 50% full keeps them for 15 days
  const maxQuota = await Domains.getMaxQuota(alias.domain, alias.id);
  await Aliases.findByIdAndUpdate(alias._id, {
    $set: { storage_used: Math.round(maxQuota / 2) }
  });
  await purge();
  await pWaitFor(() => !getSubjects().includes('full'), {
    timeout: ms('30s')
  });
  t.deepEqual(getSubjects(), ['copied', 'moved']);
});

test('a sieve vacation reply that could not be queued is sent for the next message', async (t) => {
  const { queue } = Emails;
  const sent = [];
  Emails.queue = async ({ info }) => {
    sent.push(info.envelope.to);
    if (sent.length === 1) throw new Error('Queue failed');
    return {};
  };

  t.teardown(() => {
    Emails.queue = queue;
  });
  const { alias, domain, user, wsp } = t.context;
  const address = `${alias.name}@${domain.name}`;
  await SieveScripts.create({
    alias: alias._id,
    user: user._id,
    domain: domain._id,
    name: randomUUID(),
    content: 'require "vacation";\nvacation "I am away.";',
    is_active: true
  });
  for (const expected of [1, 2, 2]) {
    await wsp.request(
      {
        action: 'tmp',
        aliases: [{ address, id: alias.id }],
        remoteAddress: IP_ADDRESS,
        sender: 'sender@example.com',
        canAutoReply: true,
        autoReplyTo: 'sender@example.com',
        date: new Date().toISOString(),
        raw: Buffer.from(
          `Message-ID: <${randomUUID()}@example.com>\r\nFrom: sender@example.com\r\nTo: ${address}\r\nSubject: x\r\n\r\nhi`
        )
      },
      0
    );
    t.is(sent.length, expected);
  }
});
