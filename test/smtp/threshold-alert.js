/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The alert that a daily threshold was reached says which one it was, and
// what was counted: it blamed the sender's own threshold for mail of others
// in the account, and for a domain that was still ramping up.
//

const emailPath = require.resolve('#helpers/email');
const sent = [];
// (in place before anything loads it, as it loads the models itself)
require.cache[emailPath] = {
  id: emailPath,
  filename: emailPath,
  loaded: true,
  async exports(data) {
    sent.push(data);
  }
};

const Redis = require('ioredis-mock');
const mongoose = require('mongoose');
const pWaitFor = require('p-wait-for');
const test = require('ava');

const utils = require('../utils');

const config = require('#config');
const {
  enforceSmtpSendingLimits
} = require('#helpers/get-smtp-sending-limits');
const { Domains, Emails, Users } = require('#models');

const BASE = config.smtpReputationTiers[0].limit;

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.after.always(() => {
  delete require.cache[emailPath];
});

async function createUser(state = {}) {
  const _id = new mongoose.Types.ObjectId();
  await Users.collection.insertOne({
    _id,
    id: _id.toString(),
    api_token: _id.toString(),
    email: `${_id}@example.com`,
    group: 'user',
    plan: 'enhanced_protection',
    [config.userFields.isBanned]: false,
    [config.userFields.hasVerifiedEmail]: true,
    [config.lastLocaleField]: 'en',
    ...state
  });
  return Users.findById(_id).lean().exec();
}

async function createDomain(user, state = {}) {
  const _id = new mongoose.Types.ObjectId();
  await Domains.collection.insertOne({
    _id,
    id: _id.toString(),
    name: `d${_id}.example`,
    verification_record: _id.toString(),
    plan: 'enhanced_protection',
    has_smtp: true,
    has_txt_record: true,
    members: [{ user: user._id, group: 'admin' }],
    smtp_daily_counts: [{ day: new Date(Date.now() - 864e5), count: 1e6 }],
    smtp_daily_counts_at: new Date(),
    ...state
  });
  return Domains.findById(_id).lean().exec();
}

const record = (count, user, domain, state = {}) =>
  Emails.collection.insertMany(
    Array.from({ length: count }, () => {
      const _id = new mongoose.Types.ObjectId();
      return {
        _id,
        id: _id.toString(),
        user: user._id,
        domain: domain._id,
        is_bounce: false,
        status: 'sent',
        created_at: new Date(),
        ...state
      };
    })
  );

// The text of the alert a refused message sends
async function getAlert(t, user, domain, options = {}) {
  sent.length = 0;
  const err = await t.throwsAsync(
    enforceSmtpSendingLimits({
      user,
      domain,
      Users,
      Domains,
      Emails,
      client: new Redis({ keyPrefix: domain.id }),
      ...options
    })
  );
  t.is(err.responseCode, 421);
  await pWaitFor(() => sent.length > 0, { timeout: 10_000 });
  return sent[0].locals.message.replaceAll(/<[^>]+>/g, '');
}

test.serial("the sender's own threshold", async (t) => {
  const user = await createUser();
  const domain = await createDomain(user);
  await record(BASE, user, domain);
  t.regex(
    await getAlert(t, user, domain),
    new RegExp(`You sent ${BASE} of ${BASE} messages today`)
  );
});

test.serial('the threshold of the whole account', async (t) => {
  const user = await createUser();
  const domain = await createDomain(user);
  const other = await createDomain(user);
  await record(BASE, await createUser(), other);
  t.regex(
    await getAlert(t, user, domain),
    new RegExp(
      `the account of ${domain.name} sent ${BASE} of ${BASE} messages together`
    )
  );
});

test.serial('a domain that is new to sending', async (t) => {
  const user = await createUser({
    [config.userFields.smtpReputationTier]: 2
  });
  const domain = await createDomain(user, { smtp_daily_counts: [] });
  await record(BASE, user, domain);
  t.regex(
    await getAlert(t, user, domain),
    new RegExp(`The domain ${domain.name} sent ${BASE} of ${BASE} messages`)
  );
});

test.serial('mail to own domains', async (t) => {
  const user = await createUser();
  const domain = await createDomain(user);
  await record(BASE, user, domain, { is_internal: true });
  t.regex(
    await getAlert(t, user, domain, { isInternal: true }),
    new RegExp(`You sent ${BASE} of ${BASE} messages to your own domains`)
  );
  // (mail to others is not refused)
  const limits = await enforceSmtpSendingLimits({
    user,
    domain,
    Users,
    Domains,
    Emails
  });
  t.is(limits.userCount, 0);
});
