/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The form of the home page, the FAQ and other public pages that adds a
// domain (see app/controllers/web/onboard.js)
//

const { randomUUID } = require('node:crypto');

const falso = require('@ngneat/falso');
const test = require('ava');

const utils = require('../utils');

const config = require('#config');
const { Domains, Users } = require('#models');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupFactories);
test.beforeEach(async (t) => {
  t.context.password = falso.randPassword();
  let user = await t.context.userFactory.make();
  user = await Users.register(user, t.context.password);
  user[config.userFields.hasSetPassword] = true;
  user[config.userFields.hasVerifiedEmail] = false;
  t.context.user = await user.save();
  t.context.webConfig = { turnstileEnabled: false };
  await utils.setupWebServer(t);
});
test.afterEach.always(utils.teardownWebServer);

function submit(t, domain) {
  return t.context.web
    .post('/en/faq')
    .set('Accept', 'application/json')
    .send({ email: t.context.user.email, domain });
}

test('an unverified account cannot add a second domain with the form', async (t) => {
  await utils.loginUser(t);
  const { user } = t.context;
  const count = () => Domains.countDocuments({ 'members.user': user._id });
  const first = `test-${randomUUID()}.example.com`;

  let res = await submit(t, first);
  t.is(res.status, 200);
  t.is(await count(), 1);

  const second = `test-${randomUUID()}.example.com`;
  res = await submit(t, second);
  t.is(res.body.redirectTo, `/en${config.verifyRoute}`);
  t.is(await count(), 1);

  // (the one it has can still be sent again)
  res = await submit(t, first);
  t.regex(res.body.redirectTo, new RegExp(`/my-account/domains/${first}`));

  await Users.updateOne(
    { _id: user._id },
    { $set: { [config.userFields.hasVerifiedEmail]: true } }
  );
  res = await submit(t, second);
  t.regex(res.body.redirectTo, new RegExp(`/my-account/domains/${second}`));
  t.is(await count(), 2);
});

test('a signed-out customer keeps the domain they typed', async (t) => {
  const res = await submit(t, 'example.com');
  t.is(res.body.redirectTo, '/en/my-account/domains/new?domain=example.com');
});
