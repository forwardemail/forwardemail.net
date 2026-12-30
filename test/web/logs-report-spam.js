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

// Replace the email helper BEFORE anything loads it (it is captured by
// reference), to see the report that is sent to the abuse address.
const emailPath = require.resolve('#helpers/email');
const sent = [];
require(emailPath);
require.cache[emailPath].exports = async (data) => {
  if (data?.message?.subject?.includes('fail-to-send'))
    throw new Error('SMTP is down');
  sent.push(data);
  return {};
};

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
test.after.always(() => {
  delete require.cache[emailPath];
});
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
          'Message-ID': `<${randomUUID()}@spam-sender.example>`,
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

// the report the abuse address was sent for a recipient
const reportFor = (t, recipient = `alice@${t.context.domain.name}`) =>
  sent.find(
    (data) =>
      data.message.to === config.abuseEmail &&
      data.locals.message.includes(recipient)
  );
const part = (data, contentType) =>
  data.message.attachments.find((a) => a.contentType === contentType).content;

test('a message can be reported as spam once, which tells the abuse team and counts against a sender that passed DMARC', async (t) => {
  const { web, webRedis, user } = t.context;
  const messageId = `<${randomUUID()}@spam-sender.example>`;
  const headers = {
    From: `Offers <${SENDER}>`,
    Subject: 'You won',
    'Message-ID': messageId,
    To: `alice@${t.context.domain.name}`
  };
  const id = await createLog(t, { headers });

  // the button is on the log and in the list of logs, behind a prompt
  let res = await web.get(`/en/my-account/logs/${id}`);
  t.is(res.status, 200);
  t.true(res.text.includes(`/en/my-account/logs/${id}/report-spam`));
  t.true(res.text.includes('confirm-prompt'));
  t.false(res.text.includes('Reported as spam'));
  res = await web.get('/en/my-account/logs');
  t.is(res.status, 200);
  t.true(res.text.includes(`/en/my-account/logs/${id}/report-spam`));

  res = await web.post(`/en/my-account/logs/${id}/report-spam`);
  t.is(res.status, 302);
  t.is(res.header.location, `/en/my-account/logs/${id}`);

  // (its sender, by its domain, is now watched: see `recordReport`)
  const [watch] = getKeys('spam-sender.example');
  t.truthy(await webRedis.get(watch));

  // the abuse address got an abuse report (RFC 5965) made from the log
  const report = reportFor(t);
  t.truthy(report);
  t.is(report.template, 'alert');
  t.is(report.message.replyTo, user.email);
  t.is(report.message.subject, `Spam reported from logs: ${SENDER}`);
  for (const fact of [id, user.email, SENDER, '192.0.2.10', 'You won'])
    t.true(report.locals.message.includes(fact), `${fact}`);
  const fields = part(report, 'message/feedback-report');
  t.regex(fields, /^Feedback-Type: abuse\r\n/);
  t.true(fields.includes('Version: 1\r\n'));
  t.true(fields.includes(`Original-Mail-From: <${SENDER}>\r\n`));
  t.true(
    fields.includes(`Original-Rcpt-To: <alice@${t.context.domain.name}>\r\n`)
  );
  t.true(fields.includes('Source-IP: 192.0.2.10\r\n'));
  t.true(fields.includes('Reported-Domain: spam-sender.example\r\n'));
  t.true(
    part(report, 'text/rfc822-headers').includes(`Message-ID: ${messageId}`)
  );

  // the user is thanked, and the log now says it was reported
  res = await web.get(`/en/my-account/logs/${id}`);
  t.is(res.status, 200);
  t.true(res.text.includes('this message was reported to our abuse team'));
  t.true(res.text.includes('Reported as spam'));
  t.false(res.text.includes(`/en/my-account/logs/${id}/report-spam`));

  // it cannot be reported again: not from this log, nor from another log of
  // the same message (e.g. one of the times it was greylisted)
  const before = sent.length;
  res = await web.post(`/en/my-account/logs/${id}/report-spam`);
  t.is(res.status, 400);
  t.true(res.text.includes('already reported'));
  const other = await createLog(t, { headers });
  res = await web.get(`/en/my-account/logs/${other}`);
  t.true(res.text.includes('Reported as spam'));
  res = await web.post(`/en/my-account/logs/${other}/report-spam`);
  t.is(res.status, 400);
  t.is(sent.length, before);

  // (another message of the same sender can be)
  const next = await createLog(t);
  res = await web.post(`/en/my-account/logs/${next}/report-spam`);
  t.is(res.status, 302);
  t.is(sent.length, before + 1);
});

test('a message whose sender did not pass DMARC is told to the abuse team, and not counted against anyone', async (t) => {
  const { web, webRedis } = t.context;
  const id = await createLog(t, {
    dmarc: { status: { result: 'fail' }, domain: 'spam-sender.example' }
  });

  let res = await web.get(`/en/my-account/logs/${id}`);
  t.is(res.status, 200);
  t.true(res.text.includes(`/en/my-account/logs/${id}/report-spam`));

  res = await web.post(`/en/my-account/logs/${id}/report-spam`);
  t.is(res.status, 302);

  const report = reportFor(t);
  t.truthy(report);
  t.true(report.locals.message.includes('DMARC:</strong> fail'));
  t.true(
    report.locals.message.includes('Counted against the sender:</strong> no')
  );

  // (it could be anyone's mail, so its From address is not watched)
  const [watch] = getKeys('spam-sender.example');
  t.falsy(await webRedis.get(watch));
});

test('a message signed by another domain than its sender is not counted either', async (t) => {
  const { web, webRedis } = t.context;
  const id = await createLog(t, {
    alignedDKIMResults: [
      { signingDomain: 'other.example', status: { result: 'pass' } }
    ]
  });
  const res = await web.post(`/en/my-account/logs/${id}/report-spam`);
  t.is(res.status, 302);
  t.truthy(reportFor(t));
  const [watch] = getKeys('spam-sender.example');
  t.falsy(await webRedis.get(watch));
});

test('a message to a domain on the free plan is told to the abuse team, and not counted', async (t) => {
  const { web, webRedis } = t.context;
  t.context.domain = await t.context.domainFactory
    .withState({
      name: `free-${randomUUID()}.example.com`,
      members: [{ user: t.context.user._id, group: 'admin' }],
      plan: 'free',
      skip_verification: true
    })
    .create();
  const id = await createLog(t);
  const res = await web.post(`/en/my-account/logs/${id}/report-spam`);
  // (logs are for paid plans: whoever cannot open the log cannot report it)
  if (res.status === 302) {
    t.truthy(reportFor(t));
    const [watch] = getKeys('spam-sender.example');
    t.falsy(await webRedis.get(watch));
  } else {
    t.true([400, 403, 404].includes(res.status));
    t.falsy(reportFor(t));
  }
});

test('mail of our own cannot be reported', async (t) => {
  const { web } = t.context;
  const ours = `support@${env.WEB_HOST}`;
  for (const session of [
    // our servers sent it
    { resolvedRootClientHostname: env.WEB_HOST },
    // it is From us
    {
      originalFromAddress: ours,
      headers: { From: `Forward Email <${ours}>`, Subject: 'Your invoice' }
    },
    // (also when nothing says who it is From but the field itself)
    {
      originalFromAddress: undefined,
      headers: { From: `Forward Email <billing@mail.${env.WEB_HOST}>` }
    },
    // or it has our envelope sender
    { envelope: undefined, originalFromAddress: SENDER }
  ]) {
    if (session.envelope === undefined && 'envelope' in session)
      session.envelope = {
        mailFrom: { address: `bounces@${env.WEB_HOST}` },
        rcptTo: [{ address: `alice@${t.context.domain.name}` }]
      };

    const id = await createLog(t, session);

    let res = await web.get(`/en/my-account/logs/${id}`);
    t.is(res.status, 200);
    t.false(res.text.includes(`/en/my-account/logs/${id}/report-spam`));

    res = await web.post(`/en/my-account/logs/${id}/report-spam`);
    t.is(res.status, 400);
  }

  t.falsy(reportFor(t));
});

test('what a message says about itself cannot add to the report', async (t) => {
  const { web } = t.context;
  const id = await createLog(t, {
    remoteAddress: '192.0.2.10\r\nFeedback-Type: not-spam',
    headers: {
      From: `Offers <${SENDER}>`,
      Subject: '<img src=x onerror=alert(1)>\r\nBcc: someone@example.com',
      'X-Bad Name\r\nInjected': 'x',
      To: `alice@${t.context.domain.name}`
    }
  });
  const res = await web.post(`/en/my-account/logs/${id}/report-spam`);
  t.is(res.status, 302);
  const report = reportFor(t);
  t.truthy(report);
  // (shown as text to whoever reads the report)
  t.false(report.locals.message.includes('<img'));
  t.true(report.locals.message.includes('&lt;img src=x onerror=alert(1)&gt;'));
  // one line for each field, and none of the message's making
  const fields = part(report, 'message/feedback-report').split('\r\n');
  t.is(fields.filter((line) => line.startsWith('Feedback-Type:')).length, 1);
  t.is(fields[0], 'Feedback-Type: abuse');
  const headers = part(report, 'text/rfc822-headers').split('\r\n');
  t.false(headers.some((line) => line.startsWith('Bcc:')));
  t.false(headers.some((line) => line.includes('Injected')));
});

test('a report that could not be sent can be made again', async (t) => {
  const { web } = t.context;
  const address = 'fail-to-send@spam-sender.example';
  const session = {
    originalFromAddress: address,
    headers: { From: address, 'Message-ID': `<${randomUUID()}@x.example>` }
  };
  const id = await createLog(t, session);
  let res = await web.post(`/en/my-account/logs/${id}/report-spam`);
  t.true(res.status >= 500);
  res = await web.get(`/en/my-account/logs/${id}`);
  t.true(res.text.includes(`/en/my-account/logs/${id}/report-spam`));
});

test('a message older than reports are read for cannot be reported', async (t) => {
  const { web } = t.context;
  const id = await createLog(t, {
    arrivalTime: Date.now() - config.arf.maxAge - ms('1d')
  });
  const res = await web.post(`/en/my-account/logs/${id}/report-spam`);
  t.is(res.status, 400);
  t.falsy(reportFor(t));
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
  t.falsy(reportFor(t));
});
