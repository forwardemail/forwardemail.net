/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// Runs jobs in a process of their own, against a real MongoDB, with the DNS
// or S3 work they start from replaced, and reads the emails they send.
//

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const process = require('node:process');

const mongoose = require('mongoose');
const test = require('ava');
const { MongoMemoryServer } = require('mongodb-memory-server');

const ROOT = path.join(__dirname, '..', '..');

// (loaded before the job: `STUB` is the result of what is replaced)
const PRELOAD = `
const fs = require('node:fs');
const path = require('node:path');
const process = require('node:process');

const root = process.env.STUB_ROOT;
const stub = JSON.parse(process.env.STUB);
const replace = (name, exports) => {
  const id = path.join(root, 'helpers', name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

replace('email.js', async (data) => {
  fs.appendFileSync(
    process.env.STUB_EMAILS,
    JSON.stringify(data.message.subject) + '\\n'
  );
});
if (stub.backups)
  replace('remove-alias-backup.js', {
    async cleanupOrphanedBackups() {
      throw new Error(stub.backups);
    }
  });
if (stub.smtp) {
  require(path.join(root, 'config', 'env.js'));
  require(path.join(root, 'config', 'mongoose.js'));
  const Domains = require(path.join(root, 'app', 'models', 'domains.js'));
  Domains.verifySMTP = async () => stub.smtp;
}
`;

let mongod;
let directory;

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'job-alerts-'));
  fs.writeFileSync(path.join(directory, 'preload.js'), PRELOAD);
});

test.after.always(async () => {
  if (mongod) await mongod.stop();
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
});

// runs a job and resolves with the subjects of the emails it sent
async function runJob(job, name, stub) {
  const emails = path.join(directory, `${name}.jsonl`);
  fs.writeFileSync(emails, '');
  await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [
        '--require',
        path.join(directory, 'preload.js'),
        path.join(ROOT, 'jobs', `${job}.js`)
      ],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          NODE_ENV: 'test',
          AXE_SILENT: 'true',
          MONGO_URI: mongod.getUri(name),
          LOGS_URI: mongod.getUri(`${name}_logs`),
          STUB: JSON.stringify(stub),
          STUB_ROOT: ROOT,
          STUB_EMAILS: emails
        },
        timeout: 120_000,
        maxBuffer: 64 * 1024 * 1024
      },
      (err) => (err ? reject(err) : resolve())
    );
  });
  return fs
    .readFileSync(emails, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function connect(t, name) {
  const conn = await mongoose.createConnection(mongod.getUri(name)).asPromise();
  t.teardown(() => conn.close());
  return conn.db;
}

function doc(fields) {
  const _id = new mongoose.Types.ObjectId();
  const now = new Date();
  return {
    _id,
    id: _id.toString(),
    created_at: now,
    updated_at: now,
    ...fields
  };
}

test('admins are told once when the member on the plan is not an admin', async (t) => {
  const db = await connect(t, 'smtp_member');
  const [admin, member] = ['free', 'team'].map((plan) =>
    doc({
      email: `${plan}@example.com`,
      group: 'user',
      is_banned: false,
      plan,
      has_verified_email: true,
      last_locale: 'en'
    })
  );
  const domain = doc({
    name: 'example.com',
    plan: 'team',
    has_smtp: true,
    members: [
      { user: admin._id, group: 'admin' },
      { user: member._id, group: 'user' }
    ],
    verification_record: 'abcdefghij'
  });
  await db.collection('users').insertMany([admin, member]);
  await db.collection('domains').insertOne(domain);
  await db
    .collection('emails')
    .insertOne(doc({ domain: domain._id, user: member._id, status: 'sent' }));

  const sent = [];
  for (let i = 0; i < 2; i++) {
    await db
      .collection('domains')
      .updateOne({ _id: domain._id }, { $unset: { smtp_last_checked_at: 1 } });
    const subjects = await runJob('check-smtp', 'smtp_member', {
      smtp: {
        ns: false,
        dkim: false,
        returnPath: true,
        dmarc: true,
        errors: []
      }
    });
    sent.push(subjects.length);
  }

  t.deepEqual(sent, [1, 0]);
  const fresh = await db.collection('domains').findOne({ _id: domain._id });
  t.truthy(fresh.smtp_last_checked_at);
});

test('the email about the cleanup of backups says when it failed', async (t) => {
  const db = await connect(t, 'backups');
  await db
    .collection('aliases')
    .insertOne(doc({ name: 'user', storage_location: 'storage_do_1' }));
  const subjects = await runJob('cleanup-r2-backups', 'backups', {
    backups: 'Test failure'
  });
  t.deepEqual(subjects, ['R2 backup cleanup job FAILED']);
});
