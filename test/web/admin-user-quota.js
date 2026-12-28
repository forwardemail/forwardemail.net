/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// What an admin changes for a user in Admin > Users.
//
// A new per-alias quota applies at once: the cached quota of that user's
// aliases is cleared (not the admin's own).  Two-factor can be turned off for
// a user who lost it.
//

const crypto = require('node:crypto');

const falso = require('@ngneat/falso');
const pWaitFor = require('p-wait-for');
const test = require('ava');

const utils = require('../utils');

const config = require('#config');
const { Aliases, Users } = require('#models');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupFactories);
test.beforeEach(async (t) => {
  const password = falso.randPassword();
  let admin = await t.context.userFactory.make();
  admin = await Users.register(admin, password);
  admin.group = 'admin';
  admin[config.userFields.hasVerifiedEmail] = true;
  t.context.user = await admin.save();
  t.context.password = password;
  t.context.target = await t.context.userFactory.create();

  const domain = await t.context.domainFactory
    .withState({
      name: `quota-${crypto.randomUUID().slice(0, 8)}.example.com`,
      plan: 'free',
      members: [{ user: t.context.target._id, group: 'admin' }]
    })
    .create();
  t.context.domain = domain;
  t.context.alias = await t.context.aliasFactory
    .withState({
      user: t.context.target._id,
      domain: domain._id,
      recipients: [t.context.target.email]
    })
    .create();
  t.context.webConfig = {
    turnstileEnabled: false,
    passport: { providers: { otp: true } }
  };
  await utils.setupWebServer(t);
  await utils.loginUser(t);
});
test.afterEach.always(utils.teardownWebServer);

test("clears the quota cached for the user's aliases", async (t) => {
  const { web, target, alias } = t.context;
  const { client } = t.context._web;
  const key = `alias_quota_v3:${alias.id}`;
  await client.set(key, JSON.stringify({ maxQuotaPerAlias: 1 }));

  const res = await web
    .put(`/en/admin/users/${target.id}`)
    .set('Accept', 'application/json')
    .send({ max_quota_per_alias: '2GB' });
  t.is(res.status, 200);

  await pWaitFor(async () => !(await client.get(key)), { timeout: 10_000 });
  t.pass();
});

test('turns off two-factor for a user who asked for account recovery', async (t) => {
  const { web, target } = t.context;
  const { otpEnabled } = config.passport.fields;
  const { pendingRecovery } = config.userFields;
  await Users.updateOne(
    { _id: target._id },
    { $set: { [otpEnabled]: true, [pendingRecovery]: true } }
  );
  const path = `/en/admin/users/${target.id}`;
  const save = async (value) => {
    const res = await web
      .put(path)
      .set('Accept', 'application/json')
      .send({ email: target.email, ...value });
    t.is(res.status, 200);
    return Users.findById(target._id).lean().exec();
  };

  // the values the form sends: always "false", then "true" if it is checked
  const page = await web.get(path).set('Accept', 'text/html');
  const inputs = page.text.match(
    new RegExp(`<input[^>]*name="${otpEnabled}"[^>]*>`, 'g')
  );
  t.is(inputs.length, 2);
  t.regex(inputs[0], /type="hidden".*value="false"/);
  t.regex(inputs[1], /type="checkbox".*value="true"/);

  // checked, or not in the form at all: nothing changes
  for (const value of [{ [otpEnabled]: ['false', 'true'] }, {}]) {
    const user = await save(value);
    t.true(user[otpEnabled]);
    t.true(user[pendingRecovery]);
  }

  // unchecked
  const user = await save({ [otpEnabled]: 'false' });
  t.false(user[otpEnabled]);
  t.false(user[pendingRecovery]);
});

test('turns off what is unchecked in the form of an alias', async (t) => {
  const { web } = t.context;
  const { alias, domain } = t.context;
  const url = `/en/admin/domains/${domain.id}/aliases/${alias.id}`;
  const read = () => Aliases.findById(alias._id).lean().exec();
  const put = (body) =>
    web.put(url).set('Accept', 'application/json').send(body);

  // (nothing but the suspension changes with its button)
  await Aliases.updateOne(
    { _id: alias._id },
    { $set: { is_enabled: true, has_wkd_disabled: true } }
  );
  let res = await put({ smtp_suspended_sent_at: 'true' });
  t.is(res.status, 200);
  let fresh = await read();
  t.true(fresh.is_smtp_suspended);
  t.true(fresh.is_enabled);
  t.true(fresh.has_wkd_disabled);

  // (the form of a vanity domain does not have the other settings)
  res = await put({ recipients: alias.recipients.join(', ') });
  t.is(res.status, 200);
  fresh = await read();
  t.false(fresh.is_enabled);
  t.true(fresh.has_wkd_disabled);

  res = await put({
    is_enabled: 'true',
    recipients: alias.recipients.join(', '),
    public_key: '',
    smime_certificate: '',
    vacation_responder_subject: ''
  });
  t.is(res.status, 200);
  fresh = await read();
  t.true(fresh.is_enabled);
  t.false(fresh.has_wkd_disabled);
});
