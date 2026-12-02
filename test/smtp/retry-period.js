/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// Mail that is refused for its domain's account before it is sent (e.g. the
// domain is past due) is deferred and tried again, as mail its recipient's
// server defers is, and bounces once it has been retried for the maximum
// period (`config.maxRetryDuration`).
//

const Redis = require('ioredis-mock');
const dayjs = require('dayjs-with-plugins');
const ms = require('ms');
const test = require('ava');

const utils = require('../utils');

const config = require('#config');
const createTangerine = require('#helpers/create-tangerine');
const logger = require('#helpers/logger');
const processEmail = require('#helpers/process-email');
const { Emails, Users } = require('#models');

test.before(utils.setupMongoose);
test.before(utils.setupRedisClient);
test.after.always(utils.teardownMongoose);
test.after.always((t) => {
  if (t.context.client) t.context.client.disconnect();
  if (t.context.subscriber) t.context.subscriber.disconnect();
});
test.beforeEach(utils.setupFactories);

test.serial(
  'mail refused for a past due domain bounces after the retry period',
  async (t) => {
    const client = new Redis({ keyPrefix: `${t.title}:` });
    t.teardown(() => client.disconnect());
    const resolver = createTangerine(client, logger);

    const user = await t.context.userFactory
      .withState({
        plan: 'enhanced_protection',
        [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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
    await user.save();

    const domain = await t.context.domainFactory
      .withState({
        members: [{ user: user._id, group: 'admin' }],
        plan: user.plan,
        has_smtp: true,
        resolver
      })
      .create();
    const alias = await t.context.aliasFactory
      .withState({
        user: user._id,
        domain: domain._id,
        recipients: [user.email]
      })
      .create();

    await resolver.options.cache.mset(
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

    const email = await Emails.queue({
      message: {
        from: `${alias.name}@${domain.name}`,
        to: 'someone@example.net',
        subject: 'test',
        text: 'test'
      },
      user: user._id
    });

    // the domain's only admin has been past due for longer than the grace
    // period
    await Users.collection.updateOne(
      { _id: user._id },
      {
        $set: {
          [config.userFields.planExpiresAt]: dayjs()
            .subtract(60, 'days')
            .toDate()
        }
      }
    );

    // process it as the queue does (a deferred email once it is due again)
    async function process() {
      await Emails.collection.updateOne(
        { _id: email._id },
        {
          $set: {
            is_locked: false,
            updated_at: dayjs().subtract(2, 'minute').toDate()
          },
          $unset: { locked_by: 1, locked_at: 1 }
        }
      );
      await processEmail({
        email: await Emails.findById(email._id).lean().exec(),
        resolver,
        client
      });
      return Emails.findById(email._id).lean().exec();
    }

    // it is deferred while the retry period lasts
    let stored = await process();
    t.is(stored.status, 'deferred');
    t.is(stored.is_locked, false);
    t.regex(stored.rejectedErrors[0].message, /past due/);

    // and bounces once it is over, for the same reason
    await Emails.collection.updateOne(
      { _id: email._id },
      {
        $set: {
          date: new Date(Date.now() - config.maxRetryDuration - ms('1h'))
        }
      }
    );
    stored = await process();
    t.is(stored.status, 'bounced');
    t.is(stored.is_locked, false);
    t.is(stored.rejectedErrors.length, 1);
    t.is(stored.rejectedErrors[0].responseCode, 550);
    t.regex(stored.rejectedErrors[0].message, /past due/);

    // (no bounce email is queued for it, and it is not processed again)
    t.is(await Emails.countDocuments({ domain: domain._id }), 1);
    stored = await process();
    t.is(stored.status, 'bounced');
  }
);
