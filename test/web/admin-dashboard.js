/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const dayjs = require('dayjs-with-plugins');
const falso = require('@ngneat/falso');
const ms = require('ms');
const test = require('ava');

const utils = require('../utils');

const config = require('#config');
const { Users } = require('#models');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupFactories);
test.beforeEach(async (t) => {
  t.context.password = falso.randPassword();
  const user = await Users.register(
    await t.context.userFactory.make(),
    t.context.password
  );
  user.group = 'admin';
  user[config.userFields.hasVerifiedEmail] = true;
  t.context.user = await user.save();
  await utils.setupWebServer(t);
  await utils.loginUser(t);
});
test.afterEach.always(utils.teardownWebServer);

test('a plan change is counted once, not again with every later payment', async (t) => {
  // the plans of the payments of a user, by days ago
  async function pay(payments) {
    const user = await t.context.userFactory.create();
    for (const [days, plan] of payments) {
      await t.context.paymentFactory
        .withState({
          user: user._id,
          amount: plan === 'team' ? 900 : 300,
          invoice_at: dayjs().subtract(days, 'day').toDate(),
          method: 'card',
          duration: ms('30d'),
          plan,
          kind: 'one-time'
        })
        .create();
    }
  }

  const [ep, team] = ['enhanced_protection', 'team'];
  // changed long ago, and paid twice in the last 30 days
  await pay([
    [100, ep],
    [70, team],
    [25, team],
    [5, team]
  ]);
  await pay([
    [100, team],
    [70, ep],
    [25, ep],
    [5, ep]
  ]);
  // changed in the last 30 days
  await pay([
    [40, ep],
    [20, team],
    [5, team]
  ]);
  await pay([
    [40, ep],
    [10, team]
  ]);
  await pay([
    [100, ep],
    [40, team],
    [10, ep]
  ]);
  // back on the plan it had
  await pay([
    [40, team],
    [20, ep],
    [10, team]
  ]);

  const res = await t.context.web
    .get('/en/admin')
    .set('Accept', 'application/json');
  t.is(res.status, 200);
  const valueOf = (selector) =>
    res.body.metrics.find((metric) => metric.selector === selector).value;
  t.is(valueOf('#metrics-upgrades'), '2');
  t.is(valueOf('#metrics-downgrades'), '1');
});
