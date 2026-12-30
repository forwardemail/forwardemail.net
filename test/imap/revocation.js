/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// An open IMAP session only re-checks its alias once a day, so disabling or
// deleting the alias, or banning its owner, has to close the session right
// away. PGP and S/MIME changes reach open sessions of that alias only.
//

const fs = require('node:fs');

const Axe = require('axe');
const dayjs = require('dayjs-with-plugins');
const ip = require('ip');
const ms = require('ms');
const pWaitFor = require('p-wait-for');
const test = require('ava');
const { ImapFlow } = require('imapflow');

const utils = require('../utils');
const SQLite = require('../../sqlite-server');
const IMAP = require('../../imap-server');

const Aliases = require('#models/aliases');
const Mailboxes = require('#models/mailboxes');
const Users = require('#models/users');
const config = require('#config');
const createWebSocketAsPromised = require('#helpers/create-websocket-as-promised');
const getDatabase = require('#helpers/get-database');
const getPathToDatabase = require('#helpers/get-path-to-database');
const { encrypt } = require('#helpers/encrypt-decrypt');
const { useRevocationClient } = require('#helpers/credential-revocation');

// dynamically import get-port
let getPort;
import('get-port').then((obj) => {
  getPort = obj.default;
});

const logger = new Axe({ silent: true });
const IP_ADDRESS = ip.address();
const tls = { rejectUnauthorized: false };

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);

test.beforeEach(async (t) => {
  await utils.setupFactories(t);
  await utils.setupRedisClient(t);
  // (model changes revoke through this client, as the servers' own do)
  useRevocationClient(t.context.client);
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  const sqlitePort = await getPort();
  const sqlite = new SQLite({
    client: t.context.client,
    subscriber: t.context.subscriber
  });
  t.context.sqlite = sqlite;
  await sqlite.listen(sqlitePort);
  const wsp = createWebSocketAsPromised({ port: sqlitePort });
  await wsp.open();
  t.context.wsp = wsp;
  const imap = new IMAP(
    { client: t.context.client, subscriber: t.context.subscriber, wsp },
    false
  );
  t.context.server = await imap.listen(port);
  t.context.imap = imap;
  t.context.port = port;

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
  await imap.resolver.options.cache.mset(map);
  t.context.domainName = domain.name;

  // the alias whose sessions are tested, and another one that is left alone
  const login = async () => {
    const alias = await t.context.aliasFactory
      .withState({
        user: user._id,
        domain: domain._id,
        recipients: [user.email],
        has_imap: true
      })
      .create();
    const pass = await alias.createToken();
    await alias.save();
    const imapFlow = new ImapFlow({
      host: IP_ADDRESS,
      port,
      secure: false,
      logger,
      tls,
      auth: { user: `${alias.name}@${domain.name}`, pass }
    });
    imapFlow.on('error', () => {});
    await imapFlow.connect();
    // (a command, so the alias was checked and the check is cached)
    await imapFlow.status('INBOX', { messages: true });
    t.true(Boolean(await t.context.client.get(`refresh_check:${alias.id}`)));
    const closed = new Promise((resolve) => {
      imapFlow.once('close', resolve);
    });
    return { alias, imapFlow, closed };
  };

  t.context.target = await login();
  t.context.bystander = await login();
});

test.afterEach.always(async (t) => {
  for (const { imapFlow } of [t.context.target, t.context.bystander]) {
    try {
      imapFlow?.close();
    } catch {}
  }

  for (const it of [t.context.imap, t.context.wsp, t.context.sqlite]) {
    try {
      await it?.close();
    } catch {}
  }
});

async function assertClosed(t) {
  const { target, bystander } = t.context;
  await Promise.race([
    target.closed,
    new Promise((resolve, reject) => {
      setTimeout(() => reject(new Error('session was not closed')), ms('10s'));
    })
  ]);
  t.pass();
  t.falsy(await t.context.client.get(`refresh_check:${target.alias.id}`));
  // the other alias's session is still usable
  const status = await bystander.imapFlow.status('INBOX', { messages: true });
  t.is(status.messages, 0);
}

test('disabling the alias closes its open sessions', async (t) => {
  const alias = await Aliases.findById(t.context.target.alias._id);
  alias.is_enabled = false;
  await alias.save();
  await assertClosed(t);
});

test('turning IMAP off closes its open sessions', async (t) => {
  const alias = await Aliases.findById(t.context.target.alias._id);
  alias.has_imap = false;
  await alias.save();
  await assertClosed(t);
});

//
// An alias without IMAP signs in to an empty INBOX that is never stored (see
// helpers/imap/index.js); once IMAP is turned on, its sessions are closed and
// the next sign in opens the mailbox and creates its default folders.
//
test('turning IMAP on closes the empty INBOX and the next sign in creates the mailbox', async (t) => {
  const { user, domain } = t.context.target.alias;
  const alias = await t.context.aliasFactory
    .withState({
      user,
      domain,
      recipients: [t.context.user.email],
      has_imap: false
    })
    .create();
  const pass = await alias.createToken();
  await alias.save();
  const username = `${alias.name}@${t.context.domainName}`;
  const connect = async () => {
    const imapFlow = new ImapFlow({
      host: IP_ADDRESS,
      port: t.context.port,
      secure: false,
      logger,
      tls,
      auth: { user: username, pass }
    });
    imapFlow.on('error', () => {});
    await imapFlow.connect();
    return imapFlow;
  };

  const paths = async (imapFlow) => {
    const list = await imapFlow.list();
    return list.map((mailbox) => mailbox.path).sort();
  };

  let imapFlow = await connect();
  t.teardown(() => imapFlow.close());
  t.deepEqual(await paths(imapFlow), ['INBOX']);
  t.false(fs.existsSync(getPathToDatabase(alias)));
  const closed = new Promise((resolve) => {
    imapFlow.once('close', resolve);
  });

  alias.has_imap = true;
  await alias.save();
  await Promise.race([
    closed,
    new Promise((resolve, reject) => {
      setTimeout(() => reject(new Error('session was not closed')), ms('10s'));
    })
  ]);

  imapFlow = await connect();
  t.deepEqual(await paths(imapFlow), [
    'Archive',
    'Drafts',
    'INBOX',
    'Sent Mail',
    'Spam',
    'Trash'
  ]);
  t.true(fs.existsSync(getPathToDatabase(alias)));
});

//
// The default folders of a new mailbox. Setting them up can break off part
// way (the mailbox is busy, a server restarts), and a mailbox was then left
// with INBOX alone for good: the check was recorded as done, and the next one
// took the mailbox for one whose owner had deleted the other folders.
//
const DEFAULT_FOLDERS = [
  'Archive',
  'Drafts',
  'INBOX',
  'Sent Mail',
  'Spam',
  'Trash'
];

async function newMailbox(t) {
  const { user, domain } = t.context.target.alias;
  const alias = await t.context.aliasFactory
    .withState({
      user,
      domain,
      recipients: [t.context.user.email],
      has_imap: true
    })
    .create();
  const pass = await alias.createToken();
  await alias.save();
  const connect = async () => {
    const imapFlow = new ImapFlow({
      host: IP_ADDRESS,
      port: t.context.port,
      secure: false,
      logger,
      tls,
      auth: { user: `${alias.name}@${t.context.domainName}`, pass }
    });
    imapFlow.on('error', () => {});
    await imapFlow.connect();
    t.teardown(() => imapFlow.close());
    return imapFlow;
  };

  const paths = async (imapFlow) => {
    const list = await imapFlow.list();
    return list.map((mailbox) => mailbox.path).sort();
  };

  return { alias, pass, connect, paths };
}

// Every folder but INBOX fails to be stored, while `failing` is set
function breakFolderSetup(t) {
  const { create } = Mailboxes;
  const state = { failing: true, failed: 0 };
  Mailboxes.create = function (doc, ...args) {
    if (state.failing && doc?.path && doc.path !== 'INBOX') {
      state.failed++;
      const err = new Error('database is locked');
      err.code = 'SQLITE_BUSY';
      return Promise.reject(err);
    }

    return create.call(this, doc, ...args);
  };

  t.teardown(() => {
    Mailboxes.create = create;
  });
  return state;
}

test('default folders that could not be set up are set up at the next sign in', async (t) => {
  const { connect, paths } = await newMailbox(t);
  const state = breakFolderSetup(t);
  const first = await connect();
  await first.list().catch(() => {});
  t.true(state.failed > 0);
  first.close();

  state.failing = false;
  const second = await connect();
  t.deepEqual(await paths(second), DEFAULT_FOLDERS);
});

test('a mailbox that was left with INBOX alone gets its default folders when its folders are listed', async (t) => {
  const { alias, pass, connect, paths } = await newMailbox(t);
  const first = await connect();
  t.deepEqual(await paths(first), DEFAULT_FOLDERS);
  first.close();

  // As it was left: INBOX alone, and the check recorded as done
  const session = {
    remoteAddress: IP_ADDRESS,
    user: {
      id: alias.id,
      username: `${alias.name}@${t.context.domainName}`,
      alias_id: alias.id,
      alias_name: alias.name,
      domain_id: String(alias.domain),
      domain_name: t.context.domainName,
      password: encrypt(pass),
      storage_location: alias.storage_location,
      locale: 'en',
      owner_full_email: `${alias.name}@${t.context.domainName}`
    }
  };
  await getDatabase(
    t.context.imap,
    { id: alias.id, storage_location: alias.storage_location },
    session
  );
  for (const path of DEFAULT_FOLDERS) {
    if (path !== 'INBOX')
      await Mailboxes.deleteOne(t.context.imap, session, { path });
  }

  t.true(Boolean(await t.context.client.get(`folder_check:${alias.id}`)));

  const second = await connect();
  t.deepEqual(await paths(second), DEFAULT_FOLDERS);
  // (and a folder its owner deleted later stays deleted)
  await second.mailboxDelete('Archive');
  const left = DEFAULT_FOLDERS.filter((path) => path !== 'Archive');
  t.deepEqual(await paths(second), left);
  second.close();
  const third = await connect();
  t.deepEqual(await paths(third), left);
});

test('deleting the alias closes its open sessions', async (t) => {
  await Aliases.findByIdAndRemove(t.context.target.alias._id);
  await assertClosed(t);
});

test("banning the alias's owner closes its sessions", async (t) => {
  // (the bystander is moved to another owner first)
  const other = await t.context.userFactory.create();
  await Aliases.updateOne(
    { _id: t.context.bystander.alias._id },
    { $set: { user: other._id } }
  );
  // (moving an alias revokes it, so the bystander is not checked here)
  await t.context.bystander.closed;
  const user = await Users.findById(t.context.user._id);
  user[config.userFields.isBanned] = true;
  await user.save();
  await Promise.race([
    t.context.target.closed,
    new Promise((resolve, reject) => {
      setTimeout(() => reject(new Error('session was not closed')), ms('10s'));
    })
  ]);
  t.falsy(
    await t.context.client.get(`refresh_check:${t.context.target.alias.id}`)
  );
});

test('PGP and S/MIME changes reach open sessions of that alias only', async (t) => {
  const { target, bystander, imap, client } = t.context;
  await Aliases.updateOne(
    { _id: target.alias._id },
    { $set: { has_pgp: true, public_key: 'key', has_smime: true } }
  );
  await client.publish('pgp_reload', target.alias.id);
  await client.publish('smime_reload', target.alias.id);
  const sessions = (alias) =>
    [...imap.server.connections].filter(
      (connection) => connection?.session?.user?.alias_id === alias.id
    );
  await pWaitFor(
    () =>
      sessions(target.alias).every(
        (c) =>
          c.session.user.alias_has_pgp === true &&
          c.session.user.alias_public_key === 'key' &&
          c.session.user.alias_has_smime === true
      ),
    { timeout: ms('10s') }
  );
  t.is(sessions(target.alias).length, 1);
  for (const c of sessions(bystander.alias)) {
    t.falsy(c.session.user.alias_has_pgp);
    t.falsy(c.session.user.alias_public_key);
    t.falsy(c.session.user.alias_has_smime);
  }
});
