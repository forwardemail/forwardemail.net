/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// Runs the real send-emails job against real MongoDB and Redis, on a queue
// that holds new mail next to more deferred mail than one cycle fetches, and
// checks which of them the job takes.
//
// (the mail belongs to a user that does not exist, so the job refuses each
//  message as soon as it has locked it, without DNS or SMTP: a message with
//  `rejectedErrors` is one the job took)
//

const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const path = require('node:path');
const process = require('node:process');

const Redis = require('ioredis');
const mongoose = require('mongoose');
const ms = require('ms');
const test = require('ava');
const { MongoMemoryServer } = require('mongodb-memory-server');

const config = require('#config');

const ROOT = path.join(__dirname, '..', '..');

// what one cycle fetches, and how much of it is kept for retries
const LIMIT = config.smtpMaxQueue;
const SHARE = Math.round(LIMIT / 4);

let mongod;
let redis;

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  // (the job connects to it)
  redis = new Redis();
  await redis.ping();
});

test.after.always(async () => {
  if (redis) redis.disconnect();
  if (mongod) await mongod.stop();
});

const oid = () => new mongoose.Types.ObjectId();
const minutesAgo = (minutes) => new Date(Date.now() - ms('1m') * minutes);

// a queue of its own, and the job running on it until the test ends
async function setup(t) {
  const run = randomBytes(6).toString('hex');
  const uri = mongod.getUri(`send_emails_${run}`);
  const conn = await mongoose.createConnection(uri).asPromise();
  const emails = conn.db.collection('emails');
  const user = oid();
  let child;
  // (the end of what the job printed, shown when it did not do its work)
  let output = '';

  t.teardown(async () => {
    if (child) child.kill('SIGKILL');
    await conn.dropDatabase();
    await conn.close();
  });

  // the indexes the finder hints (the job builds them as it starts, and a
  // cycle that runs before they exist fetches nothing)
  await emails.createIndex({
    is_locked: 1,
    status: 1,
    created_at: -1,
    date: 1
  });
  await emails.createIndex({
    is_locked: 1,
    status: 1,
    updated_at: 1,
    date: 1
  });

  // mail that was just submitted
  // (`fields` may set another `kind`, to count it apart)
  async function insert(count, fields = {}) {
    const docs = [];
    for (let i = 0; i < count; i++) {
      const _id = oid();
      docs.push({
        _id,
        id: _id.toString(),
        object: 'email',
        kind: 'new',
        status: 'queued',
        is_locked: false,
        user,
        domain: user,
        envelope: {
          from: `from@${run}.example`,
          to: [`to${i}@${run}.example`]
        },
        message: `Subject: ${i}\r\n\r\n${i}\r\n`,
        messageId: `${_id}@${run}.example`,
        headers: { subject: String(i) },
        accepted: [],
        rejectedErrors: [],
        date: minutesAgo(1),
        created_at: minutesAgo(1),
        updated_at: minutesAgo(1),
        ...fields
      });
    }

    await emails.insertMany(docs);
  }

  // mail of two hours ago that was tried an hour and a half ago, deferred,
  // and is due again (see `config.smtpRetryIntervals`)
  function insertDeferred(count, fields = {}) {
    return insert(count, {
      kind: 'deferred',
      status: 'deferred',
      date: minutesAgo(120),
      created_at: minutesAgo(120),
      updated_at: minutesAgo(90),
      ...fields
    });
  }

  // how many messages of a kind the job has taken
  function taken(kind) {
    return emails.countDocuments({
      kind,
      'rejectedErrors.0': { $exists: true }
    });
  }

  // (checked ten times a second; a job that stopped takes nothing more)
  async function waitFor(fn) {
    const end = Date.now() + ms('3m');
    while (Date.now() < end) {
      if (await fn()) return true;
      if (child.exitCode !== null || child.signalCode !== null) break;
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
    }

    t.log(output);
    return false;
  }

  function start() {
    child = spawn(
      process.execPath,
      [path.join(ROOT, 'jobs', 'send-emails.js')],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          NODE_ENV: 'test',
          AXE_SILENT: 'true',
          MONGO_URI: uri,
          LOGS_URI: mongod.getUri(`send_emails_logs_${run}`)
        },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (data) => {
        output = (output + data).slice(-4000);
      });
  }

  return { conn, insert, insertDeferred, taken, waitFor, start };
}

test.serial('sends new mail ahead of deferred mail', async (t) => {
  const { conn, insert, insertDeferred, taken, waitFor, start } = await setup(
    t
  );
  const count = SHARE;

  // retries for four cycles
  await insertDeferred(LIMIT * 4);

  // mail of a suspended domain stays queued, and the finder passes over all
  // of it each cycle while it looks for mail it may send
  const suspended = oid();
  await conn.db.collection('domains').insertOne({
    _id: suspended,
    id: suspended.toString(),
    name: `suspended-${suspended}.example`,
    is_smtp_suspended: true,
    created_at: minutesAgo(1),
    updated_at: minutesAgo(1)
  });
  await insert(LIMIT * 50, { kind: 'suspended', domain: suspended });

  await insert(count);

  start();

  t.true(
    await waitFor(async () => (await taken('new')) === count),
    'the job did not take the new mail'
  );

  // (all of it went out in its first cycle, with the retries of that cycle)
  const retried = await taken('deferred');
  t.true(retried <= LIMIT - count, `${retried} deferred`);
  t.is(await taken('suspended'), 0);
});

test.serial(
  'keeps a quarter of each cycle for deferred mail while new mail fills them',
  async (t) => {
    const { insert, insertDeferred, taken, waitFor, start } = await setup(t);

    // more of each than three cycles fetch
    await insertDeferred(LIMIT * 3);
    await insert(LIMIT * 3);

    start();

    // the new mail of two cycles
    t.true(
      await waitFor(async () => (await taken('new')) >= (LIMIT - SHARE) * 2),
      'the job did not take the new mail'
    );

    // (the retries of the first of them at least, and less than a cycle of
    //  them)
    const retried = await taken('deferred');
    t.true(retried >= SHARE && retried < LIMIT, `${retried} deferred`);
  }
);

test.serial(
  'retries deferred mail that is due, the youngest first, and leaves the rest in the queue',
  async (t) => {
    const { insertDeferred, taken, waitFor, start } = await setup(t);

    // old mail that is due: retries for four cycles
    await insertDeferred(LIMIT * 4);
    // old mail that was tried half an hour ago, and is tried every hour: more
    // of it than two cycles fetch, all of it tried longer ago than the mail
    // below was
    await insertDeferred(LIMIT * 2, {
      kind: 'waiting',
      date: minutesAgo(180),
      created_at: minutesAgo(180),
      updated_at: minutesAgo(30)
    });
    // mail of the last minutes that was tried two minutes ago, and is tried
    // every minute
    await insertDeferred(SHARE, {
      kind: 'due',
      date: minutesAgo(5),
      created_at: minutesAgo(5),
      updated_at: minutesAgo(2)
    });

    start();

    t.true(
      await waitFor(async () => (await taken('due')) === SHARE),
      'the job did not take the mail that was due'
    );

    // (it did not wait for the old mail: all of it went out in the first
    //  cycle, with the old mail of that cycle)
    const retried = await taken('deferred');
    t.true(retried < LIMIT * 2, `${retried} deferred`);
    t.is(await taken('waiting'), 0);
  }
);
