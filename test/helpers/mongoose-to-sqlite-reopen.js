/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3-multiple-ciphers');
const mongoose = require('mongoose');
const test = require('ava');

const getPathToDatabase = require('#helpers/get-path-to-database');
const { isLiveDatabaseSession } = require('#helpers/mongoose-to-sqlite');

//
// When a query fails because its handle was closed underneath it (a cache
// eviction before a file swap), the retry re-opens the mailbox -- but only
// the live mailbox: a query against the temporary mailbox or a copy being
// rekeyed must never be re-pointed at the live database.
//

test('only a session on the live mailbox is re-opened after an eviction', (t) => {
  const user = {
    alias_id: new mongoose.Types.ObjectId().toString(),
    storage_location: 'storage_do_1'
  };
  const livePath = getPathToDatabase({
    id: user.alias_id,
    storage_location: user.storage_location
  });

  // no handle yet, or the WebSocket stand-in used by IMAP/POP3: re-open
  t.true(isLiveDatabaseSession({ user }));
  t.true(isLiveDatabaseSession({ user, db: { wsp: true, open: true } }));

  // the live mailbox (open or already closed): re-open
  const live = new Database(livePath);
  t.true(isLiveDatabaseSession({ user, db: live }));
  live.close();
  t.true(isLiveDatabaseSession({ user, db: live }));
  fs.rmSync(livePath, { force: true });

  // any other file sharing the session's user: leave it alone
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reopen-'));
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of [
    `${user.alias_id}-tmp.sqlite`,
    `${user.alias_id}-0c9b7f4a-2c9a-4a1e-9a0b-6d0b7f0e5b1c-backup.sqlite`
  ]) {
    const other = new Database(path.join(dir, name));
    t.false(isLiveDatabaseSession({ user, db: other }));
    other.close();
  }

  // a handle without a file name cannot be matched: leave it alone
  t.false(isLiveDatabaseSession({ user, db: {} }));
});

//
// A write over the WebSocket whose connection dropped before the response
// may have run already, so it is not run again (a read is)
//
test('a write whose connection dropped is not run again', async (t) => {
  const TemporaryMessages = require('#models/temporary-messages');
  let requests = 0;
  const instance = {
    wsp: {
      async request() {
        requests++;
        // (as wsp.request throws it, see refineAndLogError)
        const err = new Error(
          'An internal server error has occurred, please try again later.'
        );
        err._message = 'WebSocket closed with reason: undefined (1006).';
        err.responseCode = 421;
        throw err;
      }
    }
  };
  const session = {
    db: { wsp: true, open: true },
    user: {
      alias_id: new mongoose.Types.ObjectId().toString(),
      password: 'test-password'
    }
  };

  await t.throwsAsync(
    TemporaryMessages.updateMany(
      instance,
      session,
      { mailbox: 'INBOX' },
      { $set: { mailbox: 'Archive' } }
    )
  );
  t.is(requests, 1);
});

//
// A failed query keeps the query and the alias on the error, but not the
// instance: it holds the logger, which keeps the last error it logged, so
// each error carried all the ones before it (and grew until the process ran
// out of memory).
//
test('a failed query keeps the query and the alias, not the instance, on the error', async (t) => {
  const TemporaryMessages = require('#models/temporary-messages');
  const logger = require('#helpers/logger');
  const instance = {
    logger,
    wsp: {
      async request() {
        throw new Error('Query failed');
      }
    }
  };
  const session = {
    db: { wsp: true, open: true },
    user: {
      alias_id: new mongoose.Types.ObjectId().toString(),
      password: 'test-password'
    }
  };

  const jsons = [];
  for (let i = 0; i < 4; i++) {
    const err = await t.throwsAsync(
      TemporaryMessages.updateMany(
        instance,
        session,
        { mailbox: 'INBOX' },
        { $set: { mailbox: 'Archive' } }
      )
    );
    jsons.push(JSON.stringify(err.args));
    t.is(err.alias_id, session.user.alias_id);
  }

  const sizes = jsons.map((json) => json.length);
  t.deepEqual(sizes, [sizes[0], sizes[0], sizes[0], sizes[0]]);
  t.true(sizes[0] < 1024);
  t.true(jsons[0].includes('Archive'));
  t.false(jsons[0].includes('test-password'));
});

//
// A write that met a lock is run again with what the caller asked for
//
function createLockedMailbox(t) {
  const Mailboxes = require('#models/mailboxes');
  const config = require('#config');
  const migrateSchema = require('#helpers/migrate-schema');
  const { busyTimeout } = config;
  config.busyTimeout = 10;
  const db = new Database(':memory:');
  t.teardown(() => {
    config.busyTimeout = busyTimeout;
    db.close();
  });
  class SQLite {}
  const instance = new SQLite();
  const session = {
    db,
    user: {
      alias_id: new mongoose.Types.ObjectId().toString(),
      password: 'test-password'
    }
  };
  for (const command of migrateSchema(instance, db, session, { Mailboxes }))
    db.exec(command);
  const prepare = db.prepare.bind(db);
  const context = { Mailboxes, instance, session, writes: 0, locked: 0 };
  db.prepare = (sql) => {
    if (/^(insert|update)/i.test(sql)) {
      context.writes++;
      if (context.locked > 0) {
        context.locked--;
        const err = new Error('database is locked');
        err.code = 'SQLITE_BUSY';
        throw err;
      }
    }

    return prepare(sql);
  };

  return context;
}

test.serial('a retried update stores the values it was given', async (t) => {
  const context = createLockedMailbox(t);
  const { Mailboxes, instance, session } = context;
  await Mailboxes.create({ instance, session, path: 'Work', flags: ['a'] });

  for (const method of ['findOneAndUpdate', 'updateMany']) {
    await Mailboxes.updateMany(
      instance,
      session,
      { path: 'Work' },
      { $set: { subscribed: false, flags: [] } }
    );
    const update = { $set: { subscribed: true, flags: ['b'] } };
    context.locked = 1;
    await Mailboxes[method](instance, session, { path: 'Work' }, update);
    t.is(context.locked, 0);
    const mailbox = await Mailboxes.findOne(instance, session, {
      path: 'Work'
    });
    t.true(mailbox.subscribed, `${method}`);
    t.deepEqual([...mailbox.flags], ['b'], `${method}`);
    t.deepEqual(
      update,
      { $set: { subscribed: true, flags: ['b'] } },
      `${method}`
    );
  }

  const update = { $addToSet: { flags: 'c' } };
  context.locked = 1;
  await Mailboxes.findOneAndUpdate(instance, session, { path: 'Work' }, update);
  const mailbox = await Mailboxes.findOne(instance, session, { path: 'Work' });
  t.deepEqual([...mailbox.flags], ['b', 'c']);
});

test.serial('an insert that met a lock is run again', async (t) => {
  const context = createLockedMailbox(t);
  const { Mailboxes, instance, session } = context;

  context.locked = 1;
  const mailbox = await Mailboxes.create({ instance, session, path: 'Work' });
  t.is(context.writes, 2);
  t.is(await Mailboxes.countDocuments(instance, session, {}), 1);

  mailbox.instance = instance;
  mailbox.session = session;
  mailbox.isNew = false;
  mailbox.flags = ['a'];
  await mailbox.save();
  const stored = await Mailboxes.findOne(instance, session, { path: 'Work' });
  t.deepEqual([...stored.flags], ['a']);

  // an invalid document, or a session that asks for no retries, fails at once
  context.writes = 0;
  await t.throwsAsync(
    Mailboxes.create({ instance, session, path: 'Bad', retention: -1 }),
    { name: 'ValidationError' }
  );
  t.is(context.writes, 0);
  context.locked = 1;
  await t.throwsAsync(
    Mailboxes.create({
      instance,
      session: { ...session, retries: 0 },
      path: 'Other'
    }),
    { code: 'SQLITE_BUSY' }
  );
  t.is(context.writes, 1);
});

//
// A save of a row that exists writes every column as it was read: run again
// later, it would undo what another writer stored in between
//
test.serial(
  'a rename that met a lock keeps the UIDs given since',
  async (t) => {
    const context = createLockedMailbox(t);
    const { Mailboxes, instance, session } = context;
    await Mailboxes.create({ instance, session, path: 'Work' });
    const mailbox = await Mailboxes.findOne(instance, session, {
      path: 'Work'
    });

    mailbox.path = 'Jobs';
    mailbox.instance = instance;
    mailbox.session = session;
    mailbox.isNew = false;
    context.locked = 1;
    const saved = mailbox.save().catch((err) => err);
    while (context.locked > 0) await new Promise(setImmediate);
    // (a message is appended before a retry could run)
    session.db.exec('update Mailboxes set uidNext = 5, modifyIndex = 5');
    const err = await saved;
    t.is(err?.code, 'SQLITE_BUSY');

    const [stored] = await Mailboxes.find(instance, session, {});
    t.is(stored.path, 'Work');
    t.is(stored.uidNext, 5);
    t.is(stored.modifyIndex, 5);
  }
);
