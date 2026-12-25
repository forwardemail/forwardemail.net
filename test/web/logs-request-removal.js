/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// My Account > Logs > Detail adds a button to the denylist removal page if
// available (similar to the Logs list itself).
//

const { randomUUID } = require('node:crypto');

const dayjs = require('dayjs-with-plugins');
const falso = require('@ngneat/falso');
const mongoose = require('mongoose');
const ms = require('ms');
const Redis = require('ioredis-mock');
const test = require('ava');

const utils = require('../utils');

const config = require('#config');
const env = require('#config/env');
const { Logs, Users } = require('#models');

const REMOVAL_URL = 'https://forwardemail.net/denylist?q=shop.example';

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupFactories);
test.beforeEach(async (t) => {
  t.context.password = falso.randPassword();
  let user = await t.context.userFactory.make();
  user = await Users.register(user, t.context.password);
  user[config.userFields.hasSetPassword] = true;
  user[config.userFields.hasVerifiedEmail] = true;
  user.plan = 'enhanced_protection';
  user[config.userFields.planSetAt] = dayjs().startOf('day').toDate();
  t.context.user = await user.save();
  await t.context.paymentFactory
    .withState({
      user: user._id,
      amount: 300,
      invoice_at: dayjs().startOf('day').toDate(),
      method: 'free_beta_program',
      duration: ms('30d'),
      plan: 'enhanced_protection',
      kind: 'one-time'
    })
    .create();

  t.context.webRedis = new Redis({ keyPrefix: randomUUID() });
  await utils.setupWebServer(t);
  await utils.loginUser(t);

  t.context.domain = await t.context.domainFactory
    .withState({
      name: `own-${randomUUID()}.example.com`,
      members: [{ user: t.context.user._id, group: 'admin' }],
      plan: 'enhanced_protection',
      skip_verification: true
    })
    .create();
});
test.afterEach.always(utils.teardownWebServer);

// a log of a message our MX server deferred with a `DenylistError`
async function createLog(t, denylistValue, message) {
  const _id = new mongoose.Types.ObjectId();
  await Logs.collection.insertOne({
    _id,
    id: _id.toString(),
    hash: randomUUID(),
    is_restricted: true,
    domains: [t.context.domain._id],
    domains_checked_at: new Date(),
    created_at: new Date(),
    updated_at: new Date(),
    message,
    err: { name: 'DenylistError', responseCode: 421, denylistValue, message },
    meta: {
      level: 'error',
      app: { hostname: env.MX1_HOST },
      session: {
        envelope: {
          mailFrom: { address: 'orders@shop.example' },
          rcptTo: [{ address: `alice@${t.context.domain.name}` }]
        }
      }
    }
  });
  return _id.toString();
}

test('the details of a denylisted message link to its removal request', async (t) => {
  const { web } = t.context;
  // (as `createDenylistError` in `helpers/is-denylisted.js` writes it)
  const id = await createLog(
    t,
    'shop.example',
    `The domain shop.example is denylisted by https://forwardemail.net ; To request removal, you must visit ${REMOVAL_URL} ;`
  );
  const res = await web.get(`/en/my-account/logs/${id}`);
  t.is(res.status, 200);
  t.true(res.text.includes('Denylisted Address'));
  t.true(res.text.includes(`href="${REMOVAL_URL}"`));
  t.true(res.text.includes('Request Removal'));
});

test('a message refused for a list that is not ours has no removal request', async (t) => {
  const { web } = t.context;
  // (as `helpers/is-backscatterer.js` writes it)
  const id = await createLog(
    t,
    '192.0.2.40',
    'MAIL FROM missing or has a mailer-daemon like From header, and the IP 192.0.2.40 is listed at https://www.backscatterer.org/index.php?target=test&ip=192.0.2.40 ;'
  );
  const res = await web.get(`/en/my-account/logs/${id}`);
  t.is(res.status, 200);
  t.true(res.text.includes('Denylisted Address'));
  t.false(res.text.includes('Request Removal'));
});
