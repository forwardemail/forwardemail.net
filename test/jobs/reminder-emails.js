/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The jobs that email users now and then (the welcome email, reminders and
// the weekly DMARC report), each run against real MongoDB and Redis: who is
// emailed again on the next run, and in which language.
//

const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const process = require('node:process');

const dayjs = require('dayjs-with-plugins');
const mongoose = require('mongoose');
const ms = require('ms');
const test = require('ava');

const utils = require('../utils');

const config = require('#config');
const {
  EmailOptOuts,
  Logs,
  Payments,
  UpgradeReminders,
  Users
} = require('#models');
const { hashEmail } = require('#helpers/unsubscribe');

const ROOT = path.join(__dirname, '..', '..');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupFactories);

// runs the job once and returns the emails it tried to send
// (`failing`: they fail to send, `cancelled`: it is stopped as it starts on
// a user)
async function runJob(t, name, { failing = false, cancelled = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reminder-emails-'));
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'sent.ndjson');
  const preload = path.join(dir, 'preload.js');
  fs.writeFileSync(
    preload,
    `
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const workerThreads = require('node:worker_threads');
const root = ${JSON.stringify(ROOT)};
require(path.join(root, 'helpers', 'polyfill-towellformed'));
require(path.join(root, 'config', 'env'));
require(path.join(root, 'config', 'mongoose'));
const file = path.join(root, 'helpers', 'email.js');
const email = require(file);
require.cache[file].exports = async (data) => {
  const line = { template: data.template, to: data.message.to };
  try {
    if (${failing}) throw new Error('Connection timeout');
    const { info } = await email(data);
    line.html = info.originalMessage.html;
    return { info };
  } catch (err) {
    line.error = err.message;
    throw err;
  } finally {
    fs.appendFileSync(${JSON.stringify(out)}, JSON.stringify(line) + '\\n');
  }
};
if (${cancelled}) {
  const parentPort = new EventEmitter();
  parentPort.postMessage = () => process.exit(0);
  workerThreads.parentPort = parentPort;
  const Domains = require(path.join(root, 'app', 'models', 'domains.js'));
  const { find } = Domains;
  Domains.find = function (...args) {
    parentPort.emit('message', 'cancel');
    return find.apply(this, args);
  };
}
`
  );

  const [MONGO_URI, LOGS_URI] = mongoose.connections.map(
    (connection) => connection._connectionString
  );
  await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['--require', preload, path.join(ROOT, 'jobs', `${name}.js`)],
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

// a verified user on a paid plan
async function createUser(t, props = {}) {
  const user = await t.context.userFactory
    .withState({ email: `${randomUUID().slice(0, 12)}@example.com` })
    .create();
  const planSetAt = dayjs().startOf('day').toDate();
  await Payments.create({
    user: user._id,
    amount: 300,
    invoice_at: planSetAt,
    method: 'free_beta_program',
    duration: ms('30d'),
    plan: 'enhanced_protection',
    kind: 'one-time'
  });
  // (the fields the jobs look for, without the hooks of a save)
  await Users.collection.updateOne(
    { _id: user._id },
    {
      $set: {
        plan: 'enhanced_protection',
        [config.userFields.planSetAt]: planSetAt,
        [config.userFields.planExpiresAt]: dayjs().add(1, 'month').toDate(),
        [config.userFields.hasVerifiedEmail]: true,
        [config.userFields.isBanned]: false,
        [config.passport.fields.otpEnabled]: false,
        created_at: dayjs().subtract(1, 'day').toDate(),
        ...props
      },
      $unset: { [config.userFields.welcomeEmailSentAt]: 1 }
    }
  );
  return Users.findById(user._id);
}

function createDomain(t, user) {
  return t.context.domainFactory
    .withState({
      name: `${randomUUID().slice(0, 12)}.example.com`,
      members: [{ user: user._id, group: 'admin' }],
      plan: 'enhanced_protection',
      skip_verification: true
    })
    .create();
}

const sentTo = (sent, user) => sent.filter((line) => line.to === user.email);

test.serial(
  'the feature reminder is in the language of the user',
  async (t) => {
    t.timeout(ms('5m'));
    const user = await createUser(t, { [config.lastLocaleField]: 'de' });
    const [email] = sentTo(await runJob(t, 'feature-reminder'), user);
    t.falsy(email.error);
    t.true(email.html.includes(`${config.urls.web}/de/`));
    t.false(email.html.includes(`${config.urls.web}/en/`));
    t.regex(email.html, /lang="de"/);
  }
);

test.serial(
  'a user who unsubscribed from all emails is not tried again every run',
  async (t) => {
    t.timeout(ms('8m'));
    const user = await createUser(t);
    await createDomain(t, user);
    const upgrade = await UpgradeReminders.create({
      domain: 'example.icu',
      pending_recipients: [user.email]
    });
    await EmailOptOuts.create({ hash: hashEmail(user.email), all: true });

    for (const [job, template, field] of [
      ['welcome-email', 'welcome', config.userFields.welcomeEmailSentAt],
      [
        'feature-reminder',
        'feature-reminder',
        config.userFields.featureReminderSentAt
      ],
      [
        'two-factor-reminder',
        'two-factor-reminder',
        config.userFields.twoFactorReminderSentAt
      ]
    ]) {
      const [email] = sentTo(await runJob(t, job), user);
      t.is(email.template, template);
      t.regex(email.error, /unsubscribed/);
      const { [field]: sentAt } = await Users.findById(user._id).lean();
      t.truthy(sentAt, `${job}`);
    }

    const [email] = await runJob(t, 'upgrade-reminder-email');
    t.regex(email.error, /unsubscribed/);
    const { sent_recipients: sentRecipients } = await UpgradeReminders.findById(
      upgrade._id
    ).lean();
    t.deepEqual(sentRecipients, [user.email]);
  }
);

test.serial(
  'a weekly DMARC report that was not sent is sent by the next run',
  async (t) => {
    t.timeout(ms('8m'));
    // (users are opted out of this email until they ask for it)
    const user = await createUser(t, { opt_out_templates: [] });
    const domain = await createDomain(t, user);
    await Logs.collection.insertMany(
      [1, 5].map((days) => ({
        id: randomUUID(),
        hash: randomUUID(),
        is_dmarc_report: true,
        domains: [domain._id],
        created_at: dayjs().subtract(days, 'day').toDate(),
        meta: { dmarc_report: { summary: { total_messages: 3, accepted: 3 } } }
      }))
    );

    // (stopped while it reads the reports, whose totals would be partial)
    const cancelled = await runJob(t, 'weekly-dmarc-report', {
      cancelled: true
    });
    t.deepEqual(sentTo(cancelled, user), []);

    const failed = await runJob(t, 'weekly-dmarc-report', { failing: true });
    t.is(sentTo(failed, user).length, 1);

    const sent = sentTo(await runJob(t, 'weekly-dmarc-report'), user);
    t.is(sent.length, 1);
    t.falsy(sent[0].error);

    // (and once it was sent, not again this week)
    t.deepEqual(sentTo(await runJob(t, 'weekly-dmarc-report'), user), []);
  }
);
