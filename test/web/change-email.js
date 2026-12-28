/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { randomUUID } = require('node:crypto');

const falso = require('@ngneat/falso');
const test = require('ava');

const utils = require('../utils');

const config = require('#config');
const phrases = require('#config/phrases');
const { hashToken } = require('#helpers/encrypt-decrypt');
const { Users } = require('#models');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupWebServer);
test.beforeEach(utils.setupFactories);
test.beforeEach(async (t) => {
  t.context.password = falso.randPassword();
  t.context.token = randomUUID();
  t.context.newEmail = `change-email-${randomUUID()}@example.com`;
  let user = await t.context.userFactory.make();
  user = await Users.register(user, t.context.password);
  user[config.userFields.hasSetPassword] = true;
  user[config.userFields.hasVerifiedEmail] = true;
  user[config.userFields.changeEmailToken] = t.context.token;
  user[config.userFields.changeEmailTokenExpiresAt] = new Date(
    Date.now() + 60_000
  );
  user[config.userFields.changeEmailNewAddress] = t.context.newEmail;
  t.context.user = await user.save();

  await utils.loginUser(t);
});
test.afterEach.always(utils.teardownWebServer);

test('renders only a valid pending change with both email addresses', async (t) => {
  const { newEmail, token, user, web } = t.context;
  const response = await web
    .get(`/en/my-account/change-email/${token}`)
    .set('Accept', 'text/html');

  t.is(response.status, 200);
  t.true(response.text.includes(user.email));
  t.true(response.text.includes(newEmail));
  t.false(response.text.includes('%s'));
  t.false(response.text.includes('name="email"'));
});

test('rejects an invalid change-email token before rendering', async (t) => {
  const { web } = t.context;
  const response = await web
    .get(`/en/my-account/change-email/${randomUUID()}`)
    .set('Accept', 'application/json');

  t.is(response.status, 400);
  t.is(response.body.message, phrases.LINK_EXPIRED_OR_INVALID);
});

test('rejects another account’s pending change link', async (t) => {
  const { web } = t.context;
  const password = falso.randPassword();
  const token = randomUUID();
  let user = await t.context.userFactory.make();
  user = await Users.register(user, password);
  user[config.userFields.hasSetPassword] = true;
  user[config.userFields.hasVerifiedEmail] = true;
  user[config.userFields.changeEmailToken] = token;
  user[config.userFields.changeEmailTokenExpiresAt] = new Date(
    Date.now() + 60_000
  );
  user[
    config.userFields.changeEmailNewAddress
  ] = `change-email-${randomUUID()}@example.com`;
  await user.save();

  const response = await web
    .get(`/en/my-account/change-email/${token}`)
    .set('Accept', 'application/json');

  t.is(response.status, 400);
  t.is(response.body.message, phrases.LINK_EXPIRED_OR_INVALID);
});

test('confirms a pending change without a client-provided current email', async (t) => {
  const { newEmail, password, token, user, web } = t.context;
  const response = await web
    .post(`/en/my-account/change-email/${token}`)
    .set('Accept', 'application/json')
    .send({ password });

  t.is(response.status, 200);
  t.is(response.body.redirectTo, '/en');

  const updated = await Users.findById(user._id);
  t.is(updated.email, newEmail);
  t.is(updated[config.userFields.changeEmailToken], undefined);
  t.is(updated[config.userFields.changeEmailTokenExpiresAt], undefined);
  t.is(updated[config.userFields.changeEmailNewAddress], undefined);
});

//
// Resending the confirmation keeps the link already sent valid: a new token
// on every resend made the link in an earlier (or delayed) email fail, and
// the change stayed pending.
//
test('a resent confirmation keeps the earlier link working', async (t) => {
  const { newEmail, password, token, user, web } = t.context;

  const resent = await web
    .put('/en/my-account/profile/resend-email-change')
    .set('Accept', 'application/json')
    .send({});
  t.is(resent.status, 200);

  let updated = await Users.findById(user._id);
  t.is(updated[config.userFields.changeEmailToken], token);
  t.true(
    updated[config.userFields.changeEmailTokenExpiresAt].getTime() > Date.now()
  );

  // the link from the first email still confirms the change
  const page = await web
    .get(`/en/my-account/change-email/${token}`)
    .set('Accept', 'text/html');
  t.is(page.status, 200);

  const confirmed = await web
    .post(`/en/my-account/change-email/${token}`)
    .set('Accept', 'application/json')
    .send({ password });
  t.is(confirmed.status, 200);

  updated = await Users.findById(user._id);
  t.is(updated.email, newEmail);
  t.is(updated[config.userFields.changeEmailNewAddress], undefined);
});

test('a resend after the link expired sends a new link', async (t) => {
  const { token, user, web } = t.context;
  await Users.findByIdAndUpdate(user._id, {
    $set: {
      [config.userFields.changeEmailTokenExpiresAt]: new Date(Date.now() - 1000)
    }
  });

  const resent = await web
    .put('/en/my-account/profile/resend-email-change')
    .set('Accept', 'application/json')
    .send({});
  t.is(resent.status, 200);

  const updated = await Users.findById(user._id);
  t.not(updated[config.userFields.changeEmailToken], token);
  t.true(
    updated[config.userFields.changeEmailTokenExpiresAt].getTime() > Date.now()
  );
});

test('another change can be requested once the link expired, not before', async (t) => {
  const { password, user, web } = t.context;
  const email = `change-email-${randomUUID()}@example.com`;
  const request = () =>
    web
      .put('/en/my-account/profile')
      .set('Accept', 'application/json')
      .send({ email, password });

  let response = await request();
  t.is(response.status, 400);
  t.regex(response.body.message, /Please try again .*in a minute/);

  await Users.findByIdAndUpdate(user._id, {
    $set: {
      [config.userFields.changeEmailTokenExpiresAt]: new Date(Date.now() - 1000)
    }
  });
  response = await request();
  t.is(response.status, 200);
  const updated = await Users.findById(user._id);
  t.is(updated[config.userFields.changeEmailNewAddress], email);
});

test('an expired link opened in the browser leads to the pending change', async (t) => {
  const { token, user, web } = t.context;
  await Users.findByIdAndUpdate(user._id, {
    $set: {
      [config.userFields.changeEmailTokenExpiresAt]: new Date(Date.now() - 1000)
    }
  });

  const response = await web
    .get(`/en/my-account/change-email/${token}`)
    .set(
      'Accept',
      'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
    );
  t.is(response.status, 302);
  t.is(response.headers.location, '/en/my-account/profile');

  const profile = await web
    .get('/en/my-account/profile')
    .set('Accept', 'text/html');
  t.is(profile.status, 200);
  t.true(profile.text.includes(phrases.LINK_EXPIRED_OR_INVALID));
  t.true(profile.text.includes('resend-email-change'));
});

test('cannot change to another account’s Gmail address with dots or a plus tag', async (t) => {
  const { password, token, user, web } = t.context;
  const name = `gmailowner${randomUUID().replaceAll('-', '').slice(0, 8)}`;
  await t.context.userFactory
    .withState({ email: `${name}@gmail.com` })
    .create();
  const variant = `${name.slice(0, 5)}.${name.slice(5)}+mine@googlemail.com`;

  // when requesting the change
  await Users.updateOne(
    { _id: user._id },
    {
      $unset: {
        [config.userFields.changeEmailToken]: 1,
        [config.userFields.changeEmailTokenExpiresAt]: 1,
        [config.userFields.changeEmailNewAddress]: 1
      }
    }
  );
  let response = await web
    .put('/en/my-account/profile')
    .set('Accept', 'application/json')
    .send({ email: variant, password });
  t.is(response.status, 400);
  t.is(response.body.message, phrases.GMAIL_ACCOUNT_ALREADY_EXISTS);

  // and when confirming a change requested before the other account existed
  await Users.updateOne(
    { _id: user._id },
    {
      $set: {
        [config.userFields.changeEmailToken]: token,
        [config.userFields.changeEmailTokenExpiresAt]: new Date(
          Date.now() + 60_000
        ),
        [config.userFields.changeEmailNewAddress]: variant
      }
    }
  );
  response = await web
    .post(`/en/my-account/change-email/${token}`)
    .set('Accept', 'application/json')
    .send({ password });
  t.is(response.status, 400);
  t.is(response.body.message, phrases.GMAIL_ACCOUNT_ALREADY_EXISTS);
  const unchanged = await Users.findById(user._id);
  t.is(unchanged.email, user.email);
});

test('can change to a variant of your own Gmail address, and existing accounts can still be saved', async (t) => {
  const { user } = t.context;
  const name = `gmailself${randomUUID().replaceAll('-', '').slice(0, 8)}`;

  // (e.g. two accounts made before this check, for one Gmail account)
  const existing = await t.context.userFactory
    .withState({ email: `${name}@gmail.com` })
    .create();
  const duplicate = await t.context.userFactory.create();
  await Users.collection.updateOne(
    { _id: duplicate._id },
    { $set: { email: `${name.slice(0, 4)}.${name.slice(4)}@gmail.com` } }
  );
  existing[config.passport.fields.givenName] = 'Test';
  await t.notThrowsAsync(existing.save());

  // (changing to your own Gmail account in another form)
  const self = await Users.findById(user._id);
  self.email = `${name}x@gmail.com`;
  await self.save();
  self.email = `${name.slice(0, 3)}.${name.slice(3)}x+tag@gmail.com`;
  await t.notThrowsAsync(self.save());
});

test('the change link token is encrypted at rest, and one stored before still works', async (t) => {
  const { newEmail, password, token, user, web } = t.context;

  // (what a copy of the database holds)
  let stored = await Users.collection.findOne({ _id: user._id });
  t.not(stored[config.userFields.changeEmailToken], token);
  t.false(JSON.stringify(stored).includes(token));
  let response = await web
    .get(
      `/en/my-account/change-email/${
        stored[config.userFields.changeEmailToken]
      }`
    )
    .set('Accept', 'application/json');
  t.is(response.status, 400);

  // (as it was stored before)
  await Users.collection.updateOne(
    { _id: user._id },
    { $set: { [config.userFields.changeEmailToken]: token } }
  );
  response = await web
    .post(`/en/my-account/change-email/${token}`)
    .set('Accept', 'application/json')
    .send({ password });
  t.is(response.status, 200);
  stored = await Users.collection.findOne({ _id: user._id });
  t.is(stored.email, newEmail);
  t.falsy(stored[config.userFields.changeEmailToken]);
});

//
// A pending email change was asked for with the old password, so it ends
// when the password is changed or reset (the link stops working)
//
test('a pending change ends when the password is changed', async (t) => {
  const { password, token, user, web } = t.context;
  const newPassword = falso.randPassword();

  let response = await web
    .put('/en/my-account/profile')
    .set('Accept', 'application/json')
    .send({
      change_password: 'true',
      old_password: password,
      password: newPassword,
      confirm_password: newPassword
    });
  t.is(response.status, 200);

  response = await web
    .post(`/en/my-account/change-email/${token}`)
    .set('Accept', 'application/json')
    .send({ password: newPassword });
  t.is(response.status, 400);
  t.is(response.body.message, phrases.LINK_EXPIRED_OR_INVALID);

  const stored = await Users.findById(user._id);
  t.is(stored.email, user.email);
  t.falsy(stored[config.userFields.changeEmailToken]);
  t.falsy(stored[config.userFields.changeEmailNewAddress]);
});

test('a pending change ends when the password is reset', async (t) => {
  const { token, user, web } = t.context;
  const newPassword = falso.randPassword();
  const resetToken = randomUUID().replaceAll('-', '');
  await Users.collection.updateOne(
    { _id: user._id },
    {
      $set: {
        [config.userFields.resetToken]: hashToken(resetToken),
        [config.userFields.resetTokenExpiresAt]: new Date(Date.now() + 60_000)
      }
    }
  );

  let response = await web
    .post(`/en/reset-password/${resetToken}`)
    .set('Accept', 'application/json')
    .send({ email: user.email, password: newPassword });
  t.is(response.status, 200);

  response = await web
    .post(`/en/my-account/change-email/${token}`)
    .set('Accept', 'application/json')
    .send({ password: newPassword });
  t.is(response.status, 400);
  t.is(response.body.message, phrases.LINK_EXPIRED_OR_INVALID);

  const stored = await Users.findById(user._id);
  t.is(stored.email, user.email);
  t.falsy(stored[config.userFields.changeEmailToken]);
});
