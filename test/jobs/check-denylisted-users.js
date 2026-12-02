/*
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The job bans users whose email is on the denylist, as an admin put it
// there or for good; not those on it only for a while, as a job or the MX
// servers put it there (e.g. for spam reports or bounces, which can be got
// for a sender that is not one), whom it lists for the admins to review.
//

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const process = require('node:process');
const { randomUUID } = require('node:crypto');

const Redis = require('ioredis');
const mongoose = require('mongoose');
const ms = require('ms');
const test = require('ava');

const utils = require('../utils');

const config = require('#config');
const { Users } = require('#models');

const ROOT = path.join(__dirname, '..', '..');

let redis;

test.before(utils.setupMongoose);
test.before(async () => {
  redis = new Redis();
  await redis.ping();
});
test.after.always(utils.teardownMongoose);
test.after.always(() => {
  if (redis) redis.disconnect();
});
test.beforeEach(utils.setupFactories);

// runs the job once and returns the emails it sent
async function runJob(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-denylisted-'));
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'sent.ndjson');
  const preload = path.join(dir, 'preload.js');
  fs.writeFileSync(
    preload,
    `
const fs = require('node:fs');
require(${JSON.stringify(path.join(ROOT, 'helpers', 'polyfill-towellformed'))});
require(${JSON.stringify(path.join(ROOT, 'config', 'env'))});
require(${JSON.stringify(path.join(ROOT, 'config', 'mongoose'))});
const file = ${JSON.stringify(path.join(ROOT, 'helpers', 'email.js'))};
require(file);
require.cache[file].exports = async (data) => {
  fs.appendFileSync(
    ${JSON.stringify(out)},
    JSON.stringify({ subject: data.message.subject, html: data.locals.message }) + '\\n'
  );
};
`
  );

  const [MONGO_URI, LOGS_URI] = mongoose.connections.map(
    (connection) => connection._connectionString
  );
  await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [
        '--require',
        preload,
        path.join(ROOT, 'jobs', 'check-denylisted-users.js')
      ],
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

  if (!fs.existsSync(out)) return [];
  return fs
    .readFileSync(out, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

test.serial(
  'a user on the denylist only for a while is not banned but listed for review, and one an admin put on it is banned',
  async (t) => {
    t.timeout(ms('5m'));
    const id = randomUUID().slice(0, 8);
    // (e.g. a domain that spam reports or bounces put on it, which can be
    //  got for a sender that is not one)
    const lapsing = `lapsing-${id}.com`;
    const listed = `listed@listed-${id}.com`;
    const create = (email) =>
      t.context.userFactory
        .withState({
          email,
          [config.userFields.isBanned]: false,
          has_passed_kyc: false
        })
        .create();
    const kept = await create(`someone@${lapsing}`);
    const banned = await create(listed);
    const other = await create(`other@other-${id}.com`);
    // (put on it after they signed up, as no one on it can)
    await redis.set(`denylist:${lapsing}`, 'true', 'PX', ms('30d'));
    await redis.set(`denylist:${listed}`, 'true');
    t.teardown(() => redis.del(`denylist:${lapsing}`, `denylist:${listed}`));

    const [report] = await runJob(t);

    const read = async (user) => {
      const found = await Users.findById(user._id).lean();
      return found[config.userFields.isBanned];
    };

    t.false(await read(kept));
    t.true(await read(banned));
    t.false(await read(other));

    t.true(report.subject.includes('1 banned'));
    t.true(report.html.includes(`someone@${lapsing}`));
    t.true(report.html.includes('Denylisted for a while'));
    t.true(report.html.includes(listed));
  }
);
