/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The job that keeps our vanity domains global must not take a domain of the
// same name that someone else added to their account for ours: several
// accounts can have a domain of one name, and that one would be made global,
// put on the team plan and left unverified.
//

const { execFile } = require('node:child_process');
const path = require('node:path');
const process = require('node:process');

const mongoose = require('mongoose');
const ms = require('ms');
const test = require('ava');

const utils = require('../utils');

const config = require('#config');
const Domains = require('#models/domains');
const Users = require('#models/users');

const ROOT = path.join(__dirname, '..', '..');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);

function runJob() {
  const [MONGO_URI, LOGS_URI] = mongoose.connections.map(
    (connection) => connection._connectionString
  );
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [path.join(ROOT, 'jobs', 'vanity-domains.js')],
      {
        cwd: ROOT,
        env: { ...process.env, NODE_ENV: 'test', MONGO_URI, LOGS_URI },
        timeout: ms('2m'),
        killSignal: 'SIGKILL'
      },
      (err, stdout, stderr) => {
        if (err) {
          err.message += `\n${stderr}`;
          reject(err);
          return;
        }

        resolve();
      }
    );
  });
}

async function createUser(email, group, plan = 'free') {
  const now = new Date();
  const _id = new mongoose.Types.ObjectId();
  await Users.collection.insertOne({
    _id,
    id: _id.toString(),
    // (unique)
    api_token: _id.toString(),
    email,
    group,
    plan,
    [config.userFields.planSetAt]: now,
    is_banned: false,
    has_verified_email: true,
    created_at: now,
    updated_at: now
  });
  return _id;
}

test('a domain of a vanity domain’s name in someone else’s account is not made global', async (t) => {
  const [name] = config.vanityDomains;
  const now = new Date();
  // (our admins are on the team plan, as a global domain's must be)
  const admin = await createUser('admin@example.com', 'admin', 'team');
  const user = await createUser('someone@example.com', 'user');
  // (added before ours exists, so it is the first of the name)
  const _id = new mongoose.Types.ObjectId();
  await Domains.collection.insertOne({
    _id,
    id: _id.toString(),
    name,
    plan: 'free',
    verification_record: 'someoneelses',
    is_global: false,
    has_txt_record: false,
    has_mx_record: false,
    members: [{ user, group: 'admin' }],
    created_at: now,
    updated_at: now
  });

  await runJob();

  const theirs = await Domains.collection.findOne({ _id });
  t.is(theirs.is_global, false);
  t.is(theirs.plan, 'free');
  t.not(theirs.skip_verification, true);
  // (ours is made, global and of our admins alone)
  const ours = await Domains.collection
    .find({ name, is_global: true })
    .toArray();
  t.is(ours.length, 1);
  t.is(ours[0].plan, 'team');
  t.deepEqual(
    ours[0].members.map((member) => String(member.user)),
    [String(admin)]
  );

  // (and found again as ours the next time: no second one is made)
  await runJob();
  t.is(await Domains.collection.countDocuments({ name }), 2);
});
