/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// Scripts run by hand or as a check, each run as it is
//

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const process = require('node:process');

const mongoose = require('mongoose');
const ms = require('ms');
const test = require('ava');

const utils = require('../utils');

const config = require('#config');
const { Inquiries, Payments, Users } = require('#models');

const ROOT = path.join(__dirname, '..', '..');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);

test.beforeEach((t) => {
  t.context.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scripts-'));
});
test.afterEach.always((t) => {
  fs.rmSync(t.context.dir, { recursive: true, force: true });
});

function run(name, { args = [], preload } = {}) {
  const [MONGO_URI, LOGS_URI] = mongoose.connections.map(
    (connection) => connection._connectionString
  );
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [
        ...(preload ? ['--require', preload] : []),
        path.join(ROOT, 'scripts', name),
        ...args
      ],
      {
        cwd: ROOT,
        env: { ...process.env, NODE_ENV: 'test', MONGO_URI, LOGS_URI },
        timeout: ms('4m'),
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024 * 50
      },
      (err, stdout, stderr) => {
        resolve({ code: err ? err.code : 0, output: stdout + stderr });
      }
    );
  });
}

test.serial('the CSP nonce check only skips tags in a comment', async (t) => {
  const file = path.join(t.context.dir, 'view.pug');
  const check = async (lines) => {
    fs.writeFileSync(file, lines.join('\n'));
    const { code } = await run('audit-pug-nonces.js', {
      args: [t.context.dir]
    });
    return code;
  };

  // (a comment beside the parent of the tag, not around it)
  t.is(
    await check(['div', '  //- note', '  div', '    script(src="/a.js")']),
    1
  );
  t.is(
    await check(['div', '  //- note', '    div', '      script(src="/a.js")']),
    0
  );
  t.is(
    await check(['div', '  //- note', '  script(nonce=nonce, src="/a.js")']),
    0
  );
});

test.serial(
  'the development data has users, inquiries and payments',
  async (t) => {
    t.timeout(ms('5m'));
    const { code, output } = await run('generate-dev-data.js');
    t.is(code, 0, `${output.slice(-2000)}`);
    t.true((await Inquiries.countDocuments({})) > 0);
    t.true((await Payments.countDocuments({})) > 0);
    t.is(await Payments.countDocuments({ last4: { $regex: /\D/ } }), 0);
  }
);

test.serial('a subscription paid by two users is reported', async (t) => {
  t.timeout(ms('5m'));
  const preload = path.join(t.context.dir, 'preload.js');
  const file = path.join(ROOT, 'helpers', 'get-all-paypal-subscriptions.js');
  fs.writeFileSync(
    preload,
    `require.cache[${JSON.stringify(file)}] = {
  id: ${JSON.stringify(file)},
  loaded: true,
  exports: async () => [{ id: 'I-FROMPAYPAL' }]
};`
  );

  await Payments.deleteMany({});
  const ok = await run('check-dup-payer-id.js', { preload });
  t.is(ok.code, 0, `${ok.output.slice(-2000)}`);
  t.true(ok.output.includes('I-FROMPAYPAL'));

  await Payments.collection.insertMany(
    ['a', 'b'].map((reference) => ({
      id: reference,
      user: new mongoose.Types.ObjectId(),
      reference,
      [config.userFields.paypalSubscriptionID]: 'I-SHARED'
    }))
  );
  const shared = await run('check-dup-payer-id.js', { preload });
  t.is(shared.code, 1);
  t.true(shared.output.includes('I-SHARED had payments with different user'));
  t.is(await Payments.countDocuments({}), 2);
  t.true((await Users.countDocuments({})) > 0);
});
