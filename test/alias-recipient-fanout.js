/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const Redis = require('@ladjs/redis');
const dayjs = require('dayjs-with-plugins');
const ms = require('ms');
const sharedConfig = require('@ladjs/shared-config');
const test = require('ava');
const IORedisMock = require('ioredis-mock');

// (the emails sent are kept, and sent as before: set before anything below
//  loads the helper)

const sendEmail = require('#helpers/email');

const emails = [];
require.cache[require.resolve('#helpers/email')].exports = (options) => {
  emails.push(options);
  return sendEmail(options);
};

// eslint-disable-next-line import/order
const utils = require('./utils');
const config = require('#config');
const Aliases = require('#models/aliases');
const Domains = require('#models/domains');
const Users = require('#models/users');
const createTangerine = require('#helpers/create-tangerine');
const logger = require('#helpers/logger');

const client = new IORedisMock();
client.setMaxListeners(0);
const resolver = createTangerine(client);

// the same Redis the alias model uses for its once-every-30-days admin alert
const redis = new Redis(sharedConfig('BREE').redis, logger);

test.before(utils.setupMongoose);
test.after.always(async () => {
  await utils.teardownMongoose();
  redis.disconnect();
});
test.beforeEach(utils.setupApiServer);
test.beforeEach(utils.setupFactories);
test.afterEach.always(utils.teardownApiServer);

// the verification record of a domain, as its DNS holds it
function verify(domain) {
  return resolver.options.cache.mset(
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
}

async function setup(t, userState = {}, domainState = {}) {
  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate(),
      ...userState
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
  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      resolver,
      ignore_mx_check: true,
      has_txt_record: true,
      ...domainState
    })
    .create();
  if (!domainState.name) await verify(domain);
  await redis.del(`recipient_fanout:${user._id}`);
  return { user, domain };
}

// `count` distinct Gmail addresses starting at `start`
function gmail(start, count) {
  return Array.from(
    { length: count },
    (_, i) => `fanout.${start + i}.${Date.now()}@gmail.com`
  );
}

// (created directly, so the model's own error is what is thrown)
let counter = 0;
function createAlias(user, domain, recipients, state = {}) {
  const alias = new Aliases({
    user: user._id,
    domain: domain._id,
    // (digits, so it is never a reserved word)
    name: `n${Date.now()}${counter++}`,
    recipients,
    ...state
  });
  // (the resolver with the DNS of this test)
  alias.$locals.resolver = resolver;
  return alias.save();
}

// 5 aliases with 10 outside recipients each (the limit of 50)
async function fillToLimit(user, domain) {
  const recipients = [];
  for (let i = 0; i < 5; i++) {
    const list = gmail(i * 10, 10);
    recipients.push(...list);

    await createAlias(user, domain, list);
  }

  return recipients;
}

test('refuses new outside recipients past 50 for an account without KYC and alerts admins once', async (t) => {
  const { user, domain } = await setup(t);
  await fillToLimit(user, domain);

  const err = await t.throwsAsync(createAlias(user, domain, gmail(100, 10)));
  t.regex(err.message, /at most .*50.* addresses outside their own/);
  t.is(await Aliases.countDocuments({ user: user._id }), 5);

  // admins are alerted once, and not again for 30 days
  // (the alert is sent in the background, so wait for it)
  const key = `recipient_fanout:${user._id}`;
  let ttl = -2;
  for (let i = 0; i < 50 && ttl < 0; i++) {
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });

    ttl = await redis.pttl(key);
  }

  t.true(ttl > ms('29d') && ttl <= ms('30d'));
  await t.throwsAsync(createAlias(user, domain, gmail(200, 1)));
  t.true((await redis.pttl(key)) <= ttl);

  // (our alerts address is told, once)
  const alerts = emails.filter((email) =>
    email.message.subject.includes(user.email)
  );
  t.is(alerts.length, 1);
  t.is(alerts[0].message.to, config.alertsEmail);
  t.true(alerts[0].message.subject.startsWith('Recipient fan-out blocked'));
});

test('recipients the account already forwards to, and its own domains, do not count', async (t) => {
  const { user, domain } = await setup(t);
  const recipients = await fillToLimit(user, domain);

  // already known outside recipients
  await t.notThrowsAsync(createAlias(user, domain, recipients.slice(0, 10)));

  // the domain itself and its subdomains
  await t.notThrowsAsync(
    createAlias(user, domain, [
      `a@${domain.name}`,
      `b@${domain.name}`,
      `c@team.${domain.name}`
    ])
  );

  // an alias already over the limit still saves when no recipient is added
  const alias = await Aliases.findOne({ user: user._id });
  alias.description = 'updated';
  await t.notThrowsAsync(alias.save());

  // but not with one more outside recipient
  await t.throwsAsync(createAlias(user, domain, gmail(300, 1)));
});

test('aliases with recipient verification and accounts that passed KYC are not limited', async (t) => {
  {
    const { user, domain } = await setup(t);
    await fillToLimit(user, domain);
    await t.notThrowsAsync(
      createAlias(user, domain, gmail(100, 10), {
        has_recipient_verification: true
      })
    );
  }

  {
    const { user, domain } = await setup(t, { has_passed_kyc: true });
    await fillToLimit(user, domain);
    await t.notThrowsAsync(createAlias(user, domain, gmail(100, 10)));
    await t.notThrowsAsync(
      createAlias(user, domain, ['team@groups.outlook.com'])
    );
  }
});

test('turning recipient verification off does not let unconfirmed recipients through', async (t) => {
  const { user, domain } = await setup(t);
  await fillToLimit(user, domain);
  const alias = await createAlias(user, domain, gmail(100, 10), {
    has_recipient_verification: true
  });
  alias.has_recipient_verification = false;
  const err = await t.throwsAsync(alias.save());
  t.regex(err.message, /at most .*50/);
  // nor can another alias reuse those unconfirmed recipients
  await t.throwsAsync(createAlias(user, domain, gmail(100, 10)));
});

test('parallel requests can not each pass the limit', async (t) => {
  const { user, domain } = await setup(t);
  const results = await Promise.allSettled(
    Array.from({ length: 8 }, (_, i) =>
      createAlias(user, domain, gmail(i * 10, 10))
    )
  );
  t.is(results.filter((r) => r.status === 'fulfilled').length, 5);
  t.is(await Aliases.countDocuments({ user: user._id }), 5);
});

test('a save that fails after the check does not hold up the next one', async (t) => {
  const { user, domain } = await setup(t);
  // (refused after the check, as it forwards to itself)
  const err = await t.throwsAsync(
    createAlias(user, domain, [`loop@${domain.name}`, ...gmail(0, 1)], {
      name: 'loop'
    })
  );
  t.notRegex(err.message, /at most|group addresses/);
  const start = Date.now();
  await t.notThrowsAsync(createAlias(user, domain, gmail(1, 1)));
  t.true(Date.now() - start < 5000);
});

test('accounts older than 30 days are not limited', async (t) => {
  const { user, domain } = await setup(t);
  // (on the collection, as Mongoose keeps `created_at` immutable)
  await Users.collection.updateOne(
    { _id: user._id },
    { $set: { created_at: dayjs().subtract(31, 'days').toDate() } }
  );
  await fillToLimit(user, domain);
  await t.notThrowsAsync(createAlias(user, domain, gmail(100, 10)));
});

test('refuses group addresses for an account without KYC', async (t) => {
  const { user, domain } = await setup(t);
  for (const address of ['team@groups.outlook.com', 'Team@GoogleGroups.com']) {
    const err = await t.throwsAsync(
      createAlias(user, domain, [address], {
        has_recipient_verification: true
      })
    );
    t.regex(err.message, /group addresses/);
  }

  // once the account has passed KYC they are allowed
  await Users.updateOne({ _id: user._id }, { $set: { has_passed_kyc: true } });
  await t.notThrowsAsync(
    createAlias(user, domain, ['team@groups.outlook.com'])
  );
});

test('a domain name as a recipient is checked and counted too', async (t) => {
  const { user, domain } = await setup(t);
  const err = await t.throwsAsync(
    createAlias(user, domain, ['groups.outlook.com'])
  );
  t.regex(err.message, /group addresses/);
  await fillToLimit(user, domain);
  await t.throwsAsync(createAlias(user, domain, ['example.net']));
});

test('an alias given to another user is checked for that user', async (t) => {
  const { user, domain } = await setup(t);
  const other = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
    })
    .create();
  await Domains.updateOne(
    { _id: domain._id },
    { $push: { members: { user: other._id, group: 'user' } } }
  );
  const alias = await createAlias(other, domain, gmail(100, 10));
  await fillToLimit(user, domain);
  alias.user = user._id;
  const err = await t.throwsAsync(alias.save());
  t.regex(err.message, /at most .*50/);
});

test('an enterprise account has passed KYC and is not limited', async (t) => {
  const { user, domain } = await setup(t);
  const doc = await Users.findById(user._id);
  t.false(doc.has_passed_kyc);
  doc.is_enterprise = true;
  await doc.save();
  const saved = await Users.findById(user._id).lean();
  t.true(saved.has_passed_kyc);
  await fillToLimit(user, domain);
  await t.notThrowsAsync(createAlias(user, domain, gmail(100, 10)));
  await t.notThrowsAsync(
    createAlias(user, domain, ['team@groups.outlook.com'])
  );
});

test('a recipient can be replaced at the limit', async (t) => {
  const { user, domain } = await setup(t);
  await fillToLimit(user, domain);
  const alias = await Aliases.findOne({ user: user._id });
  alias.recipients = [...alias.recipients.slice(0, 9), ...gmail(300, 1)];
  await t.notThrowsAsync(alias.save());
  // (but not added)
  await t.throwsAsync(createAlias(user, domain, gmail(301, 1)));
});

test('members of a team whose admin passed KYC are not limited', async (t) => {
  const { user, domain } = await setup(t, { has_passed_kyc: true });
  const member = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
    })
    .create();
  await Domains.updateOne(
    { _id: domain._id },
    { $push: { members: { user: member._id, group: 'user' } } }
  );
  await fillToLimit(member, domain);
  await t.notThrowsAsync(createAlias(member, domain, gmail(100, 10)));
  t.truthy(user);
});

test("a domain of the same name in another account is not the user's own", async (t) => {
  const { domain } = await setup(t);
  // (another account adds a domain of that name: its verification record is
  //  not the one the name's DNS holds, even if once marked as verified)
  const { user, domain: other } = await setup(t, {}, { name: domain.name });
  t.is(other.name, domain.name);
  t.not(other.verification_record, domain.verification_record);
  await fillToLimit(user, other);
  const err = await t.throwsAsync(
    createAlias(user, other, [`a@${domain.name}`, `b@team.${domain.name}`])
  );
  t.regex(err.message, /at most .*50/);
});
