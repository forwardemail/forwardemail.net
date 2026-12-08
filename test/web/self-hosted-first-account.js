/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// A new self-hosted install cannot send its own mail yet: it is sent through
// a domain that an admin has to add first, and the mail servers only let a
// domain with a verified admin sign in.  So the first account to sign up,
// which is the install's admin, cannot be sent a verification code, and
// counts as verified without one.
//

// Replace the email helper BEFORE anything loads it (it is captured by
// reference): the install's mail server refuses the app's own login, as it
// does until an admin has set its domain up.
const emailPath = require.resolve('#helpers/email');
let sent = 0;
require(emailPath);
require.cache[emailPath].exports = async () => {
  sent++;
  throw Object.assign(new Error('Invalid login'), {
    code: 'EAUTH',
    command: 'AUTH PLAIN',
    responseCode: 535
  });
};

const { randomUUID } = require('node:crypto');

const Redis = require('ioredis-mock');
const falso = require('@ngneat/falso');
const ip = require('ip');
const ms = require('ms');
const nodemailer = require('nodemailer');
const test = require('ava');

const utils = require('../utils');
const SMTP = require('../../smtp-server');

const config = require('#config');
const createPassword = require('#helpers/create-password');
const createTangerine = require('#helpers/create-tangerine');
const logger = require('#helpers/logger');
const { Users } = require('#models');
const { isEmailProven } = require('#helpers/clear-unverified-sign-ins');

// the account that signs up first (the tests run in order, and the ones
// after the first use it)
const admin = {
  email: `admin-${randomUUID()}@example.com`,
  password: falso.randPassword()
};

test.before(utils.setupMongoose);
// (a test file has a process of its own)
test.before(() => {
  config.isSelfHosted = true;
});
test.after.always(utils.teardownMongoose);
test.after.always(() => {
  delete require.cache[emailPath];
});
test.beforeEach(utils.setupWebServer);
test.beforeEach(utils.setupFactories);
test.afterEach.always(utils.teardownWebServer);

test.serial(
  'the first account is the admin and is not asked for a verification code',
  async (t) => {
    const { web } = t.context;
    const res = await web.post('/en/register').send(admin);
    t.is(res.status, 302);

    const user = await Users.findOne({ email: admin.email });
    t.is(user.group, 'admin');
    t.is(user.plan, 'team');
    t.true(user[config.userFields.hasVerifiedEmail]);
    t.true(isEmailProven(user));

    // the admin dashboard, and two-factor setup (which a proven address is
    // needed for), are not sent to the page that emails a code
    const dashboard = await web.get('/en/admin/users');
    t.is(dashboard.status, 200);
    const twoFactor = await web.get('/en/otp/setup');
    t.is(twoFactor.status, 200);

    t.is(sent, 0);
  }
);

test.serial('a domain of the admin accepts SMTP logins', async (t) => {
  const user = await Users.findOne({ email: admin.email });
  const client = new Redis({ keyPrefix: randomUUID() });
  client.setMaxListeners(0);
  const smtp = new SMTP({ client }, true);
  await smtp.listen(0);
  t.teardown(() => smtp.close());

  const resolver = createTangerine(client, logger);
  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: 'team',
      resolver,
      has_smtp: true
    })
    .create();

  // its catch-all password
  const { password, salt, hash } = await createPassword();
  domain.tokens.push({ description: 'test', salt, hash, user: user._id });
  domain.skip_verification = true;
  await domain.save();

  // its verification record
  await resolver.options.cache.mset(
    new Map([
      [
        `txt:${domain.name}`,
        resolver.spoofPacket(
          domain.name,
          'TXT',
          [`${config.paidPrefix}${domain.verification_record}`],
          true,
          ms('5m')
        )
      ]
    ])
  );

  const transporter = nodemailer.createTransport({
    host: ip.address(),
    port: smtp.server.address().port,
    secure: true,
    tls: { rejectUnauthorized: false },
    auth: { user: `support@${domain.name}`, pass: password }
  });
  t.teardown(() => transporter.close());
  await t.notThrowsAsync(transporter.verify());
});

//
// As stored by a version that asked the first account for a code, and as
// left by marking such an account verified by hand in the database
//
const storedStates = [
  { has_verified_email: false, email_proof_pending: true },
  { has_verified_email: true, email_proof_pending: true }
];

test.serial(
  'an admin that an earlier version left unverified is verified where it is asked for a code',
  async (t) => {
    const { web } = t.context;
    const login = await web.post('/en/login').send(admin);
    t.is(login.status, 302);

    for (const state of storedStates) {
      // (signing in saves the account, which verifies it, so this is a
      // session from before)
      await Users.updateOne({ email: admin.email }, { $set: state });
      sent = 0;

      // two-factor setup sends an account without a proven address to the
      // verify page, which verifies it without emailing a code and sends
      // it on
      let res = await web.get('/en/otp/setup');
      t.is(res.status, 302);
      t.true(res.header.location.startsWith('/en/verify'));
      res = await web.get(res.header.location);
      t.is(res.status, 302);
      while (res.status === 302) {
        t.false(res.header.location.startsWith('/en/verify'));
        res = await web.get(res.header.location);
      }

      t.is(res.status, 200);
      t.is(sent, 0);

      const user = await Users.findOne({ email: admin.email });
      t.true(isEmailProven(user));
      const twoFactor = await web.get('/en/otp/setup');
      t.is(twoFactor.status, 200);
      const dashboard = await web.get('/en/admin/users');
      t.is(dashboard.status, 200);
    }
  }
);

test.serial(
  'an admin that an earlier version left unverified is verified when it signs in',
  async (t) => {
    const { web } = t.context;
    for (const state of storedStates) {
      await Users.updateOne({ email: admin.email }, { $set: state });
      sent = 0;

      const login = await web.post('/en/login').send(admin);
      t.is(login.status, 302);
      const twoFactor = await web.get('/en/otp/setup');
      t.is(twoFactor.status, 200);
      const dashboard = await web.get('/en/admin/users');
      t.is(dashboard.status, 200);
      t.is(sent, 0);

      // (signed out, to sign in again with the next state)
      await web.get('/en/logout');
    }
  }
);

test.serial('an account that signs up later is asked for a code', async (t) => {
  const { web } = t.context;
  const email = `user-${randomUUID()}@example.com`;
  sent = 0;
  const res = await web
    .post('/en/register')
    .send({ email, password: falso.randPassword() });
  t.is(res.status, 302);

  const user = await Users.findOne({ email });
  t.is(user.group, 'user');
  t.false(user[config.userFields.hasVerifiedEmail]);
  t.false(isEmailProven(user));

  // (its code cannot be emailed until the admin has set up the mail of the
  // install, and it is not verified without one)
  const verify = await web.get('/en/verify');
  t.is(verify.status, 503);
  t.is(sent, 1);
  const stored = await Users.findOne({ email });
  t.false(stored[config.userFields.hasVerifiedEmail]);
});
