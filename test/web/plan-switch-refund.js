/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// A new customer who pays for one paid plan and switches to the other
// within 30 days is refunded what they paid for the first one
// (helpers/refund-plan-switch.js): on the page the checkout returns them
// to, also when the webhook of the payment switched the plan before they
// got there, and by the job (jobs/refund-plan-switches.js) when they never
// came back to it. Stripe is answered locally.
//

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const process = require('node:process');

const dayjs = require('dayjs-with-plugins');
const falso = require('@ngneat/falso');
const mongoose = require('mongoose');
const ms = require('ms');
const sinon = require('sinon');
const test = require('ava');

const utils = require('../utils');

const config = require('#config');
const refundPlanSwitch = require('#helpers/refund-plan-switch');
const stripe = require('#helpers/stripe');
const { Payments, Users } = require('#models');

const { STRIPE_MAPPING, STRIPE_PRODUCTS } = config.payments;
const TEAM_PRODUCT = Object.keys(STRIPE_PRODUCTS).find(
  (id) => STRIPE_PRODUCTS[id] === 'team'
);
const ROOT = path.join(__dirname, '..', '..');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupFactories);
test.beforeEach(async (t) => {
  t.context.password = falso.randPassword();
  let user = await t.context.userFactory.make();
  user = await Users.register(user, t.context.password);
  user[config.userFields.hasSetPassword] = true;
  user[config.userFields.hasVerifiedEmail] = true;
  user[config.userFields.stripeCustomerID] = `cus_${user.id}`;
  t.context.user = await user.save();
  await utils.setupWebServer(t);
  await utils.loginUser(t);
});
test.afterEach.always(() => {
  sinon.restore();
});
test.afterEach.always(utils.teardownWebServer);

// a payment made by card `daysAgo` days ago
function pay(user, plan, daysAgo, extra = {}) {
  const id = `${plan}_${user.id}_${daysAgo}`;
  return Payments.create({
    user: user._id,
    amount: plan === 'team' ? 10_800 : 3600,
    amount_refunded: 0,
    duration: ms('1y'),
    invoice_at: dayjs().subtract(daysAgo, 'days').toDate(),
    method: 'visa',
    plan,
    kind: 'one-time',
    stripe_payment_intent_id: `pi_${id}`,
    stripe_session_id: `cs_test_${id}`,
    ...extra
  });
}

// the customer signed up for Enhanced Protection `daysAgo` days ago
async function onEnhancedProtection(t, daysAgo = 1) {
  const { user } = t.context;
  const payment = await pay(user, 'enhanced_protection', daysAgo);
  user.plan = 'enhanced_protection';
  user[config.userFields.planSetAt] = payment.invoice_at;
  // (the plan runs until what was paid for it runs out)
  await user.save();
  return payment;
}

// what the webhook of a payment for Team does: the payment, and the plan
async function webhookSwitchesToTeam(t) {
  const { user } = t.context;
  const payment = await pay(user, 'team', 0);
  user.plan = 'team';
  user[config.userFields.planSetAt] = payment.invoice_at;
  await user.save();
  return payment;
}

// Stripe's answers for the checkout session of `payment`
function mockCheckout(t, payment) {
  sinon.stub(stripe.checkout.sessions, 'retrieve').resolves({
    id: payment.stripe_session_id,
    customer: t.context.user[config.userFields.stripeCustomerID],
    mode: 'payment',
    payment_status: 'paid',
    payment_intent: payment.stripe_payment_intent_id,
    client_reference_id: `REF-${payment.id}`,
    amount_total: payment.amount
  });
  sinon.stub(stripe.checkout.sessions, 'listLineItems').resolves({
    data: [
      {
        price: {
          id: STRIPE_MAPPING.team['one-time']['1y'],
          product: TEAM_PRODUCT
        }
      }
    ]
  });
  sinon.stub(stripe.paymentIntents, 'retrieve').resolves({
    id: payment.stripe_payment_intent_id,
    status: 'succeeded',
    created: dayjs(payment.invoice_at).unix(),
    payment_method: 'pm_1'
  });
  sinon.stub(stripe.paymentMethods, 'retrieve').resolves({
    type: 'card',
    card: { brand: 'visa', exp_month: 1, exp_year: 2099, last4: '4242' }
  });
}

function mockRefunds() {
  return sinon.stub(stripe.refunds, 'create').resolves({ status: 'succeeded' });
}

function backFromCheckout(t, payment) {
  return t.context.web
    .get('/en/my-account/billing/upgrade')
    .query({ plan: 'team', session_id: payment.stripe_session_id });
}

async function assertRefunded(t, refunds, first, second) {
  t.is(refunds.callCount, 1);
  t.is(
    refunds.firstCall.args[0].payment_intent,
    first.stripe_payment_intent_id
  );
  const [was, is] = await Promise.all([
    Payments.findById(first._id).lean().exec(),
    Payments.findById(second._id).lean().exec()
  ]);
  t.is(was.amount_refunded, 3600);
  t.truthy(was.refunded_at);
  // what they paid for the plan they keep stays
  t.falsy(is.amount_refunded);
  const user = await Users.findById(t.context.user._id).lean().exec();
  t.is(user.plan, 'team');
  t.true(new Date(user[config.userFields.planExpiresAt]) > new Date());
}

test.serial(
  'the first plan is refunded when the webhook switched the plan before the customer was back',
  async (t) => {
    const first = await onEnhancedProtection(t);
    const second = await webhookSwitchesToTeam(t);
    mockCheckout(t, second);
    const refunds = mockRefunds();

    const res = await backFromCheckout(t, second);
    t.is(res.status, 302);
    await assertRefunded(t, refunds, first, second);

    // and they are told so
    const page = await t.context.web.get(res.headers.location);
    t.regex(page.text, /total refunded amount of .*\$36\.00/);
  }
);

test.serial(
  'the first plan is refunded when the customer is back before the webhook',
  async (t) => {
    const first = await onEnhancedProtection(t);
    // (the page records the payment itself)
    const { user } = t.context;
    const id = `team_${user.id}_0`;
    const second = {
      id,
      amount: 10_800,
      invoice_at: new Date(),
      stripe_payment_intent_id: `pi_${id}`,
      stripe_session_id: `cs_test_${id}`
    };
    mockCheckout(t, second);
    const refunds = mockRefunds();

    const res = await backFromCheckout(t, second);
    t.is(res.status, 302);
    const payment = await Payments.findOne({
      stripe_session_id: second.stripe_session_id
    });
    t.truthy(payment);
    await assertRefunded(t, refunds, first, payment);
  }
);

test.serial('nothing is refunded twice', async (t) => {
  const first = await onEnhancedProtection(t);
  const second = await webhookSwitchesToTeam(t);
  const refunds = mockRefunds();

  const once = await refundPlanSwitch(t.context.user);
  const twice = await refundPlanSwitch(t.context.user);
  t.is(once.length, 1);
  t.is(twice.length, 0);
  await assertRefunded(t, refunds, first, second);
});

test.serial(
  'a customer of more than 30 days who switches is not refunded',
  async (t) => {
    await onEnhancedProtection(t, 45);
    await webhookSwitchesToTeam(t);
    const refunds = mockRefunds();

    t.deepEqual(await refundPlanSwitch(t.context.user), []);
    t.is(refunds.callCount, 0);
  }
);

test.serial(
  'a plan that was not paid for (a conversion of the time left) refunds nothing',
  async (t) => {
    await onEnhancedProtection(t);
    const { user } = t.context;
    await pay(user, 'team', 0, {
      method: 'plan_conversion',
      stripe_payment_intent_id: undefined,
      stripe_session_id: undefined
    });
    user.plan = 'team';
    await user.save();
    const refunds = mockRefunds();

    t.deepEqual(await refundPlanSwitch(user), []);
    t.is(refunds.callCount, 0);
  }
);

test.serial('a second payment for the same plan refunds nothing', async (t) => {
  await onEnhancedProtection(t);
  await pay(t.context.user, 'enhanced_protection', 0);
  const refunds = mockRefunds();

  t.deepEqual(await refundPlanSwitch(t.context.user), []);
  t.is(refunds.callCount, 0);
});

test.serial(
  'an account that was given credit for a switch before is refunded nothing',
  async (t) => {
    await onEnhancedProtection(t);
    await pay(t.context.user, 'enhanced_protection', 1, {
      method: 'plan_conversion',
      stripe_payment_intent_id: undefined,
      stripe_session_id: undefined
    });
    await webhookSwitchesToTeam(t);
    const refunds = mockRefunds();

    t.deepEqual(await refundPlanSwitch(t.context.user), []);
    t.is(refunds.callCount, 0);
  }
);

test.serial(
  'a payment that was refunded in part, or in full, is left alone',
  async (t) => {
    const first = await onEnhancedProtection(t);
    await Payments.updateOne(
      { _id: first._id },
      { $set: { amount_refunded: 1000 } }
    );
    await webhookSwitchesToTeam(t);
    const refunds = mockRefunds();

    t.deepEqual(await refundPlanSwitch(t.context.user), []);
    t.is(refunds.callCount, 0);
  }
);

test.serial(
  'a payment for the other plan made after the switch is left alone',
  async (t) => {
    const { user } = t.context;
    // Team 2 days ago, which the account is on, and Enhanced Protection today
    const team = await pay(user, 'team', 2);
    user.plan = 'team';
    user[config.userFields.planSetAt] = team.invoice_at;
    await user.save();
    await pay(user, 'enhanced_protection', 0);
    const refunds = mockRefunds();

    t.deepEqual(await refundPlanSwitch(user), []);
    t.is(refunds.callCount, 0);
  }
);

test.serial(
  'an account on the free plan, or with requests for removal from the denylist, is refunded nothing',
  async (t) => {
    await onEnhancedProtection(t);
    await webhookSwitchesToTeam(t);
    const { user } = t.context;
    const refunds = mockRefunds();

    user[config.userFields.hasDenylistRequests] = true;
    t.deepEqual(await refundPlanSwitch(user), []);
    user[config.userFields.hasDenylistRequests] = false;
    user.plan = 'free';
    t.deepEqual(await refundPlanSwitch(user), []);
    t.is(refunds.callCount, 0);
  }
);

test.serial(
  'a customer whose first payment is 31 days old is refunded nothing, and one of 29 days is',
  async (t) => {
    const first = await onEnhancedProtection(t, 31);
    await webhookSwitchesToTeam(t);
    const refunds = mockRefunds();
    t.deepEqual(await refundPlanSwitch(t.context.user), []);
    t.is(refunds.callCount, 0);

    await Payments.updateOne(
      { _id: first._id },
      { $set: { invoice_at: dayjs().subtract(29, 'days').toDate() } }
    );
    const refunded = await refundPlanSwitch(t.context.user);
    t.is(refunded.length, 1);
    t.is(refunds.callCount, 1);
  }
);

// runs the job once, with Stripe answering that each refund succeeded, and
// returns the payment intents it asked Stripe to refund
async function runJob(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refund-plan-switches-'));
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'refunds.ndjson');
  const preload = path.join(dir, 'preload.js');
  fs.writeFileSync(
    preload,
    `
const fs = require('node:fs');
require(${JSON.stringify(path.join(ROOT, 'helpers', 'polyfill-towellformed'))});
require(${JSON.stringify(path.join(ROOT, 'config', 'env'))});
const stripe = require(${JSON.stringify(
      path.join(ROOT, 'helpers', 'stripe.js')
    )});
stripe.refunds.create = async (data) => {
  fs.appendFileSync(${JSON.stringify(out)}, data.payment_intent + '\\n');
  return { status: 'succeeded' };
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
        path.join(ROOT, 'jobs', 'refund-plan-switches.js')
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
  return fs.readFileSync(out, 'utf8').trim().split('\n');
}

test.serial(
  'the job refunds the first plan of a customer who never came back from the checkout',
  async (t) => {
    const first = await onEnhancedProtection(t);
    await webhookSwitchesToTeam(t);

    // (other tests of this file leave customers behind, who are owed nothing)
    const refunded = await runJob(t);
    t.true(refunded.includes(first.stripe_payment_intent_id));
    t.is(refunded.filter((id) => id.includes(t.context.user.id)).length, 1);
    const was = await Payments.findById(first._id).lean().exec();
    t.is(was.amount_refunded, 3600);

    // and nothing the next time it runs
    t.deepEqual(await runJob(t), []);
  }
);
