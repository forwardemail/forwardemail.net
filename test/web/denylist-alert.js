/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The staff alert for a denylist removal request shows the account address,
// which may hold markup (an address with a quoted local part, e.g.
// `"<a href=...>Process Removal</a>"@example.com`, from before sign up took
// the addresses our mail servers accept), so it is escaped.
//

// Replace the email helper BEFORE anything loads it (it is captured by
// reference), to see the alert that is sent.
const emailPath = require.resolve('#helpers/email');
const sent = [];
require(emailPath);
require.cache[emailPath].exports = async (data) => {
  sent.push(data);
  return {};
};

const falso = require('@ngneat/falso');
const pWaitFor = require('p-wait-for');
const test = require('ava');

const utils = require('../utils');

const config = require('#config');
const { Inquiries, Users } = require('#models');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.after.always(() => {
  delete require.cache[emailPath];
});
test.beforeEach(utils.setupFactories);
test.beforeEach(async (t) => {
  t.context.password = falso.randPassword();
  let user = await t.context.userFactory.make();
  // (an address of its own for each test)
  user.email = `"<a href=https://evil.example/>Removal ${Math.random()
    .toString(36)
    .slice(2, 6)}</a>"@example.com`;
  user = await Users.register(user, t.context.password);
  user[config.userFields.hasSetPassword] = true;
  user[config.userFields.hasVerifiedEmail] = true;
  t.context.user = await user.save();
  await utils.setupWebServer(t);
  await utils.loginUser(t);
});
test.afterEach.always(utils.teardownWebServer);

test('the denylist removal alert escapes the account address', async (t) => {
  const { web } = t.context;
  const q = 'denylisted.example.com';
  await t.context._web.app.context.client.set(`denylist:${q}`, true);

  const res = await web
    .post('/en/denylist')
    .set('Accept', 'application/json')
    .send({ q });
  t.is(res.status, 200);

  // (not an alert about something else, e.g. a request that failed offline)
  const isRemoval = (data) =>
    data.template === 'alert' && data.message.subject.includes(q);
  await pWaitFor(() => sent.some((data) => isRemoval(data)), { timeout: 5000 });
  const { message } = sent.find((data) => isRemoval(data)).locals;
  t.false(message.includes('<a href=https://evil.example/>'));
  t.true(message.includes('&lt;a href=https://evil.example/&gt;'));
  t.true(
    message.includes(`email=${encodeURIComponent(t.context.user.email)}"`)
  );
});

//
// A rejection by our mail servers links to the removal form with the listed
// value encrypted (helpers/get-recipients.js, helpers/on-data-mx.js); every
// such link was refused (the decrypt function was not the one exported, and
// the case-sensitive value was lowercased before decrypting).
//
test('the encrypted value of a rejection link is accepted', async (t) => {
  const { web } = t.context;
  const { encrypt } = require('#helpers/encrypt-decrypt');
  const listed = 'listed-by-link.example.com';
  await t.context._web.app.context.client.set(`denylist:${listed}`, true);

  const res = await web
    .post('/en/denylist')
    .set('Accept', 'application/json')
    .send({ q: encrypt(listed) });
  t.is(res.status, 200);
  // (a free account's request goes to staff, naming the value decrypted)
  await pWaitFor(
    () =>
      sent.some((data) => JSON.stringify(data.locals || {}).includes(listed)),
    { timeout: 5000 }
  );
  t.pass();
});

//
// A paid account removing an encrypted value is told the value as it entered
// it, never the decrypted value (only admins see that), and not the output
// box of the encrypt tool with its four placeholders left as "%s".
//
test('a removal by encrypted value names the encrypted value', async (t) => {
  const { web } = t.context;
  const { encrypt } = require('#helpers/encrypt-decrypt');
  await Users.findByIdAndUpdate(t.context.user._id, {
    $set: {
      plan: 'enhanced_protection',
      [config.userFields.planExpiresAt]: new Date(Date.now() + 86_400_000)
    }
  });
  const listed = 'listed-by-paid-link.example.com';
  await t.context._web.app.context.client.set(`denylist:${listed}`, true);
  const encrypted = encrypt(listed);

  const res = await web
    .post('/en/denylist')
    .set('Accept', 'application/json')
    .send({ q: encrypted });
  t.is(res.status, 200);

  const page = await web.get('/en/denylist');
  const match = page.text.match(/window\._messages = (.*);/);
  t.truthy(match);
  const messages = JSON.stringify(JSON.parse(match[1]));
  t.true(messages.includes(encrypted));
  t.false(messages.includes(listed));
  t.false(messages.includes('%s'));
});

//
// Each value a user asks about reaches staff, and the same one only once
//
test('requests for different values in a week are not taken for repeats', async (t) => {
  const { web, user } = t.context;
  const request = async (q) => {
    await t.context._web.app.context.client.set(`denylist:${q}`, true);
    const res = await web
      .post('/en/denylist')
      .set('Accept', 'application/json')
      .send({ q });
    t.is(res.status, 200);
  };

  await request('first-value.example.com');
  await request('second-value.example.com');
  await request('first-value.example.com');

  const inquiries = await Inquiries.find({ user: user._id }).lean();
  t.deepEqual(inquiries.map((inquiry) => inquiry.subject).sort(), [
    'first-value.example.com',
    'second-value.example.com'
  ]);
  for (const q of ['first-value', 'second-value'])
    t.is(
      sent.filter((data) => data.message?.subject?.includes(q)).length,
      1,
      `${q}`
    );
});

//
// A user on a new paid plan is warned once that a request voids refunds
//
test('the refund warning is not shown after the first request', async (t) => {
  const { web, user } = t.context;
  const warning = 'Submitting your request will void our refund policy';
  const update = ($set) => Users.findByIdAndUpdate(user._id, { $set });
  await update({
    plan: 'enhanced_protection',
    [config.userFields.planSetAt]: new Date(),
    [config.userFields.planExpiresAt]: new Date(Date.now() + 86_400_000)
  });
  const before = await web.get('/en/denylist');
  t.true(before.text.includes(warning));

  await update({ [config.userFields.hasDenylistRequests]: true });
  const after = await web.get('/en/denylist');
  t.false(after.text.includes(warning));
  t.true(after.text.includes('Requests are not permanent'));
});
