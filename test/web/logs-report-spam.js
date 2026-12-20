/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// My Account > Logs can report the sender of a message our MX servers
// received as spam (see #657), as a report from a mailbox does: counted
// against a sender that passed DMARC with a DKIM signature of its own
// domain (see `helpers/arf-sender-block.js`).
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
const { getKeys } = require('#helpers/arf-sender-block');
const { Logs, Users } = require('#models');

const SENDER = 'offers@spam-sender.example';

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

// a log of a message the MX server rejected for the user's domain (as the
// alias's Sieve script did in #657), from a sender that passed DMARC with a
// DKIM signature of its own domain unless `session` says otherwise
async function createLog(t, session = {}) {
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
    message: 'Rejected, mTo',
    err: { name: 'SMTPError', responseCode: 550, mailboxIssue: 'sieve' },
    meta: {
      level: 'error',
      app: { hostname: env.MX1_HOST },
      session: {
        id: randomUUID(),
        fingerprint: randomUUID(),
        remoteAddress: '192.0.2.10',
        resolvedRootClientHostname: 'spam-sender.example',
        arrivalDate: new Date(),
        arrivalTime: Date.now(),
        envelope: {
          mailFrom: { address: SENDER },
          rcptTo: [{ address: `alice@${t.context.domain.name}` }]
        },
        headers: {
          From: `Offers <${SENDER}>`,
          Subject: 'You won',
          To: `alice@${t.context.domain.name}`
        },
        originalFromAddress: SENDER,
        dmarc: {
          status: { result: 'pass', header: { from: 'spam-sender.example' } },
          domain: 'spam-sender.example'
        },
        alignedDKIMResults: [
          {
            signingDomain: 'spam-sender.example',
            status: { result: 'pass' }
          }
        ],
        ...session
      }
    }
  });
  return _id.toString();
}

test('a message whose sender passed DMARC can be reported as spam', async (t) => {
  const { web, webRedis } = t.context;
  const id = await createLog(t);

  let res = await web.get(`/en/my-account/logs/${id}`);
  t.is(res.status, 200);
  t.true(res.text.includes(`/en/my-account/logs/${id}/report-spam`));

  res = await web.post(`/en/my-account/logs/${id}/report-spam`);
  t.is(res.status, 302);
  t.is(res.header.location, `/en/my-account/logs/${id}`);

  // (its sender, by its domain, is now watched: see `recordReport`)
  const [watch] = getKeys('spam-sender.example');
  t.truthy(await webRedis.get(watch));
});

test('a message whose sender did not pass DMARC cannot be reported', async (t) => {
  const { web, webRedis } = t.context;
  const id = await createLog(t, {
    dmarc: { status: { result: 'fail' }, domain: 'spam-sender.example' }
  });

  let res = await web.get(`/en/my-account/logs/${id}`);
  t.is(res.status, 200);
  t.false(res.text.includes(`/en/my-account/logs/${id}/report-spam`));

  res = await web.post(`/en/my-account/logs/${id}/report-spam`);
  t.is(res.status, 400);

  const [watch] = getKeys('spam-sender.example');
  t.falsy(await webRedis.get(watch));
});

test('a message signed by another domain than its sender cannot be reported', async (t) => {
  const { web } = t.context;
  const id = await createLog(t, {
    alignedDKIMResults: [
      { signingDomain: 'other.example', status: { result: 'pass' } }
    ]
  });
  const res = await web.post(`/en/my-account/logs/${id}/report-spam`);
  t.is(res.status, 400);
});

test('a message older than reports are read for cannot be reported', async (t) => {
  const { web } = t.context;
  const id = await createLog(t, {
    arrivalTime: Date.now() - config.arf.maxAge - ms('1d')
  });
  const res = await web.post(`/en/my-account/logs/${id}/report-spam`);
  t.is(res.status, 400);
});

test("another account's log cannot be reported", async (t) => {
  const { web, webRedis } = t.context;
  const other = await t.context.userFactory.withState({}).create();
  t.context.domain = await t.context.domainFactory
    .withState({
      name: `other-${randomUUID()}.example.com`,
      members: [{ user: other._id, group: 'admin' }],
      plan: 'free',
      skip_verification: true
    })
    .create();
  const id = await createLog(t);
  const res = await web.post(`/en/my-account/logs/${id}/report-spam`);
  t.is(res.status, 400);
  const [watch] = getKeys('spam-sender.example');
  t.falsy(await webRedis.get(watch));
});
