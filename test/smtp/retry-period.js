/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// Mail that is refused for its domain's account before it is sent (e.g. the
// domain is past due) is deferred and tried again, as mail its recipient's
// server defers is: less often as it ages (`config.smtpRetryIntervals`), and
// it bounces once it has been retried for the maximum period
// (`config.maxRetryDuration`).  Mail that only our own limit on the sessions
// open to a provider deferred is tried again a minute later, whatever its age.
//

const Redis = require('ioredis-mock');
const dayjs = require('dayjs-with-plugins');
const ip = require('ip');
const ms = require('ms');
const test = require('ava');

const utils = require('../utils');

const config = require('#config');
const createTangerine = require('#helpers/create-tangerine');
const env = require('#config/env');
const logger = require('#helpers/logger');
const processEmail = require('#helpers/process-email');
const { Domains, Emails, Users } = require('#models');

test.before(utils.setupMongoose);
test.before(utils.setupRedisClient);
test.after.always(utils.teardownMongoose);
test.after.always((t) => {
  if (t.context.client) t.context.client.disconnect();
  if (t.context.subscriber) t.context.subscriber.disconnect();
});
test.beforeEach(utils.setupFactories);

const IP_ADDRESS = ip.address();

// an email of a domain that is past due, so that each try defers it (or of
// one that is not, with its DNS records in place, so that it is sent)
async function setup(t, { pastDue = true } = {}) {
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

  const returnPath = `${domain.return_path}.${domain.name}`;
  const dkim = `${domain.dkim_key_selector}._domainkey.${domain.name}`;
  const spoof = (name, type, data) => [
    `${type.toLowerCase()}:${name}`,
    resolver.spoofPacket(name, type, data, true, ms('5m'))
  ];
  await resolver.options.cache.mset(
    new Map([
      spoof(domain.name, 'TXT', [
        `${config.paidPrefix}${domain.verification_record}`
      ]),
      spoof(dkim, 'TXT', [
        `v=DKIM1; k=rsa; p=${domain.dkim_public_key.toString('base64')};`
      ]),
      spoof(returnPath, 'CNAME', [env.WEB_HOST]),
      spoof(returnPath, 'TXT', [`v=spf1 ip4:${IP_ADDRESS} -all`]),
      spoof(env.WEB_HOST, 'TXT', [`v=spf1 ip4:${IP_ADDRESS} -all`]),
      spoof(`_dmarc.${domain.name}`, 'TXT', [
        `v=DMARC1; p=reject; pct=100; rua=mailto:dmarc-${domain.id}@forwardemail.net;`
      ]),
      // (the recipient's provider, which sessions are counted for)
      spoof('example.net', 'MX', [{ exchange: IP_ADDRESS, priority: 0 }])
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
  if (pastDue)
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

  // process it as the queue does, last tried `ago` (by default long enough
  // ago for mail of any age to be due again)
  async function process(
    fields = {},
    ago = config.smtpRetryIntervals.at(-1).wait + ms('1m')
  ) {
    await Emails.collection.updateOne(
      { _id: email._id },
      {
        $set: {
          is_locked: false,
          updated_at: new Date(Date.now() - ago),
          ...fields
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

  return { domain, process };
}

test.serial(
  'mail refused for a past due domain bounces after the retry period',
  async (t) => {
    const { domain, process } = await setup(t);

    // it is deferred while the retry period lasts
    let stored = await process();
    t.is(stored.status, 'deferred');
    t.is(stored.is_locked, false);
    t.regex(stored.rejectedErrors[0].message, /past due/);

    // and bounces once it is over, for the same reason
    stored = await process({
      date: new Date(Date.now() - config.maxRetryDuration - ms('1h'))
    });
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

test.serial(
  'mail of a suspended domain is deferred, not refused',
  async (t) => {
    const { domain, process } = await setup(t, { pastDue: false });
    await Domains.updateOne(
      { _id: domain._id },
      { $set: { is_smtp_suspended: true, smtp_suspended_sent_at: new Date() } }
    );
    const stored = await process();
    t.is(stored.status, 'deferred');
    t.is(stored.is_locked, false);
    t.is(stored.rejectedErrors.length, 1);
    t.is(stored.rejectedErrors[0].responseCode, 421);
    t.regex(stored.rejectedErrors[0].message, /suspended/);
  }
);

test.serial('deferred mail is tried again less often as it ages', async (t) => {
  const { process } = await setup(t);

  // whether a deferred email of that age, last tried that long ago, is tried
  // again (each try defers it again, for the same reason)
  async function tried(age, ago) {
    const stored = await process(
      {
        status: 'deferred',
        date: new Date(Date.now() - age),
        rejectedErrors: []
      },
      ago
    );
    t.is(stored.status, 'deferred');
    t.is(stored.is_locked, false);
    return stored.rejectedErrors.length > 0;
  }

  // every minute in its first ten minutes
  t.false(await tried(ms('9m'), ms('30s')));
  t.true(await tried(ms('9m'), ms('90s')));
  // every ten minutes in its first hour
  t.false(await tried(ms('11m'), ms('9m')));
  t.true(await tried(ms('59m'), ms('11m')));
  // and every hour from then on
  t.false(await tried(ms('61m'), ms('59m')));
  t.false(await tried(ms('3d'), ms('59m')));
  t.true(await tried(ms('3d'), ms('61m')));
});

test.serial(
  'mail that only our own session limit deferred is tried again a minute later, whatever its age',
  async (t) => {
    const { process } = await setup(t, { pastDue: false });

    // no new session to the recipient's provider may start this minute
    const { smtpSessionLimits, smtpSessionStartsPerMinute } = config;
    config.smtpSessionLimits = new Map([[IP_ADDRESS, 10]]);
    config.smtpSessionStartsPerMinute = 0;
    t.teardown(() => {
      config.smtpSessionLimits = smtpSessionLimits;
      config.smtpSessionStartsPerMinute = smtpSessionStartsPerMinute;
    });

    // an email of three hours ago, which is tried every hour
    const stored = await process({
      status: 'deferred',
      date: new Date(Date.now() - ms('3h')),
      rejectedErrors: []
    });
    t.is(stored.status, 'deferred');
    t.is(stored.rejectedErrors.length, 1);
    t.true(stored.rejectedErrors[0].isSessionLimit);

    // whether the queue finds it, and takes it, at that time
    const due = (at) =>
      Emails.countDocuments({
        _id: stored._id,
        $or: processEmail.getRetryConditions(new Date(at))
      });
    t.is(await due(Date.now()), 0);
    t.is(await due(Date.now() + ms('1m')), 1);
  }
);
