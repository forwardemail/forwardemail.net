/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The forwarding configuration of a domain, as the MX server reads it for a
// recipient: an alias by its name, a regular expression, the catch-all, and
// none of them for a user who is banned (asked of the database for the users
// of the aliases found, not read from a cached list of every banned user).
//

const { randomUUID } = require('node:crypto');

const dayjs = require('dayjs-with-plugins');
const ms = require('ms');
const sinon = require('sinon');
const test = require('ava');
const Redis = require('ioredis-mock');

const utils = require('../utils');

const config = require('#config');
const getForwardingConfiguration = require('#helpers/get-forwarding-configuration');
const { Aliases, Users } = require('#models');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupFactories);

async function paidUser(t, state = {}) {
  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate(),
      [config.userFields.hasVerifiedEmail]: true,
      ...state
    })
    .create();
  await t.context.paymentFactory
    .withState({
      user: user._id,
      amount: 300,
      invoice_at: dayjs().startOf('day').toDate(),
      method: 'free_beta_program',
      duration: ms('30d'),
      plan: user.plan,
      kind: 'one-time'
    })
    .create();
  return user.save();
}

// (a domain with members is on the team plan)
function createDomain(t, members, state = {}) {
  return t.context.domainFactory
    .withState({
      name: `forward-${randomUUID()}.example.com`,
      members,
      plan: 'team',
      has_mx_record: true,
      has_txt_record: true,
      skip_verification: true,
      ...state
    })
    .create();
}

function createAlias(t, { user, domain, name }) {
  return t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      name,
      recipients: [`${name.replace(/\W/g, '') || 'catchall'}@example.net`],
      has_imap: false
    })
    .create();
}

async function ban(user) {
  await Users.updateOne(
    { _id: user._id },
    { $set: { [config.userFields.isBanned]: true } }
  );
}

async function getMapping(domain, username, client = new Redis()) {
  const body = await getForwardingConfiguration({
    verificationRecord: domain.verification_record,
    username,
    client
  });
  return body.mapping || [];
}

test.beforeEach(async (t) => {
  const admin = await paidUser(t, { plan: 'team' });
  const member = await paidUser(t);
  const domain = await createDomain(t, [
    { user: admin._id, group: 'admin' },
    { user: member._id, group: 'user' }
  ]);

  for (const name of ['orders', '/^help-(.*)$/', '*'])
    await createAlias(t, { user: admin, domain, name });
  await createAlias(t, { user: member, domain, name: 'jane' });
  Object.assign(t.context, { member, domain });
});

test('an alias, a regular expression and the catch-all each get their mail', async (t) => {
  const { domain } = t.context;
  const orders = await getMapping(domain, 'orders');
  t.true(orders.includes('orders:orders@example.net'));

  const support = await getMapping(domain, 'help-billing');
  t.true(
    support.some((value) => value.includes('help@example.net')),
    `mapping: ${JSON.stringify(support)}`
  );

  const other = await getMapping(domain, 'someone-else');
  t.true(other.includes('catchall@example.net'));
  t.false(other.some((value) => value.startsWith('orders:')));
});

test("a banned user's alias gets no mail, and the others are not affected", async (t) => {
  const { domain, member } = t.context;
  const before = await getMapping(domain, 'jane');
  t.true(before.includes('jane:jane@example.net'));

  await ban(member);
  const after = await getMapping(domain, 'jane');
  t.false(after.includes('jane:jane@example.net'));
  // (the name falls through to the catch-all of the domain's admin)
  t.true(after.includes('catchall@example.net'));
  const orders = await getMapping(domain, 'orders');
  t.true(orders.includes('orders:orders@example.net'));
});

test('a ban is seen at once, whatever an older cached list says', async (t) => {
  const { domain, member } = t.context;
  // (the cached list of every banned user, as it was before the ban)
  const client = new Redis();
  await client.set('banned_user_ids', JSON.stringify([]));

  await ban(member);
  const mapping = await getMapping(domain, 'jane', client);
  t.false(mapping.includes('jane:jane@example.net'));
});

test('a vanity domain forwards only for paid users who are not banned', async (t) => {
  const owner = await paidUser(t, { group: 'admin', plan: 'team' });
  const paid = await paidUser(t);
  const banned = await paidUser(t);
  const unpaid = await paidUser(t);
  const vanity = await createDomain(
    t,
    [
      { user: owner._id, group: 'admin' },
      { user: paid._id, group: 'user' },
      { user: banned._id, group: 'user' },
      { user: unpaid._id, group: 'user' }
    ],
    { name: `vanity-${randomUUID()}.example.com`, is_global: true }
  );

  for (const [user, name] of [
    [paid, 'alice'],
    [banned, 'bobby'],
    [unpaid, 'carol']
  ])
    await createAlias(t, { user, domain: vanity, name });
  await ban(banned);
  // (no longer paid: a vanity alias is made by a paid user only)
  await Users.updateOne({ _id: unpaid._id }, { $set: { plan: 'free' } });

  const results = {};

  for (const name of ['alice', 'bobby', 'carol'])
    results[name] = await getMapping(vanity, name);
  t.deepEqual(results, {
    alice: ['alice:alice@example.net'],
    bobby: [],
    carol: []
  });
});

test('an alias with WKD lookup disabled has it disabled for its mail', async (t) => {
  const { domain } = t.context;
  const lookup = async () => {
    const body = await getForwardingConfiguration({
      verificationRecord: domain.verification_record,
      username: 'orders',
      client: new Redis()
    });
    return body.alias_has_wkd_disabled;
  };

  t.false(await lookup());
  await Aliases.updateOne(
    { domain: domain._id, name: 'orders' },
    { $set: { has_wkd_disabled: true } }
  );
  t.true(await lookup());
});

test('a vacation responder replies until the end of its end date', async (t) => {
  const { domain } = t.context;
  await domain.constructor.updateOne(
    { _id: domain._id },
    { $set: { has_smtp: true } }
  );
  const lookup = async (startDate, endDate) => {
    const alias = await Aliases.findOne({ domain: domain._id, name: 'orders' });
    alias.vacation_responder = {
      is_enabled: true,
      start_date: startDate,
      end_date: endDate,
      subject: 'Away',
      message: 'Away'
    };
    await alias.save();
    const body = await getForwardingConfiguration({
      verificationRecord: domain.verification_record,
      username: 'orders',
      client: new Redis()
    });
    return Boolean(body.vacation_responder);
  };

  const today = dayjs().startOf('day').toDate();
  const yesterday = dayjs().subtract(1, 'day').startOf('day').toDate();
  t.true(await lookup(yesterday, today));
  // (an absence of one day)
  t.true(await lookup(today, today));
  t.false(await lookup(yesterday, yesterday));
});

test.serial(
  'only the aliases that can match are read for a domain with a catch-all',
  async (t) => {
    const { domain } = t.context;
    await Aliases.deleteOne({ domain: domain._id, name: /^\// });
    await domain.constructor.updateOne(
      { _id: domain._id },
      { $set: { has_catchall: true, has_regex: false } }
    );
    const find = sinon.spy(Aliases, 'find');
    t.teardown(() => find.restore());
    t.deepEqual(await getMapping(domain, 'orders'), [
      'orders:orders@example.net',
      'catchall@example.net'
    ]);
    t.deepEqual(await getMapping(domain, 'someone-else'), [
      'catchall@example.net'
    ]);
    const queries = find
      .getCalls()
      .map(({ args: [query] }) => query)
      .filter((query) => String(query?.domain) === String(domain._id));
    t.deepEqual(
      queries.map((query) => query.name),
      [{ $in: ['orders', '*'] }, { $in: ['someone-else', '*'] }]
    );
  }
);
