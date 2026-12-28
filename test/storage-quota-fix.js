/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The storage of an alias is limited by its own quota, and by the plan's for
// all of the aliases of its domain together.
//

const Redis = require('ioredis-mock');
const bytes = require('@forwardemail/bytes');
const dayjs = require('dayjs-with-plugins');
const test = require('ava');

const utils = require('./utils');

const config = require('#config');
const { Aliases, Domains, Users } = require('#models');

const client = new Redis();

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupFactories);

// a paid domain with an alias for each of the sizes in `used`
async function setup(t, used, state = {}, userState = {}) {
  const user = await t.context.userFactory.create();
  await Users.updateOne(
    { _id: user._id },
    {
      $set: {
        plan: 'enhanced_protection',
        [config.userFields.hasVerifiedEmail]: true,
        [config.userFields.planExpiresAt]: dayjs().add(30, 'day').toDate(),
        [config.userFields.maxQuotaPerAlias]: bytes('10GB'),
        ...userState
      }
    }
  );
  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: 'enhanced_protection',
      skip_verification: true,
      ...state
    })
    .create();
  const aliases = [];
  for (const size of used) {
    const alias = await t.context.aliasFactory
      .withState({
        user: user._id,
        domain: domain._id,
        recipients: [user.email]
      })
      .create();
    await Aliases.updateOne(
      { _id: alias._id },
      { $set: { storage_used: bytes(size) } }
    );
    aliases.push(alias);
  }

  return { user, domain, aliases };
}

for (const type of ['string', 'ObjectId', 'document']) {
  // (for the MX server; a session has the id of the domain as a string, and
  //  IMAP, the API and DAV apply the quota of the alias alone)
  const isShared = type !== 'string';
  test(`the aliases of a domain ${
    isShared ? 'share its quota' : 'have a quota each'
  } (domain as ${type})`, async (t) => {
    const { domain, aliases } = await setup(t, ['6GB', '3GB']);
    const alias = {
      id: aliases[0].id,
      domain: { string: domain.id, ObjectId: domain._id, document: domain }[
        type
      ]
    };
    let result = await Aliases.isOverQuota(alias, 0, client);
    t.false(result.isOverQuota);
    t.is(result.storageUsed, bytes('6GB'));

    result = await Aliases.isOverQuota(alias, bytes('2GB'), client);
    t.is(result.isOverQuota, isShared);
  });
}

test('the default quota of each alias is not the quota of the domain', async (t) => {
  const { domain, aliases } = await setup(
    t,
    ['300MB', '300MB', '300MB', '300MB', '300MB'],
    { max_quota_per_alias: bytes('1GB') }
  );
  const alias = { id: aliases[0].id, domain };
  let result = await Aliases.isOverQuota(alias, 0, client);
  t.false(result.isOverQuota);
  t.is(result.maxQuotaPerAlias, bytes('1GB'));

  // (it is the quota of the alias)
  result = await Aliases.isOverQuota(alias, bytes('800MB'), client);
  t.true(result.isOverQuota);
});

test('an admin past due has their quota in the grace period and not after', async (t) => {
  const pastDue = (days) => ({
    [config.userFields.planExpiresAt]: dayjs().subtract(days, 'day').toDate()
  });
  const { domain } = await setup(t, [], {}, pastDue(1));
  t.is(await Domains.getMaxQuota(domain._id), bytes('10GB'));

  const { domain: lapsed } = await setup(t, [], {}, pastDue(60));
  const err = await t.throwsAsync(Domains.getMaxQuota(lapsed._id));
  t.is(err.output.statusCode, 402);
});
