/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// Changes made through the REST API (webmail, apps) must reach IMAP clients
// such as Thunderbird: an IMAP client in IDLE is told right away, and a client
// that resynchronizes with CONDSTORE (CHANGEDSINCE) finds the change.
//

const { Buffer } = require('node:buffer');
const { setTimeout } = require('node:timers/promises');

const Axe = require('axe');
const Database = require('better-sqlite3-multiple-ciphers');
const dayjs = require('dayjs-with-plugins');
const ip = require('ip');
const ms = require('ms');
const pWaitFor = require('p-wait-for');
const test = require('ava');
const { ImapFlow } = require('imapflow');

const utils = require('../utils');
const IMAP = require('../../imap-server');
const config = require('#config');
const createWebSocketAsPromised = require('#helpers/create-websocket-as-promised');
const Mailboxes = require('#models/mailboxes');
const Messages = require('#models/messages');
const getDatabase = require('#helpers/get-database');
const { HOURLY_LIMIT } = require('#helpers/bandwidth-limiter');
const { encrypt } = require('#helpers/encrypt-decrypt');

const IP_ADDRESS = ip.address();
const logger = new Axe({ silent: true });

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupApiServer);
test.beforeEach(utils.setupFactories);

test.beforeEach(async (t) => {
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
      resolver: t.context.resolver,
      has_smtp: true,
      ignore_mx_check: true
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
  await alias.save();

  // spoof dns records
  const map = new Map();
  map.set(
    `txt:${domain.name}`,
    t.context.resolver.spoofPacket(
      domain.name,
      'TXT',
      [`${config.paidPrefix}${domain.verification_record}`],
      true,
      ms('5m')
    )
  );
  await t.context.resolver.options.cache.mset(map);

  const username = `${alias.name}@${domain.name}`;
  t.context.username = username;
  t.context.pass = pass;
  t.context.auth = `Basic ${Buffer.from(`${username}:${pass}`).toString(
    'base64'
  )}`;

  // IMAP server on the same SQLite server and Redis as the API
  const { default: getPort } = await import('get-port');
  const wsp = createWebSocketAsPromised({
    port: t.context.sqlite.server.address().port
  });
  await wsp.open();
  t.context.imapWsp = wsp;
  const imap = new IMAP(
    { client: t.context.client, subscriber: t.context.subscriber, wsp },
    false
  );
  const port = await getPort();
  await imap.listen(port);
  t.context.imap = imap;

  // for changes made straight to the mailbox, as an older release would have
  const session = {
    remoteAddress: IP_ADDRESS,
    user: {
      id: alias.id,
      username,
      alias_id: alias.id,
      alias_name: alias.name,
      domain_id: domain.id,
      domain_name: domain.name,
      password: encrypt(pass),
      storage_location: alias.storage_location,
      alias_has_pgp: alias.has_pgp,
      alias_public_key: alias.public_key,
      locale: 'en',
      owner_full_email: username
    }
  };
  t.context.session = session;
  t.context.alias = alias;

  await wsp.request({ action: 'setup', session }, 0);

  const imapFlow = new ImapFlow({
    host: IP_ADDRESS,
    port,
    secure: false,
    logger,
    tls: { rejectUnauthorized: false },
    auth: { user: username, pass },
    // IDLE is started explicitly below
    disableAutoIdle: true
  });
  await imapFlow.connect();
  t.context.imapFlow = imapFlow;
});

test.afterEach.always(async (t) => {
  if (t.context.imapFlow) {
    try {
      await t.context.imapFlow.logout();
    } catch {}
  }

  if (t.context.imap) {
    try {
      await t.context.imap.close();
    } catch {}
  }

  if (t.context.imapWsp) {
    try {
      await t.context.imapWsp.close();
    } catch {}
  }
});

test.afterEach.always(utils.teardownApiServer);

function rfc822(subject) {
  return Buffer.from(
    [
      'From: sender@example.com',
      'To: recipient@example.com',
      `Subject: ${subject}`,
      `Message-ID: <${Date.now()}.${Math.random()}@example.com>`,
      'Date: ' + new Date().toUTCString(),
      'Content-Type: text/plain; charset=utf-8',
      '',
      `Body of ${subject}`,
      ''
    ].join('\r\n')
  );
}

// append over IMAP, then look the message up in the API by its UID
async function appendMessage(t, path, subject) {
  const { imap, imapFlow, session, alias } = t.context;
  const { uid } = await imapFlow.append(path, rfc822(subject));

  //
  // The APPEND is journaled after its response (EXISTS, for this client to
  // ignore), and the client's connection reads the journal when notified,
  // some 100 ms later.  A change made before it has read that entry comes in
  // the same batch, and imap-core drops a FETCH for a uid it sees added in
  // that batch, so the change would never be told.  The tests below make a
  // change at once, so they wait for the connection to have read it.
  //
  await getDatabase(imap, alias, session);
  const mailbox = await Mailboxes.findOne(imap, session, { path });
  let modseq;
  await pWaitFor(
    () =>
      new Promise((resolve, reject) => {
        imap.server.notifier.getUpdates(mailbox, 0, (err, updates) => {
          if (err) return reject(err);
          const entry = updates.find(
            (u) => u.command === 'EXISTS' && u.uid === uid
          );
          modseq = entry?.modseq;
          resolve(Boolean(entry));
        });
      }),
    { timeout: ms('10s') }
  );
  await pWaitFor(
    () =>
      [...imap.server.connections].every(
        (connection) =>
          !connection.selected || connection.selected.modifyIndex >= modseq
      ),
    { timeout: ms('10s') }
  );

  const res = await t.context.api
    .get(`/v1/messages?folder=${encodeURIComponent(path)}`)
    .set('Authorization', t.context.auth);
  t.is(res.status, 200);
  const message = res.body.find((m) => m.uid === uid);
  t.truthy(message, `message ${uid} is listed by the API`);
  return { uid, id: message.id };
}

// collect untagged updates the server pushes during IDLE
function collect(imapFlow, eventName) {
  const events = [];
  const listener = (data) => events.push(data);
  imapFlow.on(eventName, listener);
  return {
    events,
    stop: () => imapFlow.off(eventName, listener)
  };
}

// IDLE runs until the next command, so it is not awaited
async function startIdle(imapFlow) {
  imapFlow.idle().catch(() => {});
  await pWaitFor(() => imapFlow.idling, { timeout: ms('5s') });
}

test('flag changes through the API reach an IMAP client in IDLE', async (t) => {
  const { imapFlow } = t.context;
  const lock = await imapFlow.getMailboxLock('INBOX');
  try {
    const { uid, id } = await appendMessage(t, 'INBOX', 'mark as read');
    // untagged FETCH updates carry the sequence number, not the UID
    const { seq } = await imapFlow.fetchOne(
      String(uid),
      { uid: true },
      { uid: true }
    );
    const flags = collect(imapFlow, 'flags');
    const expunged = collect(imapFlow, 'expunge');
    await startIdle(imapFlow);

    // what webmail sends for "mark as read"
    const res = await t.context.api
      .put(`/v1/messages/${id}?lightweight=true`)
      .set('Authorization', t.context.auth)
      .send({ flags: ['\\Seen'], folder: 'INBOX' });
    t.is(res.status, 200);
    t.false(res.body.is_unread);
    // the message keeps its UID (the current folder is not a move)
    t.is(res.body.uid, uid);

    await pWaitFor(() => flags.events.some((e) => e.seq === seq), {
      timeout: ms('10s')
    }).catch(() => {});
    flags.stop();
    expunged.stop();

    const event = flags.events.find((e) => e.seq === seq);
    t.truthy(event, 'IMAP client was told about the new flags');
    t.true(event?.flags?.has('\\Seen'));
    t.is(expunged.events.length, 0);
  } finally {
    lock.release();
  }
});

test('label changes through the API reach an IMAP client in IDLE as keywords', async (t) => {
  const { imapFlow } = t.context;
  const lock = await imapFlow.getMailboxLock('INBOX');
  try {
    const { uid, id } = await appendMessage(t, 'INBOX', 'label me');
    const { seq } = await imapFlow.fetchOne(
      String(uid),
      { uid: true },
      { uid: true }
    );
    const flags = collect(imapFlow, 'flags');
    await startIdle(imapFlow);

    const res = await t.context.api
      .put(`/v1/messages/${id}?lightweight=true`)
      .set('Authorization', t.context.auth)
      .send({ labels: ['work'] });
    t.is(res.status, 200);
    t.deepEqual(res.body.labels, ['work']);

    await pWaitFor(() => flags.events.some((e) => e.seq === seq), {
      timeout: ms('10s')
    }).catch(() => {});
    flags.stop();

    const event = flags.events.find((e) => e.seq === seq);
    t.truthy(event, 'IMAP client was told about the new keyword');
    t.true(event?.flags?.has('work'));
  } finally {
    lock.release();
  }
});

test('flag changes through the API are found by a CONDSTORE resync', async (t) => {
  const { imapFlow } = t.context;
  const { uid, id } = await appendMessage(t, 'INBOX', 'condstore');

  // what a client that is not connected knows about the folder
  const { highestModseq } = await imapFlow.status('INBOX', {
    highestModseq: true
  });
  t.truthy(highestModseq);

  const res = await t.context.api
    .put(`/v1/messages/${id}`)
    .set('Authorization', t.context.auth)
    .send({ flags: ['\\Seen', '\\Flagged'] });
  t.is(res.status, 200);

  // the client comes back and asks what changed since then (the journal is
  // written right after the response, so give it a moment)
  let message;
  await pWaitFor(
    async () => {
      const lock = await imapFlow.getMailboxLock('INBOX');
      try {
        for await (const changed of imapFlow.fetch(
          '1:*',
          { uid: true, flags: true, modseq: true },
          { changedSince: highestModseq }
        )) {
          if (changed.uid === uid) message = changed;
        }
      } finally {
        lock.release();
      }

      return Boolean(message);
    },
    { interval: 100, timeout: ms('10s') }
  ).catch(() => {});

  t.truthy(message, 'CHANGEDSINCE returns the message changed by the API');
  t.true(message?.flags?.has('\\Seen'));
  t.true(message?.flags?.has('\\Flagged'));
  t.true(BigInt(message?.modseq || 0) > BigInt(highestModseq));
});

test('deleting through the API expunges it in an IMAP client in IDLE', async (t) => {
  const { imapFlow } = t.context;
  // (appended before the mailbox is opened: the server leaves out the
  //  EXPUNGE of a message whose EXISTS it has not sent yet, see
  //  `emitNotifications` in imap-core, and the EXISTS of a message this
  //  client appended to its open mailbox may still be waiting)
  await appendMessage(t, 'INBOX', 'keep');
  const { id } = await appendMessage(t, 'INBOX', 'delete me');
  const lock = await imapFlow.getMailboxLock('INBOX');
  try {
    t.is(imapFlow.mailbox.exists, 2);

    const expunged = collect(imapFlow, 'expunge');
    await startIdle(imapFlow);

    const res = await t.context.api
      .delete(`/v1/messages/${id}`)
      .set('Authorization', t.context.auth);
    t.is(res.status, 200);

    await pWaitFor(() => expunged.events.length > 0, {
      timeout: ms('10s')
    }).catch(() => {});
    expunged.stop();

    t.is(expunged.events.length, 1, 'IMAP client was told about the expunge');
    t.is(imapFlow.mailbox.exists, 1);
  } finally {
    lock.release();
  }
});

test('moving through the API (e.g. to Trash) updates an IMAP client in IDLE', async (t) => {
  const { imapFlow } = t.context;
  // (appended before the mailbox is opened, as above)
  const { id } = await appendMessage(t, 'INBOX', 'move me');
  const lock = await imapFlow.getMailboxLock('INBOX');
  try {
    t.is(imapFlow.mailbox.exists, 1);

    const expunged = collect(imapFlow, 'expunge');
    await startIdle(imapFlow);

    const res = await t.context.api
      .put(`/v1/messages/${id}`)
      .set('Authorization', t.context.auth)
      .send({ folder: 'Trash' });
    t.is(res.status, 200);
    t.is(res.body.folder_path, 'Trash');

    await pWaitFor(() => expunged.events.length > 0, {
      timeout: ms('10s')
    }).catch(() => {});
    expunged.stop();

    t.is(expunged.events.length, 1, 'IMAP client was told about the move');
    t.is(imapFlow.mailbox.exists, 0);
  } finally {
    lock.release();
  }

  const status = await imapFlow.status('Trash', { messages: true });
  t.is(status.messages, 1);
});

async function getMessage(t, id) {
  const res = await t.context.api
    .get(`/v1/messages/${id}`)
    .set('Authorization', t.context.auth);
  t.is(res.status, 200);
  return res.body;
}

async function updateMessage(t, id, body) {
  return t.context.api
    .put(`/v1/messages/${id}?lightweight=true`)
    .set('Authorization', t.context.auth)
    .send(body);
}

test('labels set through the API survive flag changes from IMAP clients', async (t) => {
  const { imapFlow } = t.context;
  const { uid, id } = await appendMessage(t, 'INBOX', 'labeled in webmail');
  const res = await updateMessage(t, id, { labels: ['work'] });
  t.is(res.status, 200);

  // Thunderbird marks it read (STORE +FLAGS)
  const lock = await imapFlow.getMailboxLock('INBOX');
  try {
    await imapFlow.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
  } finally {
    lock.release();
  }

  const message = await getMessage(t, id);
  t.false(message.is_unread);
  t.deepEqual(message.labels, ['work']);
});

test('labels removed through the API are removed for IMAP clients too', async (t) => {
  const { imapFlow } = t.context;
  const { uid, id } = await appendMessage(t, 'INBOX', 'tagged in thunderbird');
  const lock = await imapFlow.getMailboxLock('INBOX');
  try {
    // Thunderbird tags it: the keyword is stored with the flags
    await imapFlow.messageFlagsAdd(String(uid), ['work'], { uid: true });
    const tagged = await getMessage(t, id);
    t.deepEqual(tagged.labels, ['work']);

    // what webmail sends when the label is removed there
    const res = await updateMessage(t, id, {
      labels: [],
      labels_remove: ['work']
    });
    t.is(res.status, 200);
    t.deepEqual(res.body.labels, []);

    let message = await imapFlow.fetchOne(
      String(uid),
      { flags: true },
      { uid: true }
    );
    t.false(message.flags.has('work'));

    // and the next flag change from IMAP does not bring it back
    await imapFlow.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
    message = await imapFlow.fetchOne(
      String(uid),
      { flags: true },
      { uid: true }
    );
    t.false(message.flags.has('work'));
  } finally {
    lock.release();
  }

  const stored = await getMessage(t, id);
  t.deepEqual(stored.labels, []);
});

test('flags_add and flags_remove change only those flags', async (t) => {
  const { imapFlow } = t.context;
  const { uid, id } = await appendMessage(t, 'INBOX', 'changed elsewhere');

  // another client flags the message, and webmail has not seen that yet
  const lock = await imapFlow.getMailboxLock('INBOX');
  try {
    await imapFlow.messageFlagsAdd(String(uid), ['\\Flagged'], { uid: true });
  } finally {
    lock.release();
  }

  // webmail marks it read: the full list it knows about, and the change
  let res = await updateMessage(t, id, {
    flags: ['\\Seen'],
    flags_add: ['\\Seen']
  });
  t.is(res.status, 200);
  t.deepEqual(res.body.flags.sort(), ['\\Flagged', '\\Seen']);
  t.false(res.body.is_unread);

  res = await updateMessage(t, id, {
    flags: ['\\Seen'],
    flags_remove: ['\\Seen']
  });
  t.is(res.status, 200);
  t.deepEqual(res.body.flags, ['\\Flagged']);
  t.true(res.body.is_unread);
});

test('the API only stores flags IMAP clients can read', async (t) => {
  const { id } = await appendMessage(t, 'INBOX', 'flag syntax');

  for (const flags of [
    ['hello world'],
    ['(work)'],
    ['work"'],
    ['\\Recent'],
    ['\\Important'],
    ['x'.repeat(256)],
    Array.from({ length: 101 }, (_, i) => `k${i}`),
    [42]
  ]) {
    const res = await updateMessage(t, id, { flags });
    t.is(res.status, 400, `flags ${JSON.stringify(flags).slice(0, 40)}`);
  }

  for (const body of [{ flags_add: ['a b'] }, { flags_remove: ['\\Recent'] }]) {
    const res = await updateMessage(t, id, body);
    t.is(res.status, 400, `body ${JSON.stringify(body)}`);
  }

  // system flags are case-insensitive and stored the way IMAP writes them
  const res = await updateMessage(t, id, { flags: ['\\seen', '$Forwarded'] });
  t.is(res.status, 200);
  t.deepEqual(res.body.flags, ['\\Seen', '$Forwarded']);

  // a new message goes through the same check
  const created = await t.context.api
    .post('/v1/messages')
    .set('Authorization', t.context.auth)
    .send({
      to: ['recipient@example.com'],
      subject: 'draft',
      text: 'draft',
      folder: 'INBOX',
      flags: ['bad flag']
    });
  t.is(created.status, 400);
});

test('an imported message keeps its bytes and when it was received', async (t) => {
  // An 8-bit body in Latin-1, not valid UTF-8: sent as base64 it is not
  // damaged on its way as JSON text.
  const raw = Buffer.concat([
    Buffer.from(
      'From: Ann <ann@example.com>\r\nTo: bob@example.com\r\nSubject: imported\r\nMessage-ID: <imported-1@example.com>\r\nX-Mailer: Test Mailer 1.0\r\nDate: Mon, 01 Jan 2024 12:00:00 +0000\r\nContent-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: 8bit\r\n\r\nCaf'
    ),
    Buffer.from([0xe9, 0x0d, 0x0a])
  ]);
  const receivedAt = '2024-01-01T12:00:05.000Z';
  const created = await t.context.api
    .post('/v1/messages')
    .set('Authorization', t.context.auth)
    .send({
      folder: 'Imported',
      raw: raw.toString('base64'),
      raw_encoding: 'base64',
      received_at: receivedAt,
      flags: ['\\Seen']
    });
  t.is(created.status, 200);

  const { imapFlow } = t.context;
  const lock = await imapFlow.getMailboxLock('Imported');
  try {
    const message = await imapFlow.fetchOne(
      '*',
      { source: true, internalDate: true, flags: true },
      { uid: false }
    );
    t.true(message.source.equals(raw));
    t.is(message.internalDate.toISOString(), receivedAt);
    t.true(message.flags.has('\\Seen'));
  } finally {
    lock.release();
  }

  // Any header can be listed, as a column of a message list.
  const listed = await t.context.api
    .get(
      '/v1/messages?folder=Imported&lightweight=true&header_fields=X-Mailer,from,bad%20name,constructor,__proto__'
    )
    .set('Authorization', t.context.auth);
  t.is(listed.status, 200);
  t.deepEqual(listed.body[0].header_fields, {
    'x-mailer': 'Test Mailer 1.0',
    from: 'Ann <ann@example.com>'
  });

  // And it is read back byte for byte for a backup.
  const read = await t.context.api
    .get(`/v1/messages/${created.body.id}?eml=true`)
    .set('Authorization', t.context.auth)
    .buffer(true)
    .parse((res, fn) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => fn(null, Buffer.concat(chunks)));
    });
  t.is(read.status, 200);
  t.true(read.body.equals(raw));

  // The same message again is not saved twice in that folder...
  const again = await t.context.api
    .post('/v1/messages')
    .set('Authorization', t.context.auth)
    .send({
      folder: 'Imported',
      raw: raw.toString('base64'),
      raw_encoding: 'base64'
    });
  t.is(again.status, 200);
  t.true(again.body.existing);
  t.is(again.body.id, created.body.id);
  // ...but is in another folder.
  const elsewhere = await t.context.api
    .post('/v1/messages')
    .set('Authorization', t.context.auth)
    .send({
      folder: 'Imported 2',
      raw: raw.toString('base64'),
      raw_encoding: 'base64'
    });
  t.is(elsewhere.status, 200);
  t.falsy(elsewhere.body.existing);
  t.not(elsewhere.body.id, created.body.id);

  // Anything else is refused before a folder is made for it.
  for (const body of [
    { raw: 'not base64 at all', raw_encoding: 'hex' },
    // (text, a wrapped line or nothing at all is not base64)
    { raw: 'not base64 at all', raw_encoding: 'base64' },
    { raw: `${raw.toString('base64')}\r\n`, raw_encoding: 'base64' },
    { raw: '====', raw_encoding: 'base64' },
    { raw: raw.toString('base64'), raw_encoding: 'base64', received_at: 5 },
    {
      raw: raw.toString('base64'),
      raw_encoding: 'base64',
      received_at: 'soon'
    },
    {
      raw: raw.toString('base64'),
      raw_encoding: 'base64',
      received_at: new Date(Date.now() + 7 * 864e5).toISOString()
    }
  ]) {
    const res = await t.context.api
      .post('/v1/messages')
      .set('Authorization', t.context.auth)
      .send({ folder: 'Imported', ...body });
    t.is(res.status, 400, `body ${JSON.stringify(body).slice(0, 60)}`);
  }
});

test('a message sent again is not added twice to its folder', async (t) => {
  const raw = Buffer.from(
    'From: Ann <ann@example.com>\r\nTo: bob@example.com\r\nSubject: Coffee\r\nMessage-ID: <utf8-1@example.com>\r\nDate: Mon, 01 Jan 2024 12:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\nCaf\u00E9 \u2615\r\n'
  );
  const send = (body) =>
    t.context.api
      .post('/v1/messages?raw=false&nodemailer=false')
      .set('Authorization', t.context.auth)
      .send({ folder: 'Text', raw: raw.toString(), ...body });

  const created = await send({});
  t.is(created.status, 200);
  // (asked for no source: the answer is only what the message is)
  t.is(created.body.raw, undefined);
  t.falsy(created.body.existing);

  // The same message sent again is the one already there.
  const again = await send({});
  t.is(again.status, 200);
  t.true(again.body.existing);
  t.is(again.body.id, created.body.id);

  // Another message with the same Message-ID is not.
  const other = await send({
    raw: raw.toString().replace('Subject: Coffee', 'Subject: Re: Coffee')
  });
  t.is(other.status, 200);
  t.falsy(other.body.existing);
  t.not(other.body.id, created.body.id);

  // With no Message-ID of their own, two messages with the same header
  // fields and another body are two messages (and each is saved once).
  const bare = raw.toString().replace(/^Message-ID: .*\r\n/m, '');
  const alert = await send({ raw: bare });
  const another = await send({ raw: `${bare}More.\r\n` });
  const alertAgain = await send({ raw: bare });
  t.is(another.status, 200);
  t.falsy(alert.body.existing);
  t.falsy(another.body.existing);
  t.not(another.body.id, alert.body.id);
  t.true(alertAgain.body.existing);
  t.is(alertAgain.body.id, alert.body.id);
});

test('INBOX is matched in any case, as over IMAP', async (t) => {
  const { uid, id } = await appendMessage(t, 'INBOX', 'inbox case');

  const res = await updateMessage(t, id, {
    flags: ['\\Seen'],
    folder: 'inbox'
  });
  t.is(res.status, 200);
  t.is(res.body.folder_path, 'INBOX');
  // not a move: the message keeps its UID
  t.is(res.body.uid, uid);

  const list = await t.context.api
    .get('/v1/messages?folder=inbox')
    .set('Authorization', t.context.auth);
  t.is(list.status, 200);
  t.true(list.body.some((m) => m.id === id));

  const folders = await t.context.api
    .get('/v1/folders')
    .set('Authorization', t.context.auth);
  t.is(folders.status, 200);
  t.is(folders.body.filter((f) => f.path.toUpperCase() === 'INBOX').length, 1);
});

test('API requests are not counted or limited as CalDAV traffic', async (t) => {
  // the CalDAV hourly bandwidth limit is used up
  const now = new Date();
  const day = now.toISOString().split('T')[0];
  const hour = `${day}T${String(now.getUTCHours()).padStart(2, '0')}`;
  const key = `bw_${config.env}:caldav:h:${hour}:${t.context.alias.user}`;
  await t.context.client.set(key, String(HOURLY_LIMIT + 1));

  const res = await t.context.api
    .get('/v1/folders')
    .set('Authorization', t.context.auth);
  t.is(res.status, 200);
  await setTimeout(100);
  t.is(await t.context.client.get(key), String(HOURLY_LIMIT + 1));
});

test('renaming a folder without a new name is a bad request', async (t) => {
  const created = await t.context.api
    .post('/v1/folders')
    .set('Authorization', t.context.auth)
    .send({ path: 'Projects' });
  t.is(created.status, 200);

  const res = await t.context.api
    .put(`/v1/folders/${created.body.id}`)
    .set('Authorization', t.context.auth)
    .send({});
  t.is(res.status, 400);
});

test('deleting a folder through the API closes it for an IMAP client that has it open', async (t) => {
  const { imapFlow } = t.context;
  const created = await t.context.api
    .post('/v1/folders')
    .set('Authorization', t.context.auth)
    .send({ path: 'Old Projects' });
  t.is(created.status, 200);

  await imapFlow.mailboxOpen('Old Projects');
  let closed = false;
  imapFlow.on('close', () => {
    closed = true;
  });

  const res = await t.context.api
    .delete(`/v1/folders/${created.body.id}`)
    .set('Authorization', t.context.auth);
  t.is(res.status, 200);

  // the server says BYE instead of leaving the client in a folder that is gone
  await pWaitFor(() => closed, { timeout: ms('10s') }).catch(() => {});
  t.true(closed, 'IMAP client was told the open folder was deleted');
});

test('listed messages have their labels, and true or false for booleans', async (t) => {
  const { id } = await appendMessage(t, 'INBOX', 'listed labels');
  const res = await updateMessage(t, id, { labels: ['work'] });
  t.is(res.status, 200);

  const list = await t.context.api
    .get('/v1/messages?folder=INBOX&lightweight=true')
    .set('Authorization', t.context.auth);
  t.is(list.status, 200);
  const message = list.body.find((m) => m.id === id);
  // not the stored bytes ({ "type": "Buffer", ... })
  t.deepEqual(message.labels, ['work']);
  for (const key of [
    'is_junk',
    'is_copied',
    'is_searchable',
    'is_expired',
    'has_attachment'
  ]) {
    t.is(typeof message[key], 'boolean', `${key} is a boolean`);
  }
});

test('labels_add and labels_remove change only those labels', async (t) => {
  const { imapFlow } = t.context;
  const { uid, id } = await appendMessage(t, 'INBOX', 'tagged twice');
  const lock = await imapFlow.getMailboxLock('INBOX');
  try {
    // Thunderbird tags it, and webmail has not seen that yet
    await imapFlow.messageFlagsAdd(String(uid), ['urgent'], { uid: true });

    // webmail adds a label: the whole list it knows about, and the change
    let res = await updateMessage(t, id, {
      labels: ['work'],
      labels_add: ['work']
    });
    t.is(res.status, 200);
    t.deepEqual(res.body.labels.sort(), ['urgent', 'work']);

    res = await updateMessage(t, id, {
      labels: ['work'],
      labels_remove: ['urgent']
    });
    t.is(res.status, 200);
    t.deepEqual(res.body.labels, ['work']);

    // removed for IMAP clients as well
    const message = await imapFlow.fetchOne(
      String(uid),
      { flags: true },
      { uid: true }
    );
    t.false(message.flags.has('urgent'));
    t.true(message.flags.has('work'));
  } finally {
    lock.release();
  }
});

test('a whole list of labels leaves the keywords IMAP clients set alone', async (t) => {
  const { imapFlow } = t.context;
  const { uid, id } = await appendMessage(t, 'INBOX', 'forwarded');
  const lock = await imapFlow.getMailboxLock('INBOX');
  try {
    // Thunderbird forwards it and tags it
    await imapFlow.messageFlagsAdd(String(uid), ['$Forwarded', 'work'], {
      uid: true
    });

    // an older webmail sends the labels it shows, which leave out
    // $Forwarded (and can be out of date)
    const res = await updateMessage(t, id, { labels: [] });
    t.is(res.status, 200);
    t.deepEqual(res.body.labels, []);

    const message = await imapFlow.fetchOne(
      String(uid),
      { flags: true },
      { uid: true }
    );
    t.true(message.flags.has('$Forwarded'));
    t.true(message.flags.has('work'));
  } finally {
    lock.release();
  }
});

test('a label is never shown to IMAP clients as a system flag', async (t) => {
  const { imapFlow } = t.context;
  const { uid, id } = await appendMessage(t, 'INBOX', 'not deleted');
  const res = await updateMessage(t, id, { labels: ['\\Deleted'] });
  t.is(res.status, 200);

  const lock = await imapFlow.getMailboxLock('INBOX');
  try {
    const message = await imapFlow.fetchOne(
      String(uid),
      { flags: true },
      { uid: true }
    );
    t.false([...message.flags].some((flag) => /^\\deleted$/i.test(flag)));
  } finally {
    lock.release();
  }
});

test('the whole list of flags is ignored, and not checked, when changes are named', async (t) => {
  const { id } = await appendMessage(t, 'INBOX', 'stale list');

  // a list from a client that is out of date, next to the change
  let res = await updateMessage(t, id, {
    flags: ['flag the server no longer has'],
    flags_add: ['\\Seen']
  });
  t.is(res.status, 200);
  t.deepEqual(res.body.flags, ['\\Seen']);

  // an empty list of changes is no change, so the whole list is used
  res = await updateMessage(t, id, {
    flags: ['\\Flagged'],
    flags_add: [],
    flags_remove: []
  });
  t.is(res.status, 200);
  t.deepEqual(res.body.flags, ['\\Flagged']);
});

test('a flag IMAP cannot read, stored before flags were checked, does not block changes', async (t) => {
  const { imap, session, alias } = t.context;
  const { id } = await appendMessage(t, 'INBOX', 'old flag');

  // an older release stored any string
  await getDatabase(imap, alias, session);
  await Messages.findOneAndUpdate(
    imap,
    session,
    { _id: id },
    { $set: { flags: ['old flag'] } }
  );

  // an older webmail sends it back with its change, and it is kept
  let res = await updateMessage(t, id, { flags: ['old flag', '\\Seen'] });
  t.is(res.status, 200);
  t.deepEqual(res.body.flags, ['old flag', '\\Seen']);

  // and it can be removed on its own
  res = await updateMessage(t, id, { flags_remove: ['old flag'] });
  t.is(res.status, 200);
  t.deepEqual(res.body.flags, ['\\Seen']);
});

test('a message that is refused leaves no new folder behind', async (t) => {
  const res = await t.context.api
    .post('/v1/messages')
    .set('Authorization', t.context.auth)
    .send({
      to: ['recipient@example.com'],
      subject: 'refused',
      text: 'refused',
      folder: 'Refused',
      flags: ['bad flag']
    });
  t.is(res.status, 400);

  const paths = await listFolderPaths(t);
  t.false(paths.includes('Refused'));
});

async function createFolder(t, path) {
  const res = await t.context.api
    .post('/v1/folders')
    .set('Authorization', t.context.auth)
    .send({ path });
  t.is(res.status, 200, `${path} is created`);
  return res.body;
}

async function renameFolder(t, id, path) {
  return t.context.api
    .put(`/v1/folders/${encodeURIComponent(id)}`)
    .set('Authorization', t.context.auth)
    .send({ path });
}

async function listFolderPaths(t) {
  const res = await t.context.api
    .get('/v1/folders?limit=100')
    .set('Authorization', t.context.auth);
  t.is(res.status, 200);
  return res.body.map((folder) => folder.path);
}

test('renaming a folder renames the folders in it (RFC 3501)', async (t) => {
  const { imapFlow } = t.context;
  const work = await createFolder(t, 'Work');
  await createFolder(t, 'Work/Clients');
  await createFolder(t, 'Work/Clients/Acme');
  await createFolder(t, 'Workshop');
  await imapFlow.append('Work/Clients/Acme', rfc822('in a subfolder'));

  // what webmail sends when a folder is renamed
  const res = await renameFolder(t, work.id, 'Jobs');
  t.is(res.status, 200);
  t.is(res.body.path, 'Jobs');

  let paths = await listFolderPaths(t);
  for (const path of [
    'Jobs',
    'Jobs/Clients',
    'Jobs/Clients/Acme',
    'Workshop'
  ]) {
    t.true(paths.includes(path), `${path} is listed`);
  }

  t.false(paths.some((path) => path === 'Work' || path.startsWith('Work/')));

  // and over IMAP, as Thunderbird renames a folder
  await imapFlow.mailboxRename('Jobs', 'Projects');
  paths = await listFolderPaths(t);
  t.true(paths.includes('Projects/Clients/Acme'));
  t.false(paths.some((path) => path.startsWith('Jobs')));

  const status = await imapFlow.status('Projects/Clients/Acme', {
    messages: true
  });
  t.is(status.messages, 1);
});

test('renaming a folder onto another or into itself is a bad request', async (t) => {
  const alpha = await createFolder(t, 'Alpha');
  await createFolder(t, 'Beta');

  let res = await renameFolder(t, alpha.id, 'Beta');
  t.is(res.status, 400);

  res = await renameFolder(t, alpha.id, 'Alpha/Old');
  t.is(res.status, 400);

  const paths = await listFolderPaths(t);
  t.true(paths.includes('Alpha'));
  t.true(paths.includes('Beta'));
  t.false(paths.includes('Alpha/Old'));
});

test('INBOX cannot be deleted or renamed through the API, as over IMAP', async (t) => {
  const { id } = await appendMessage(t, 'INBOX', 'stays in INBOX');

  let res = await t.context.api
    .delete('/v1/folders/INBOX')
    .set('Authorization', t.context.auth);
  t.is(res.status, 400);

  res = await renameFolder(t, 'inbox', 'Old Inbox');
  t.is(res.status, 400);

  const message = await getMessage(t, id);
  t.is(message.folder_path, 'INBOX');
});

test('folder paths are checked and matched as over IMAP', async (t) => {
  // there is one INBOX, in any case
  let res = await t.context.api
    .post('/v1/folders')
    .set('Authorization', t.context.auth)
    .send({ path: 'inbox' });
  t.is(res.status, 400);

  res = await t.context.api
    .get('/v1/folders/inbox')
    .set('Authorization', t.context.auth);
  t.is(res.status, 200);
  t.is(res.body.path, 'INBOX');

  // slashes around a path are dropped
  const receipts = await createFolder(t, '/Receipts/');
  t.is(receipts.path, 'Receipts');

  // and an empty name is refused
  for (const path of ['/', 'a//b', '//x']) {
    res = await t.context.api
      .post('/v1/folders')
      .set('Authorization', t.context.auth)
      .send({ path });
    t.is(res.status, 400, `${path} is refused`);
  }

  const paths = await listFolderPaths(t);
  t.is(paths.filter((path) => path.toUpperCase() === 'INBOX').length, 1);
  t.false(paths.some((path) => path.includes('//') || path.startsWith('/')));
});

test('creating a folder creates the folders above it (RFC 3501)', async (t) => {
  const { imapFlow } = t.context;

  // through the API, and over IMAP
  await createFolder(t, 'Projects/2026');
  await imapFlow.mailboxCreate(['Clients', 'Acme']);

  const paths = await listFolderPaths(t);
  for (const path of ['Projects', 'Projects/2026', 'Clients', 'Clients/Acme']) {
    t.true(paths.includes(path), `${path} is listed`);
  }
});

test('a folder stored with another case of INBOX is still found by its path', async (t) => {
  const { imap, session, alias } = t.context;

  // created through the API before paths were normalized
  await getDatabase(imap, alias, session);
  await Mailboxes.create({ instance: imap, session, path: 'Inbox/Receipts' });

  let res = await t.context.api
    .get(`/v1/folders/${encodeURIComponent('Inbox/Receipts')}`)
    .set('Authorization', t.context.auth);
  t.is(res.status, 200);
  t.is(res.body.path, 'Inbox/Receipts');

  const { id } = await appendMessage(t, 'INBOX', 'receipt');
  res = await updateMessage(t, id, { folder: 'Inbox/Receipts' });
  t.is(res.status, 200);
  t.is(res.body.folder_path, 'Inbox/Receipts');

  res = await t.context.api
    .get(`/v1/messages?folder=${encodeURIComponent('Inbox/Receipts')}`)
    .set('Authorization', t.context.auth);
  t.is(res.status, 200);
  t.true(res.body.some((m) => m.id === id));
});

//
// WebSocket and push clients (webmail, the apps) learn about a change made
// through the API from one event per real change: nothing when the flags and
// labels stay the same, the full IMAP flags (keywords included) when they do
// change, and the labels of a new message once they are saved.
//
test('flag and label changes through the API are published once, and only when something changed', async (t) => {
  const { alias } = t.context;
  const { uid, id } = await appendMessage(t, 'INBOX', 'mark as read');
  const inbox = await t.context.api
    .get('/v1/folders/INBOX')
    .set('Authorization', t.context.auth);

  // mark as read
  let capture = utils.captureNotifications(t.context.client, alias.id);
  let res = await updateMessage(t, id, {
    flags: ['\\Seen'],
    folder: 'INBOX'
  });
  t.is(res.status, 200);
  await pWaitFor(() => capture.events.length > 0, {
    timeout: ms('10s')
  }).catch(() => {});
  await setTimeout(500);
  capture.stop();
  t.deepEqual(
    capture.events.map((e) => e.event),
    ['flagsUpdated']
  );
  t.like(capture.events[0], {
    mailbox: inbox.body.id,
    path: 'INBOX',
    action: 'set',
    flags: ['\\Seen'],
    uids: [uid]
  });

  // the same again (another device, or a retry) changes nothing
  capture = utils.captureNotifications(t.context.client, alias.id);
  res = await updateMessage(t, id, { flags: ['\\Seen'], folder: 'INBOX' });
  t.is(res.status, 200);
  res = await updateMessage(t, id, { flags_add: ['\\Seen'] });
  t.is(res.status, 200);
  await setTimeout(1000);
  capture.stop();
  t.deepEqual(capture.events, []);

  // a label is a keyword for IMAP clients, so the flags change as well
  capture = utils.captureNotifications(t.context.client, alias.id);
  res = await updateMessage(t, id, { labels_add: ['work'], folder: 'INBOX' });
  t.is(res.status, 200);
  await pWaitFor(() => capture.events.length >= 2, {
    timeout: ms('10s')
  }).catch(() => {});
  await setTimeout(500);
  capture.stop();
  t.deepEqual(capture.events.map((e) => e.event).sort(), [
    'flagsUpdated',
    'labelsUpdated'
  ]);
  t.deepEqual(capture.of('flagsUpdated')[0].flags.sort(), ['\\Seen', 'work']);
  t.like(capture.of('labelsUpdated')[0], {
    path: 'INBOX',
    action: 'set',
    labels: ['work'],
    uids: [uid]
  });

  // without the folder in the request the event names the mailbox by id only
  capture = utils.captureNotifications(t.context.client, alias.id);
  res = await updateMessage(t, id, { labels_remove: ['work'] });
  t.is(res.status, 200);
  await pWaitFor(() => capture.of('labelsUpdated').length > 0, {
    timeout: ms('10s')
  }).catch(() => {});
  capture.stop();
  const removed = capture.of('labelsUpdated');
  t.is(removed.length, 1);
  t.like(removed[0], { mailbox: inbox.body.id, labels: [], uids: [uid] });
  t.false('path' in removed[0]);
});

test('labels of a message created through the API are published', async (t) => {
  const { alias } = t.context;
  const capture = utils.captureNotifications(t.context.client, alias.id);
  const res = await t.context.api
    .post('/v1/messages')
    .set('Authorization', t.context.auth)
    .send({
      to: [{ address: 'recipient@example.com' }],
      subject: 'labeled draft',
      text: 'body',
      folder: 'INBOX',
      labels: ['work']
    });
  t.is(res.status, 200);
  await pWaitFor(() => capture.of('labelsUpdated').length > 0, {
    timeout: ms('10s')
  }).catch(() => {});
  await setTimeout(500);
  capture.stop();

  t.is(capture.of('newMessage').length, 1);
  const labels = capture.of('labelsUpdated');
  t.is(labels.length, 1);
  t.like(labels[0], {
    path: 'INBOX',
    action: 'set',
    labels: ['work'],
    uids: [res.body.uid]
  });
});

test('labels given to a new message keep the labels its keywords give it', async (t) => {
  const res = await t.context.api
    .post('/v1/messages')
    .set('Authorization', t.context.auth)
    .send({
      to: [{ address: 'recipient@example.com' }],
      subject: 'keyword and label',
      text: 'body',
      folder: 'INBOX',
      flags: ['receipts'],
      labels: ['work']
    });
  t.is(res.status, 200);
  t.deepEqual([...res.body.labels].sort(), ['receipts', 'work']);
});

test('labels given to a new message are kept when its keywords reach the label limit', async (t) => {
  const keywords = Array.from({ length: 10 }, (_, i) => `keyword${i}`);
  const res = await t.context.api
    .post('/v1/messages')
    .set('Authorization', t.context.auth)
    .send({
      to: [{ address: 'recipient@example.com' }],
      subject: 'many keywords',
      text: 'body',
      folder: 'INBOX',
      flags: keywords,
      labels: ['work']
    });
  t.is(res.status, 200, `${res.text}`);
  t.is(res.body.labels.length, 10);
  t.true(res.body.labels.includes('work'));
});

test('moving to "Junk" uses the Spam folder when there is no Junk folder', async (t) => {
  const { imap, session, alias } = t.context;
  const { id } = await appendMessage(t, 'INBOX', 'spam via api');

  const res = await updateMessage(t, id, { folder: 'Junk' });
  t.is(res.status, 200);
  t.is(res.body.folder_path, 'Spam');

  // no second spam folder was created
  await getDatabase(imap, alias, session);
  t.falsy(await Mailboxes.findOne(imap, session, { path: 'Junk' }));

  const list = await t.context.api
    .get('/v1/messages?folder=Junk')
    .set('Authorization', t.context.auth);
  t.is(list.status, 200);
  t.true(list.body.some((m) => m.id === id));
});

test('moving to "Junk" uses an existing Junk folder', async (t) => {
  const { imap, session, alias } = t.context;
  await getDatabase(imap, alias, session);
  await Mailboxes.create({ instance: imap, session, path: 'Junk' });

  const { id } = await appendMessage(t, 'INBOX', 'old junk folder');
  const res = await updateMessage(t, id, { folder: 'Junk' });
  t.is(res.status, 200);
  t.is(res.body.folder_path, 'Junk');
});

// the messages of a folder changed since a MODSEQ, as webmail asks for them
async function listSince(t, path, modseq) {
  const res = await t.context.api
    .get(
      `/v1/messages?folder=${encodeURIComponent(
        path
      )}&since_modseq=${modseq}&lightweight=true`
    )
    .set('Authorization', t.context.auth);
  t.is(res.status, 200);
  return res.body;
}

async function highestListedModseq(t, path) {
  const res = await t.context.api
    .get(`/v1/messages?folder=${encodeURIComponent(path)}&lightweight=true`)
    .set('Authorization', t.context.auth);
  t.is(res.status, 200);
  return Math.max(0, ...res.body.map((m) => m.modseq));
}

test('since_modseq lists only what changed or arrived since then, oldest change first', async (t) => {
  const first = await appendMessage(t, 'INBOX', 'untouched');
  const read = await appendMessage(t, 'INBOX', 'read in webmail');
  const flagged = await appendMessage(t, 'INBOX', 'flagged in Thunderbird');
  const since = await highestListedModseq(t, 'INBOX');

  // read through the API (the journal entry raises the MODSEQ right after
  // the response)
  const res = await t.context.api
    .put(`/v1/messages/${read.id}`)
    .set('Authorization', t.context.auth)
    .send({ flags: ['\\Seen'], folder: 'INBOX' });
  t.is(res.status, 200);
  await pWaitFor(
    async () => {
      const list = await listSince(t, 'INBOX', since);
      return list.some((m) => m.id === read.id);
    },
    { interval: 100, timeout: ms('10s') }
  );

  // flagged over IMAP, and a new message arrives
  const lock = await t.context.imapFlow.getMailboxLock('INBOX');
  try {
    await t.context.imapFlow.messageFlagsAdd(
      String(flagged.uid),
      ['\\Flagged'],
      {
        uid: true
      }
    );
  } finally {
    lock.release();
  }

  const arrived = await appendMessage(t, 'INBOX', 'new mail');

  const changed = await listSince(t, 'INBOX', since);
  t.deepEqual(
    changed.map((m) => m.id),
    [read.id, flagged.id, arrived.id]
  );
  t.false(changed.some((m) => m.id === first.id));
  t.true(changed.every((m) => m.modseq > since));
  t.false(changed[0].is_unread);
  t.true(changed[1].is_flagged);

  // nothing changed since the highest of those
  t.deepEqual(await listSince(t, 'INBOX', changed.at(-1).modseq), []);
});

test('since_modseq lists a message moved into the folder', async (t) => {
  const moved = await appendMessage(t, 'INBOX', 'archive me');
  // Archive (created for every alias) has a MODSEQ before the move
  await appendMessage(t, 'Archive', 'already archived');
  const since = await highestListedModseq(t, 'Archive');

  const res = await t.context.api
    .put(`/v1/messages/${moved.id}`)
    .set('Authorization', t.context.auth)
    .send({ folder: 'Archive' });
  t.is(res.status, 200);

  const changed = await listSince(t, 'Archive', since);
  t.deepEqual(
    changed.map((m) => m.subject),
    ['archive me']
  );
});

// the statements on MODSEQ the SQLite server prepares while `fn` runs, with
// how SQLite runs each
async function recordStatements(t, fn) {
  const { prepare } = Database.prototype;
  const statements = [];
  Database.prototype.prepare = function (sql, ...args) {
    if (/\bmodseq"? >/.test(sql)) statements.push(sql);
    return prepare.call(this, sql, ...args);
  };

  try {
    await fn();
  } finally {
    Database.prototype.prepare = prepare;
  }

  const { sqlite, alias, session } = t.context;
  const db = await getDatabase(sqlite, alias, session);
  return statements.map((sql) => ({
    sql,
    plan: db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all({ p1: 'x', p2: 'x' })
      .map((row) => row.detail)
      .join(' | ')
  }));
}

//
// `modseq` is stored after the message bodies.  The list looked the folder
// up by its index on "mailbox" and read every message of it to compare the
// MODSEQ: 1-2s on a large folder, on the event loop of the SQLite server,
// for each page webmail synced.
//
const BY_FOLDER = /USING INDEX Messages_mailbox_uid_modseq\b/;
const READS_FOLDER = /INDEX Messages_mailbox\b/;

// the probe that decides, then the list statements
function splitProbe(t, statements) {
  const [probe, ...lists] = statements;
  // (a read the client retries if the connection drops, as it does the list)
  t.regex(probe.sql, /^\s*select\s.*\bwith f as materialized\b/is);
  // (from indexes alone)
  t.notRegex(probe.plan, /USING INDEX|SCAN Messages\b/);
  return lists;
}

test('since_modseq reads the changed messages of the folder, not the whole folder', async (t) => {
  const archived = [];
  for (let i = 0; i < 3; i++)
    archived.push(await appendMessage(t, 'Archive', `archived ${i}`));
  const archiveSince = await highestListedModseq(t, 'Archive');
  const archivedLater = await appendMessage(t, 'Archive', 'archived later');
  const messages = [];
  for (let i = 0; i < 6; i++)
    messages.push(await appendMessage(t, 'INBOX', `message ${i}`));
  const since = await highestListedModseq(t, 'INBOX');
  const arrived = await appendMessage(t, 'INBOX', 'new mail');

  // a folder with changes, and one whose changes are older than another's
  for (const [path, from, expected] of [
    ['INBOX', since, [arrived.id]],
    ['Archive', archiveSince, [archivedLater.id]]
  ]) {
    let changed;
    const statements = await recordStatements(t, async () => {
      changed = await listSince(t, path, from);
    });
    t.deepEqual(
      changed.map((m) => m.id),
      expected
    );
    const lists = splitProbe(t, statements);
    t.true(lists.length > 0);
    for (const { plan } of lists) {
      t.regex(plan, BY_FOLDER);
      t.notRegex(plan, READS_FOLDER);
    }
  }

  // filtered by more than MODSEQ (e.g. IDs a search found, or unread), by
  // the indexes SQLite chooses for them, as before
  for (const filter of ['subject=new%20mail', 'is_unread=true']) {
    let res;
    const filtered = await recordStatements(t, async () => {
      res = await t.context.api
        .get(`/v1/messages?folder=INBOX&since_modseq=${since}&${filter}`)
        .set('Authorization', t.context.auth);
    });
    t.is(res.status, 200);
    t.deepEqual(
      res.body.map((m) => m.id),
      [arrived.id]
    );
    const lists = splitProbe(t, filtered);
    t.true(lists.length > 0);
    for (const { sql } of lists) t.notRegex(sql, /indexed by/i);
  }

  // all of the folder changed since: still never more than the folder read
  let changed;
  const all = await recordStatements(t, async () => {
    changed = await listSince(t, 'INBOX', 0);
  });
  t.is(changed.length, messages.length + 1);
  for (const { plan } of splitProbe(t, all)) t.notRegex(plan, READS_FOLDER);
});

// a mailbox that still has the index on (mailbox, uid) and so not the one on
// (mailbox, uid, modseq) (see helpers/get-database.js)
async function withoutFolderIndex(t) {
  const { sqlite, alias, session } = t.context;
  const db = await getDatabase(sqlite, alias, session);
  db.exec(
    'CREATE INDEX IF NOT EXISTS "Messages_mailbox_uid" ON "Messages" ("mailbox", "uid"); DROP INDEX "Messages_mailbox_uid_modseq"'
  );
  return db;
}

test('since_modseq on a mailbox without the index on (mailbox, uid, modseq) reads by MODSEQ while few changed', async (t) => {
  const messages = [];
  for (let i = 0; i < 6; i++)
    messages.push(await appendMessage(t, 'INBOX', `message ${i}`));
  const since = await highestListedModseq(t, 'INBOX');
  const arrived = await appendMessage(t, 'INBOX', 'new mail');
  await withoutFolderIndex(t);

  let changed;
  const statements = await recordStatements(t, async () => {
    changed = await listSince(t, 'INBOX', since);
  });
  t.deepEqual(
    changed.map((m) => m.id),
    [arrived.id]
  );
  const lists = splitProbe(t, statements);
  t.true(lists.length > 0);
  for (const { plan } of lists) {
    t.regex(plan, /USING INDEX Messages_modseq\b/);
    t.notRegex(plan, READS_FOLDER);
  }

  // most of the mailbox changed since: then by folder, as before
  const all = await recordStatements(t, async () => {
    changed = await listSince(t, 'INBOX', 0);
  });
  t.is(changed.length, messages.length + 1);
  for (const { sql } of splitProbe(t, all)) t.notRegex(sql, /indexed by/i);
});

// An empty first page means nothing matched: the list used to read the
// folder a second time to count it, for each sync that found nothing.
test('since_modseq of an unchanged folder, while others changed, reads it once', async (t) => {
  await appendMessage(t, 'Archive', 'archived');
  const since = await highestListedModseq(t, 'Archive');
  const messages = [];
  for (let i = 0; i < 6; i++)
    messages.push(await appendMessage(t, 'INBOX', `message ${i}`));
  await withoutFolderIndex(t);

  let res;
  const statements = await recordStatements(t, async () => {
    res = await t.context.api
      .get(`/v1/messages?folder=Archive&since_modseq=${since}`)
      .set('Authorization', t.context.auth);
  });
  t.is(res.status, 200);
  t.deepEqual(res.body, []);
  t.is(res.headers['x-item-count'], '0');
  t.is(splitProbe(t, statements).length, 1);

  // a page past the end is still counted
  res = await t.context.api
    .get('/v1/messages?folder=INBOX&page=99&limit=1')
    .set('Authorization', t.context.auth);
  t.is(res.status, 200);
  t.deepEqual(res.body, []);
  t.is(res.headers['x-item-count'], String(messages.length));
});

test('since_modseq of a folder that has not changed reads no messages', async (t) => {
  await appendMessage(t, 'INBOX', 'nothing new after this');
  const since = await highestListedModseq(t, 'INBOX');

  let res;
  const statements = await recordStatements(t, async () => {
    res = await t.context.api
      .get(`/v1/messages?folder=INBOX&since_modseq=${since}`)
      .set('Authorization', t.context.auth);
  });
  t.is(res.status, 200);
  t.deepEqual(res.body, []);
  t.is(res.headers['x-item-count'], '0');
  // only the two counts, from indexes alone
  const [probe, ...rest] = statements;
  // (a read the client retries if the connection drops, as it does the list)
  t.regex(probe.sql, /^\s*select\s.*\bwith f as materialized\b/is);
  t.notRegex(probe.plan, /USING INDEX|SCAN Messages\b/);
  t.deepEqual(rest, []);

  // and the next change is listed
  const arrived = await appendMessage(t, 'INBOX', 'something new');
  const changed = await listSince(t, 'INBOX', since);
  t.deepEqual(
    changed.map((m) => m.id),
    [arrived.id]
  );
});

test('since_modseq lists as before when no index on MODSEQ can be used', async (t) => {
  for (let i = 0; i < 3; i++) await appendMessage(t, 'INBOX', `message ${i}`);
  const since = await highestListedModseq(t, 'INBOX');
  const arrived = await appendMessage(t, 'INBOX', 'new mail');

  const db = await withoutFolderIndex(t);
  for (const schema of [
    // ones SQLite cannot look these rows up by
    'CREATE INDEX "Messages_mailbox_uid_modseq" ON "Messages" ("mailbox", "uid", "modseq") WHERE "modseq" > 0; DROP INDEX "Messages_modseq"; CREATE INDEX "Messages_modseq" ON "Messages" ("modseq") WHERE "modseq" > 0',
    'DROP INDEX "Messages_mailbox_uid_modseq"; DROP INDEX "Messages_modseq"'
  ]) {
    db.exec(schema);
    const changed = await listSince(t, 'INBOX', since);
    t.deepEqual(
      changed.map((m) => m.id),
      [arrived.id]
    );
  }
});

test('since_modseq must be a whole number and needs a folder', async (t) => {
  for (const value of ['abc', '-1', '1.5', '1e3', '99999999999999999999']) {
    const res = await t.context.api
      .get(
        `/v1/messages?folder=INBOX&since_modseq=${encodeURIComponent(value)}`
      )
      .set('Authorization', t.context.auth);
    t.is(res.status, 400, `since_modseq=${value}`);
  }

  const res = await t.context.api
    .get('/v1/messages?since_modseq=1')
    .set('Authorization', t.context.auth);
  t.is(res.status, 400);

  // zero lists the whole folder
  await appendMessage(t, 'INBOX', 'everything since zero');
  const all = await listSince(t, 'INBOX', 0);
  t.true(all.some((m) => m.subject === 'everything since zero'));
});
