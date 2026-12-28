/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const http = require('node:http');
const { Buffer } = require('node:buffer');
const { Writable } = require('node:stream');
const { setTimeout } = require('node:timers/promises');

const ObjectID = require('bson-objectid');
const Redis = require('ioredis-mock');
const dashify = require('dashify');
const dayjs = require('dayjs-with-plugins');
const falso = require('@ngneat/falso');
const intoStream = require('into-stream');
const ip = require('ip');
const isBase64 = require('is-base64');
const libmime = require('libmime');
const ms = require('ms');
const pWaitFor = require('p-wait-for');
const pify = require('pify');
const sinon = require('sinon');
const test = require('ava');
const { SMTPServer } = require('smtp-server');

// const _ = require('lodash');
const utils = require('../utils');

/*
function findKeyDifferences(object1, object2) {
  const keys1 = _.keys(object1);
  const keys2 = object2;

  const addedKeys = _.difference(keys2, keys1);
  const removedKeys = _.difference(keys1, keys2);
  const commonKeys = _.intersection(keys1, keys2);

  return {
    added: addedKeys,
    removed: removedKeys,
    common: commonKeys
  };
}
*/

const _ = require('#helpers/lodash');
const checkS3BucketAccess = require('#helpers/check-s3-bucket-access');
const config = require('#config');
const createSession = require('#helpers/create-session');
const createTangerine = require('#helpers/create-tangerine');
const env = require('#config/env');
const logger = require('#helpers/logger');
const phrases = require('#config/phrases');
const processEmail = require('#helpers/process-email');
const { Logs, Domains, Emails, Users } = require('#models');
const { decrypt } = require('#helpers/encrypt-decrypt');

// dynamically import get-port
let getPort;
import('get-port').then((obj) => {
  getPort = obj.default;
});

const { emoji } = config.views.locals;

// domain keys from API responses
const keys = _.sortBy([
  'domain_updates',
  'has_pending_domain_updates',
  'has_newsletter',
  'ignore_mx_check',
  'allow_subdomain_forwarding',
  'has_delivery_logs',
  'retention_days',
  'has_regex',
  'has_catchall',
  'allowlist',
  'denylist',
  'restricted_alias_names',
  'has_adult_content_protection',
  'has_phishing_protection',
  'has_executable_protection',
  'has_virus_protection',
  'is_catchall_regex_disabled',
  'has_smtp',
  'is_smtp_suspended',
  'plan',
  'max_recipients_per_alias',
  'alias_default_smtp_limit',
  'smtp_port',
  'members',
  'invites',
  'name',
  'has_mx_record',
  'has_txt_record',
  'verification_record',
  'has_dkim_record',
  'has_return_path_record',
  'has_dmarc_record',
  'has_strict_dmarc',
  'has_spf_record',
  'has_autoconfig_record',
  'has_autodiscover_record',
  'has_recipient_verification',
  'has_custom_verification',
  'has_custom_s3',
  's3_region',
  'require_tls_inbound',
  'has_tunnel',
  'id',
  'object',
  'created_at',
  'updated_at',
  'storage_used',
  'storage_used_by_aliases',
  'storage_quota',
  'smtp_dns_records',
  'link'
]);

const IP_ADDRESS = ip.address();
const client = new Redis();
client.setMaxListeners(0);
const resolver = createTangerine(client);

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupApiServer);
test.beforeEach(utils.setupFactories);
test.afterEach.always(utils.teardownApiServer);

test('fails when no creds are presented', async (t) => {
  const { api } = t.context;
  const res = await api.get('/v1/account');
  t.is(res.status, 401);
});

test("returns current user's account", async (t) => {
  const { api } = t.context;
  const body = {
    email: falso.randEmail(),
    password: falso.randPassword()
  };

  let res = await api.post('/v1/account').send(body);
  t.is(res.status, 200);

  res = await api.get('/v1/account').set({
    Authorization: `Basic ${Buffer.from(
      `${res.body[config.userFields.apiToken]}:`
    ).toString('base64')}`
  });
  t.is(res.body.message, phrases.EMAIL_VERIFICATION_REQUIRED);
  t.is(res.status, 401);
});

test('disables an API token and rejects it on subsequent requests', async (t) => {
  const user = await t.context.userFactory
    .withState({ [config.userFields.hasVerifiedEmail]: true })
    .create();
  const token = user[config.userFields.apiToken];

  let res = await t.context.api.delete('/v1/account/api-token').auth(token);
  t.is(res.status, 200);
  t.true(res.body[config.userFields.apiTokenDisabled]);

  const disabledUser = await user.constructor.findById(user._id).lean();
  t.true(disabledUser[config.userFields.apiTokenDisabled]);

  res = await t.context.api.get('/v1/account').auth(token);
  t.is(res.status, 401);
  t.is(res.body.message, phrases.API_TOKEN_DISABLED);
});

test('rate limits account signups', async (t) => {
  const { api } = t.context;
  let res = await api.post('/v1/account');
  t.is(res.status, 400);
  res = await api.post('/v1/account');
  t.is(res.status, 400);
  res = await api.post('/v1/account');
  t.is(res.status, 400);
  res = await api.post('/v1/account');
  t.is(res.status, 400);
  res = await api.post('/v1/account');
  t.is(res.status, 400);
  res = await api.post('/v1/account');
  t.is(res.status, 429);
});

test('rate limits listing emails but not sending them', async (t) => {
  const { api } = t.context;
  let res = await api.get('/v1/emails');
  t.is(res.status, 401);
  t.truthy(res.headers['x-ratelimit-limit']);
  res = await api.post('/v1/emails');
  t.is(res.status, 401);
  t.is(res.headers['x-ratelimit-limit'], undefined);
});

test('does not accept logs from clients', async (t) => {
  const { api } = t.context;
  const log = {
    message: new ObjectID().toString(),
    meta: {
      level: 'info'
    }
  };
  const res = await api.post('/v1/log').send(log);
  t.is(res.status, 404);
  t.is(await Logs.countDocuments({ message: log.message }), 0);
});

test('creates domain', async (t) => {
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

  const res = await t.context.api
    .post('/v1/domains')
    .auth(user[config.userFields.apiToken])
    .send({
      domain: 'example.com'
    });
  t.is(res.status, 200);
  t.is(res.body.name, 'example.com');
});

test('creates alias with global catch-all', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();
  const res = await t.context.api
    .post(`/v1/domains/${domain.name}/aliases`)
    .auth(user[config.userFields.apiToken])
    .send({
      name: 'test'
    });
  t.is(res.status, 200);
  t.is(res.body.name, 'test');

  t.deepEqual(
    _.sortBy(Object.keys(res.body)),
    _.sortBy([
      'created_at',
      'error_code_if_disabled',
      'has_imap',
      'has_pgp',
      'has_recipient_verification',
      'has_smime',
      'has_wkd_disabled',
      'id',
      'is_enabled',
      'is_smtp_suspended',
      'locale',
      'name',
      'object',
      'recipients',
      'retention',
      'smtp_limit',
      'storage_location',
      'storage_used',
      'updated_at',
      'labels',
      'pending_recipients',
      'verified_recipients',
      'vacation_responder',

      'user',
      'domain'
    ])
  );

  t.deepEqual(
    _.sortBy(Object.keys(res.body.user)),
    _.sortBy([
      'has_newsletter',
      'max_quota_per_alias',
      'address_country',
      'address_html',
      'created_at',
      'display_name',
      'email',
      'full_email',
      'id',
      'last_locale',
      'locale',
      'object',
      'otp_enabled',
      'opt_out_templates',
      'preferred_locale',
      'timezone',
      'plan',
      'sessions',
      'updated_at'
    ])
  );

  t.deepEqual(
    _.sortBy(Object.keys(res.body.domain)),
    _.sortBy(
      _.without(
        keys,
        'link',
        'smtp_dns_records',
        'storage_quota',
        'storage_used',
        'storage_used_by_aliases'
      )
    )
  );

  t.is(res.body.domain.members.length, 1);

  t.deepEqual(
    _.sortBy(Object.keys(res.body.domain.members[0])),
    _.sortBy(['user', 'group'])
  );

  t.deepEqual(
    _.sortBy(Object.keys(res.body.domain.members[0].user)),
    _.sortBy(['plan', 'email', 'display_name', 'id'])
  );

  t.deepEqual(res.body.recipients, [user.email]);

  // ensures pagination working
  {
    const res = await t.context.api
      .get(`/v1/domains/${domain.name}/aliases`)
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json');

    t.is(res.status, 200);

    t.is(res.body.length, 1);

    t.deepEqual(
      _.sortBy(Object.keys(res.body[0])),
      _.sortBy([
        'labels',
        'verified_recipients',
        'has_pgp',
        'has_smime',
        'has_wkd_disabled',
        'has_imap',
        'is_smtp_suspended',
        'smtp_limit',
        'storage_used',
        'storage_location',
        'retention',
        'name',
        'is_enabled',
        'error_code_if_disabled',
        'has_recipient_verification',
        'recipients',
        'pending_recipients',
        'id',
        'object',
        'created_at',
        'updated_at',
        'vacation_responder',

        'user',
        'domain'
      ])
    );

    t.deepEqual(
      _.sortBy(Object.keys(res.body[0].domain)),
      _.sortBy(['name', 'id'])
    );

    t.deepEqual(
      _.sortBy(Object.keys(res.body[0].user)),
      _.sortBy(['email', 'display_name', 'id'])
    );

    t.is(res.headers['x-page-count'], '1');
    t.is(res.headers['x-page-current'], '1');
    t.is(res.headers['x-page-size'], '1');
    t.is(res.headers['x-item-count'], '1');
    t.is(
      res.headers.link,
      `<${t.context.apiURL}/v1/domains/${domain.name}/aliases?page=1>; rel="last", <${t.context.apiURL}/v1/domains/${domain.name}/aliases?page=1>; rel="first"`
    );
  }
});

test('domain-wide catch-all passwords', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  {
    const res = await t.context.api
      .post(`/v1/domains/${domain.name}/catch-all-passwords`)
      .auth(user[config.userFields.apiToken])
      .send();
    t.is(res.status, 200);
    t.true(typeof res.body.id === 'string');
    t.true(res.body.id.length > 0);
    t.is(res.body.username, `*@${domain.name}`);
    t.true(typeof res.body.password === 'string');
    t.true(res.body.password.length > 0);
    t.is(res.body.description, '');
  }

  {
    const newPassword = falso.randPassword();
    const res = await t.context.api
      .post(`/v1/domains/${domain.name}/catch-all-passwords`)
      .auth(user[config.userFields.apiToken])
      .send({
        new_password: newPassword,
        description: 'foo bar'
      });
    t.is(res.status, 200);
    t.is(res.body.username, `*@${domain.name}`);
    t.is(res.body.password, newPassword);
    t.is(res.body.description, 'foo bar');
  }

  {
    const res = await t.context.api
      .get(`/v1/domains/${domain.name}/catch-all-passwords`)
      .auth(user[config.userFields.apiToken])
      .set('Accept', 'application/json')
      .send();
    t.is(res.body.length, 2);
    t.is(res.status, 200);
    // delete one
    const deleteRes = await t.context.api
      .del(`/v1/domains/${domain.name}/catch-all-passwords/${res.body[0].id}`)
      .auth(user[config.userFields.apiToken])
      .set('Accept', 'application/json')
      .send();
    t.is(deleteRes.status, 200);
    const res2 = await t.context.api
      .get(`/v1/domains/${domain.name}/catch-all-passwords`)
      .auth(user[config.userFields.apiToken])
      .set('Accept', 'application/json')
      .send();
    t.is(res2.body.length, 1);
    t.is(res2.status, 200);
  }
});

test('rejects invalid custom catch-all passwords', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  for (const [newPassword, message] of [
    ['StrongMailbox"Password2026!', phrases.INVALID_PASSWORD_CHARACTERS],
    [' StrongMailboxPassword2026!', phrases.INVALID_PASSWORD_WHITESPACE],
    ['a'.repeat(129), phrases.INVALID_PASSWORD_LENGTH]
  ]) {
    const res = await t.context.api
      .post(`/v1/domains/${domain.name}/catch-all-passwords`)
      .auth(user[config.userFields.apiToken])
      .send({ new_password: newPassword });

    t.is(res.status, 400);
    t.is(res.body.message, message);
  }
});

test('creates alias and generates password', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const res = await t.context.api
    .post(`/v1/domains/${domain.name}/aliases`)
    .auth(user[config.userFields.apiToken])
    .send({
      name: 'test'
    });
  t.is(res.status, 200);
  t.is(res.body.name, 'test');
  t.deepEqual(res.body.recipients, [user.email]);

  const res2 = await t.context.api
    .post(`/v1/domains/${domain.name}/aliases/${res.body.id}/generate-password`)
    .auth(user[config.userFields.apiToken])
    .send({
      new_password: falso.randPassword()
    });
  t.is(res2.status, 200);
  t.is(res2.body.username, `test@${domain.name}`);
  t.true(typeof res2.body.password === 'string');
});

test('rejects invalid custom alias passwords', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const aliasRes = await t.context.api
    .post(`/v1/domains/${domain.name}/aliases`)
    .auth(user[config.userFields.apiToken])
    .send({
      name: 'test'
    });
  t.is(aliasRes.status, 200);

  for (const [newPassword, message] of [
    ["StrongMailbox'Password2026!", phrases.INVALID_PASSWORD_CHARACTERS],
    ['StrongMailboxPassword2026! ', phrases.INVALID_PASSWORD_WHITESPACE],
    ['b'.repeat(129), phrases.INVALID_PASSWORD_LENGTH]
  ]) {
    const res = await t.context.api
      .post(
        `/v1/domains/${domain.name}/aliases/${aliasRes.body.id}/generate-password`
      )
      .auth(user[config.userFields.apiToken])
      .send({ new_password: newPassword });

    t.is(res.status, 400);
    t.is(res.body.message, message);
  }
});

test('creates alias with multiple recipients', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();
  const recipients = ['foo@bar.com', 'beep@boop.com', 'baz@baz.com'];
  const res = await t.context.api
    .post(`/v1/domains/${domain.name}/aliases`)
    .auth(user[config.userFields.apiToken])
    .send({
      name: 'test-multiple',
      recipients
    });
  t.is(res.status, 200);
  t.is(res.body.name, 'test-multiple');
  t.deepEqual(res.body.recipients, recipients);
});

test('creates email', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email]
    })
    .create();

  //
  // create email
  // (with large payload to ensure body-parser working properly past default limit)
  //
  const date = new Date();
  const res = await t.context.api
    .post('/v1/emails')
    .auth(user[config.userFields.apiToken])
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json')
    .send({
      raw: `
Sender: baz@beep.com
Cc: beep@boop.com,beep@boop.com
Bcc: foo@bar.com,a@xyz.com,b@xyz.com
Reply-To: boop@beep.com
Message-ID: beep-boop
Date: ${date.toISOString()}
To: test@foo.com
From: ${emoji('blush')} Test <${alias.name}@${domain.name}>
Subject: ${emoji('blush')} testing this
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

Test`.trim()
    });

  t.is(res.status, 200);

  // validate header From was converted properly
  // (unfolded, as the address may be folded onto the next line)
  t.true(
    res.body.message
      .replace(/\r?\n[ \t]+/g, ' ')
      .includes(
        `From: =?UTF-8?Q?=F0=9F=98=8A_Test?= <${alias.name}@${domain.name}>`
      )
  );
  t.is(
    res.body.headers.From,
    `${emoji('blush')} Test <${alias.name}@${domain.name}>`
  );

  t.is(res.body.headers.Subject, `${emoji('blush')} testing this`);

  // validate message body was converted as well
  const email = await Emails.findOne({ id: res.body.id });
  const message = await Emails.getMessage(email.message, true);
  t.true(
    message
      .toString()
      .replace(/\r?\n[ \t]+/g, ' ')
      .includes(
        `From: =?UTF-8?Q?=F0=9F=98=8A_Test?= <${alias.name}@${domain.name}>`
      )
  );

  // validate envelope
  t.is(res.body.envelope.from, `${alias.name}@${domain.name}`);
  t.deepEqual(
    res.body.envelope.to.sort(),
    [
      'test@foo.com',
      'beep@boop.com',
      'foo@bar.com',
      'a@xyz.com',
      'b@xyz.com'
    ].sort()
  );

  //
  // validate message-id
  //
  // NOTE: we do not ensureMessageId format for the following headers
  //       - references
  //       - message-id
  //       - in-reply-to
  //
  //       <https://github.com/nodemailer/mailparser/blob/af0c1e6044643ee9c9590e3bac5ceaac2c5120a4/lib/mail-parser.js#L336-L352>
  //
  // t.is(res.body.messageId, '<beep-boop>');
  //
  t.is(res.body.messageId, 'beep-boop');

  // validate date
  t.is(new Date(res.body.date).getTime(), date.getTime());

  //
  // a raw message with CRLF line endings and one non-ASCII header field
  // (each non-ASCII field is encoded, not just emoji)
  //
  {
    const res = await t.context.api
      .post('/v1/emails')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        raw: `From: ${alias.name}@${domain.name}\r\nTo: test@foo.com\r\nSubject: 送信テスト\r\n\r\nTest`
      });
    t.is(res.status, 200);
    t.true(
      res.body.message.includes('Subject: =?UTF-8?B?6YCB5L+h44OG44K544OI?=\r\n')
    );
    t.is(res.body.subject, '送信テスト');
    t.is(res.body.headers.Subject, '送信テスト');
  }

  //
  // text that is already encoded, in whole or in part, is encoded once
  //
  {
    const res = await t.context.api
      .post('/v1/emails')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        from: `=?UTF-8?Q?Zo=C3=AB?= <${alias.name}@${domain.name}>`,
        to: 'test@foo.com',
        subject: `=?UTF-8?Q?Hi?= ${emoji('blush')} 送信テスト`,
        text: 'test'
      });
    t.is(res.status, 200);
    t.is(res.body.subject, `Hi ${emoji('blush')} 送信テスト`);
    t.is(res.body.headers.Subject, `Hi ${emoji('blush')} 送信テスト`);
    t.is(res.body.headers.From, `Zoë <${alias.name}@${domain.name}>`);
  }

  //
  // create an email using `from` and `subject` nodemailer options
  // to ensure subject emojis get encoded automatically for users
  //
  {
    const base64Gif = 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='; // 1x1 transparent gif
    const res = await t.context.api
      .post('/v1/emails')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        from: `${emoji('blush')} Test <${alias.name}@${domain.name}>`,
        to: 'test@foo.com',
        subject: `${emoji('blush')} testing this`,
        text: 'test',
        attachments: [
          {
            filename: 'image.gif',
            content: base64Gif,
            encoding: 'base64',
            contentType: 'image/gif'
          }
        ]
      });

    t.true(res.body.message.includes(base64Gif));
    t.true(
      res.body.message.includes('Content-Type: image/gif; name=image.gif')
    );
    t.is(res.status, 200);

    // validate header From was converted properly
    t.is(
      res.body.headers.From,
      `${emoji('blush')} Test <${alias.name}@${domain.name}>`
    );
    t.is(res.body.headers.Subject, `${emoji('blush')} testing this`);
    const from = res.body.message.match(
      /(?:^|\r?\n)from:\s*(.*(?:\r?\n[ \t]+.*)*)/i
    );
    t.truthy(from);
    t.is(
      libmime.decodeWords(from[1].replace(/\r?\n[ \t]+/g, ' ')),
      res.body.headers.From
    );
  }

  // spoof dns records
  const map = new Map();

  // dkim
  map.set(
    `txt:${domain.dkim_key_selector}._domainkey.${domain.name}`,
    resolver.spoofPacket(
      `${domain.dkim_key_selector}._domainkey.${domain.name}`,
      'TXT',
      [`v=DKIM1; k=rsa; p=${domain.dkim_public_key.toString('base64')};`],
      true,
      ms('5m')
    )
  );

  // spf
  map.set(
    `txt:${env.WEB_HOST}`,
    resolver.spoofPacket(
      `${env.WEB_HOST}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true
    )
  );

  // cname
  map.set(
    `cname:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'CNAME',
      [env.WEB_HOST],
      true,
      ms('5m')
    )
  );

  // cname -> txt
  map.set(
    `txt:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true
    )
  );

  // dmarc
  map.set(
    `txt:_dmarc.${domain.name}`,
    resolver.spoofPacket(
      `_dmarc.${domain.name}`,
      'TXT',
      [
        // TODO: consume dmarc reports and parse dmarc-$domain
        `v=DMARC1; p=reject; pct=100; rua=mailto:dmarc-${domain.id}@forwardemail.net;`
      ],
      true,
      ms('5m')
    )
  );

  //
  // spoof envelope RCPT TO mx records
  //
  // - test@foo.com
  // - beep@boop.com
  // - foo@bar.com
  // - a@xyz.com <-- accepted
  // - b@xyz.com <-- rejected
  //
  for (const to of res.body.envelope.to) {
    const [, domain] = to.split('@');
    map.set(
      `mx:${domain}`,
      resolver.spoofPacket(
        `mx:${domain}`,
        'MX',
        [{ exchange: IP_ADDRESS, priority: 0 }],
        true
      )
    );
  }

  // store spoofed dns cache
  await resolver.options.cache.mset(map);

  // spin up a test smtp server that simply responds with OK
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  let attempted = false;
  const server = new SMTPServer({
    disabledCommands: ['AUTH'],
    onRcptTo(address, session, fn) {
      if (
        !attempted &&
        address?.address === res.body.envelope.to.slice(-1)[0]
      ) {
        attempted = true;
        const err = new Error('Rejected!');
        // NOTE: smtp-server will close connection early if it's 421
        err.responseCode = 450;
        err.response = '450 Rejected!';
        return fn(err);
      }

      fn();
    },
    onConnect(session, fn) {
      fn();
    },
    onData(stream, session, fn) {
      const chunks = [];
      const writer = new Writable({
        write(chunk, encoding, fn) {
          chunks.push(chunk);
          fn();
        }
      });
      stream.pipe(writer);
      stream.on('end', () => {
        // const buffer = Buffer.concat(chunks);
        fn();
      });
    },
    logger: false,
    secure: false
  });

  // start test smtp server
  await pify(server.listen.bind(server))(port);

  //
  // process the email
  //
  {
    const email = await Emails.findOne({ id: res.body.id }).lean().exec();
    t.is(email.id, res.body.id);
    t.is(email.status, 'queued');

    await processEmail({
      email,
      port,
      resolver,
      client
    });
  }

  //
  // ensure email delivered except 1 address which will be retried next send
  //
  {
    const email = await Emails.findOne({ id: res.body.id }).lean().exec();
    delete email.message;
    t.is(email.id, res.body.id);
    t.is(email.status, 'deferred');
    t.deepEqual(
      email.accepted.sort(),
      res.body.envelope.to.slice(0, -1).sort()
    );
    t.true(email.rejectedErrors.length === 1);
    t.is(email.rejectedErrors[0].code, 'EENVELOPE');
    t.is(email.rejectedErrors[0].response, '450 Rejected!');
    t.is(email.rejectedErrors[0].responseCode, 450);
    t.is(email.rejectedErrors[0].command, 'RCPT TO');
    t.is(email.rejectedErrors[0].recipient, res.body.envelope.to.slice(-1)[0]);
  }

  // process the email again and let the deferred go through this time
  {
    const email = await Emails.findOne({ id: res.body.id }).lean().exec();
    t.is(email.id, res.body.id);
    t.is(email.status, 'deferred');
    await Emails.findByIdAndUpdate(email._id, {
      $set: { is_locked: false, status: 'queued' },
      $unset: { locked_at: 1, locked_by: 1 }
    });

    await processEmail({
      email,
      port,
      resolver,
      client
    });
  }

  // ensure sent
  {
    const email = await Emails.findOne({ id: res.body.id }).lean().exec();
    delete email.message;
    t.is(email.id, res.body.id);
    t.is(email.status, 'sent');
    t.deepEqual(email.accepted.sort(), res.body.envelope.to.sort());
    t.deepEqual(email.rejectedErrors, []);
  }

  // cleanup: close the test smtp server
  await pify(server.close.bind(server))();
});

// creates a user on a paid plan (so it passes the API paid plan checks)
async function createPaidUser(t, plan = 'enhanced_protection') {
  const user = await t.context.userFactory
    .withState({
      plan,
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

  return user.save();
}

// creates a domain with an admin and a `user` group member (each with an alias)
async function createDomainWithMember(t) {
  // domains with more than one member require the team plan
  const admin = await createPaidUser(t, 'team');
  const member = await createPaidUser(t, 'team');

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: admin._id, group: 'admin' }],
      plan: admin.plan,
      resolver,
      has_smtp: true
    })
    .create();
  domain.members.push({ user: member._id, group: 'user' });
  await domain.save();

  const adminAlias = await t.context.aliasFactory
    .withState({
      user: admin._id,
      domain: domain._id,
      recipients: [admin.email]
    })
    .create();

  const memberAlias = await t.context.aliasFactory
    .withState({
      user: member._id,
      domain: domain._id,
      recipients: [member.email]
    })
    .create();

  return { admin, member, domain, adminAlias, memberAlias };
}

test('an email from a domain not set up for SMTP links to the setup', async (t) => {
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

  // (no DKIM, Return-Path, or DMARC records, and never approved)
  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      resolver,
      has_smtp: false
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email]
    })
    .create();

  const res = await t.context.api
    .post('/v1/emails')
    .auth(user[config.userFields.apiToken])
    .set('Accept', 'application/json')
    .send({
      from: `${alias.name}@${domain.name}`,
      to: 'test@foo.com',
      subject: 'test',
      text: 'test'
    });

  t.is(res.status, 403);
  t.true(
    res.body.message.includes(
      `${config.urls.web}/en/my-account/domains/${domain.name}/verify-smtp`
    )
  );
  t.false(res.body.message.includes('contact us'));
  t.is(await Emails.countDocuments({ domain: domain._id }), 0);
});

test('user member API token cannot send email as another alias or a non-existent address', async (t) => {
  const { admin, member, domain, adminAlias, memberAlias } =
    await createDomainWithMember(t);

  const send = (user, from) =>
    t.context.api
      .post('/v1/emails')
      .auth(user[config.userFields.apiToken])
      .set('Accept', 'application/json')
      .send({
        from,
        to: 'foo@bar.com',
        subject: 'test',
        text: 'test'
      });

  // cannot send as the admin's alias
  let res = await send(member, `${adminAlias.name}@${domain.name}`);
  t.is(res.status, 403);
  t.is(res.body.message, phrases.ALIAS_DOES_NOT_EXIST);

  // cannot send as an address that is not an alias
  res = await send(member, `does-not-exist@${domain.name}`);
  t.is(res.status, 403);
  t.is(res.body.message, phrases.ALIAS_DOES_NOT_EXIST);

  // cannot send as another alias by using a raw message either
  res = await t.context.api
    .post('/v1/emails')
    .auth(member[config.userFields.apiToken])
    .set('Accept', 'application/json')
    .send({
      raw: `From: ${adminAlias.name}@${domain.name}\r\nTo: foo@bar.com\r\nSubject: test\r\n\r\ntest`
    });
  t.is(res.status, 403);
  t.is(res.body.message, phrases.ALIAS_DOES_NOT_EXIST);

  // can send as their own alias (including with "+" address filtering)
  res = await send(member, `${memberAlias.name}@${domain.name}`);
  t.is(res.status, 200);
  res = await send(member, `${memberAlias.name}+tag@${domain.name}`);
  t.is(res.status, 200);

  // admins can still send as any alias or address on the domain
  res = await send(admin, `${memberAlias.name}@${domain.name}`);
  t.is(res.status, 200);
  res = await send(admin, `does-not-exist@${domain.name}`);
  t.is(res.status, 200);

  t.is(await Emails.countDocuments({ domain: domain._id }), 4);
});

test('a raw message with a second From header is rejected', async (t) => {
  const { member, domain, adminAlias, memberAlias } =
    await createDomainWithMember(t);

  const own = `${memberAlias.name}@${domain.name}`;
  const sendRaw = (raw) =>
    t.context.api
      .post('/v1/emails')
      .auth(member[config.userFields.apiToken])
      .set('Accept', 'application/json')
      .send({ raw });

  // the last From header is the member's own alias, the first is not
  // (a differently cased or spaced field name, a field on the first line
  // after whitespace, or one after a bare CR is still a From field)
  for (const other of [`${adminAlias.name}@${domain.name}`, 'ceo@example.org'])
    for (const first of [
      `FROM: ${other}\r\n`,
      `from: ${other}\r\n`,
      `From : ${other}\r\n`,
      ` From: ${other}\r\n`,
      `X-Test: 1\rFrom: ${other}\r\n`
    ]) {
      const res = await sendRaw(
        `${first}From: ${own}\r\nTo: foo@bar.com\r\nSubject: test\r\n\r\ntest`
      );
      t.is(res.status, 403, `${JSON.stringify(first)}`);
      t.regex(res.body.message, /multiple From headers/);
    }

  t.is(await Emails.countDocuments({ domain: domain._id }), 0);

  // a single From header still works (a folded line starting with "from:"
  // is part of the field above it)
  const res = await sendRaw(
    `From: ${own}\r\nTo: foo@bar.com\r\nSubject: Re: your question\r\n from: the team\r\n\r\ntest`
  );
  t.is(res.status, 200);
  t.is(await Emails.countDocuments({ domain: domain._id }), 1);
});

test('a From field that recipients read as another address is rejected', async (t) => {
  const { member, domain, adminAlias, memberAlias } =
    await createDomainWithMember(t);

  const own = `${memberAlias.name}@${domain.name}`;
  const word = (text) => `=?utf-8?B?${Buffer.from(text).toString('base64')}?=`;
  const sendRaw = (from) =>
    t.context.api
      .post('/v1/emails')
      .auth(member[config.userFields.apiToken])
      .set('Accept', 'application/json')
      .send({
        raw: `From: ${from}\r\nTo: foo@bar.com\r\nSubject: test\r\n\r\ntest`
      });

  for (const other of [`${adminAlias.name}@${domain.name}`, 'ceo@example.org'])
    for (const from of [
      // the member's own alias is the display name, the address is not
      `${own} <${other}>`,
      `${own} "Jane Doe" <${other}>`,
      `${own} (alias) <${other}>`,
      // comments made of encoded-words hide the address once decoded
      `(${word(`) ${own} ((`)}) "Jane Doe" <${other}> (${word(')')})`,
      `${word(`${own} (`)} <${other}> (${word(')')})`,
      `${word('(')} <${other}>, ${word(')')} <${own}>`,
      `${word(`<${own}>`)} ${other}`,
      `"${word(`" <${own}>,`)}" <${other}>`,
      // the address is the member's own alias, with another one next to it,
      // which some readers take: before it (where one of our parsers does
      // not look past 1024 characters or 16 comments, nor in what it cannot
      // parse), after it, around it, or once the field is decoded
      `${other} <${own}> (${'x '.repeat(550)})`,
      `${other} <${own}> ${'()'.repeat(17)}`,
      `, ${other} <${own}>`,
      `Jane: ${other} <${own}>`,
      `<${own}>${other}`,
      `<${own}> <${other}>`,
      `${own} ${other}`,
      `<${other}<${own}>>`,
      `"a" <${own}> "b <${other}>`,
      `<${own}> "${other}"`,
      `<${own}> ${word(other)}`,
      // in a quoted name or a comment that some readers end at its line
      // break, at an escaped character or at a comment of its own
      `"${other}\r\n " <${own}>`,
      `(Jane\r\n <${other}>) <${own}>`,
      `"a\\" <${other}> " <${own}>`,
      `(a (b) <${other}> ) <${own}>`,
      `"${other}"[<${own}>`,
      `"${other}") <${own}>`,
      // or made of the alias's address and the words next to it, which some
      // readers join to it (RFC 5322 4.4)
      `ceo . ${own},`,
      `${own} .example.org`
    ]) {
      const res = await sendRaw(from);
      t.is(res.status, 403, `${from}`);
      t.regex(res.body.message, /From header must be equal to/, `${from}`);
    }

  t.is(await Emails.countDocuments({ domain: domain._id }), 0);

  // a name that is an encoded-word, a comment or the alias itself still
  // works, and so does another address in a quoted name or a comment, which
  // is no address to a reader
  let count = 0;
  for (const from of [
    own,
    `<${own}>`,
    `"Doe, Jane" <${own}>`,
    `Doe, Jane <${own}>`,
    `${word('Jäne Doe, Sales (EU)')} <${own}>`,
    `${word('Jäne @ Sales')} <${own}>`,
    `${word(`Jäne <${own}>`)} <${own}>`,
    `Jane Doe <${own}> (Sales)`,
    `${own} (Jane Doe)`,
    `${own} <${own}>`,
    `"jane@example.org via Sales" <${own}>`,
    `Jane (jane@example.org) via Sales <${own}>`,
    `"Doe, Jane\r\n (Sales)" <${own}> (Sales)`,
    `"Jane \\"JD\\" Doe" [Sales] <${own}>`
  ]) {
    const res = await sendRaw(from);
    t.is(res.status, 200, `${from}`);
    t.is(await Emails.countDocuments({ domain: domain._id }), ++count);
  }
});

// multipart/form-data
test('creates email with binary attachment', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email]
    })
    .create();

  //
  // create email
  // (with large payload to ensure body-parser working properly past default limit)
  //
  const base64Gif = 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='; // 1x1 transparent gif
  const gifBuffer = Buffer.from(base64Gif, 'base64');
  const res = await t.context.api
    .post('/v1/emails')
    .auth(user[config.userFields.apiToken])
    .attach('attachment', gifBuffer, 'image.gif') // Attach the file as a buffer (single file)
    .attach('attachments', intoStream(gifBuffer), 'image0.gif') // Attach the file as a stream
    .attach('attachments', gifBuffer, 'image1.gif') // Attach the file as a buffer
    .field('from', `${alias.name}@${domain.name}`)
    .field('to', 'test@foo.com')
    .field('subject', 'test')
    .field('text', 'test message');

  t.true(res.body.message.includes(base64Gif));
  t.true(res.body.message.includes('Content-Type: image/gif; name=image.gif'));
  t.true(res.body.message.includes('Content-Type: image/gif; name=image0.gif'));
  t.true(res.body.message.includes('Content-Type: image/gif; name=image1.gif'));
  t.is(res.status, 200);
});

//
// A message is written out by nodemailer, which fails as it does on a text
// that is a number, `true` or a list (of a JSON body): what queues the email
// did not hear of it, and the request was never answered
//
test('refuses an email whose text is not text', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email]
    })
    .create();

  const send = (fields) =>
    t.context.api
      .post('/v1/emails')
      .auth(user[config.userFields.apiToken])
      .timeout(ms('20s'))
      .send({
        from: `${alias.name}@${domain.name}`,
        to: 'test@foo.com',
        subject: 'test',
        text: 'test message',
        ...fields
      });

  for (const fields of [
    { text: 5 },
    { html: true },
    { text: ['a'] },
    { attachments: [{ filename: 'a.txt', content: 5 }] },
    { subject: 5 },
    { subject: ['a'] }
  ]) {
    const res = await send(fields);
    t.is(res.status, 400, `${JSON.stringify(fields)} ${res.text}`);
  }

  // (and one that is text is sent, with no subject too)
  for (const fields of [{}, { subject: null }]) {
    const res = await send(fields);
    t.is(res.status, 200, `${JSON.stringify(fields)} ${res.text}`);
    t.true(res.body.message.includes('test message'));
  }
});

test('creates email with 50 attachments and many form fields', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email]
    })
    .create();

  //
  // the upload limits of this (authenticated) route allow 50 attachments
  // with more than the anonymous form parser's 200 fields and parts
  //
  const gifBuffer = Buffer.from(
    'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==',
    'base64'
  );
  let req = t.context.api
    .post('/v1/emails')
    .auth(user[config.userFields.apiToken]);
  for (let i = 0; i < 50; i++) {
    req = req.attach('attachments', gifBuffer, `image${i}.gif`);
  }

  req = req
    .field('from', `${alias.name}@${domain.name}`)
    .field('to', 'test@foo.com')
    .field('subject', 'test')
    .field('text', 'test message');
  for (let i = 0; i < 200; i++) {
    req = req.field(`headers[X-Test-${i}]`, String(i));
  }

  const res = await req;
  t.is(res.status, 200, `${res.text}`);
  t.true(res.body.message.includes('name=image49.gif'));

  // (and a field name is nested no deeper than a form is: see
  // helpers/multipart.js)
  for (const levels of [33, 84]) {
    const nested = await t.context.api
      .post('/v1/emails')
      .auth(user[config.userFields.apiToken])
      .field('from', `${alias.name}@${domain.name}`)
      .field(`h${'[a]'.repeat(levels)}`, 'x');
    t.is(nested.status, 400);
    t.regex(nested.body.message, /^Field name nested too deep: h\[a]/);
  }
});

test('5+ day email bounce', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email]
    })
    .create();

  // TODO: write another test that leverages date in future

  // send another test that triggers `shouldBounce` logic
  const res = await t.context.api
    .post('/v1/emails')
    .auth(user[config.userFields.apiToken])
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json')
    .send({
      from: `${alias.name}@${domain.name}`,
      to: 'foo@bar.com',
      subject: 'beep',
      text: 'yo'
    });

  t.is(res.status, 200);

  //
  // process the email
  //
  {
    let email = await Emails.findOne({ id: res.body.id }).lean().exec();
    t.is(email.id, res.body.id);
    t.is(email.status, 'queued');

    await logger.info('email queued', {
      session: createSession(email),
      user: email.user,
      email: email._id,
      domains: [email.domain],
      ignore_hook: false
    });

    /*
    //
    // since we can't modify `created_at` with Mongoose
    // (though `{ timestamps: { createdAt: false } }` may work?)
    //
    const result = await Logs.collection.updateOne(
      {
        message: 'email queued',
        user: email.user,
        email: email._id,
        domains: { $in: [email.domain] }
      },
      {
        $set: {
          created_at: new Date(Date.now() - config.maxRetryDuration)
        }
      }
    );
    t.is(result.modifiedCount, 1);
    */
    await Emails.findByIdAndUpdate(email._id, {
      $set: {
        date: new Date(email.date).getTime() - config.maxRetryDuration
      }
    });

    /*
    // ensure log exists
    const shouldBounce = await Logs.exists({
      created_at: {
        $lte: new Date(Date.now() - config.maxRetryDuration)
      },
      message: 'email queued',
      email: {
        $eq: email._id,
        $exists: true
      }
    });
    t.true(
      shouldBounce &&
        typeof shouldBounce === 'object' &&
        typeof shouldBounce._id === 'object'
    );
    */

    await Emails.findByIdAndUpdate(email._id, {
      $set: {
        is_locked: false,
        status: 'queued'
      },
      $unset: { locked_at: 1, locked_by: 1 }
    });

    email = await Emails.findById(email._id).lean().exec();
    t.is(email.status, 'queued');
    t.is(email.is_locked, false);
    t.is(email.locked_at, undefined);
    t.is(email.locked_by, undefined);

    await processEmail({
      email,
      resolver,
      client
    });
  }

  // ensure bounced
  {
    const email = await Emails.findOne({ id: res.body.id }).lean().exec();
    delete email.message;
    t.is(email.id, res.body.id);
    t.is(email.status, 'bounced');
    t.true(email.rejectedErrors.length === 1);
    t.is(email.rejectedErrors[0].responseCode, 550);
    t.is(email.rejectedErrors[0].recipient, res.body.envelope.to[0]);
  }

  //
  // wait a second for redis connections to close (?)
  //
  // NOTE: we should fix this so we can remove this artificial delay
  //
  await setTimeout(1000);
});

test('smtp outbound spam block detection', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email]
    })
    .create();

  //
  // create emails
  //
  const truthSource = [...config.truthSources][0];
  const recipients = [
    `test-1@${truthSource}`,
    `test-2@${truthSource}`,
    `test-3@${truthSource}`
  ];

  // spoof dns records
  const map = new Map();

  // dkim
  map.set(
    `txt:${domain.dkim_key_selector}._domainkey.${domain.name}`,
    resolver.spoofPacket(
      `${domain.dkim_key_selector}._domainkey.${domain.name}`,
      'TXT',
      [`v=DKIM1; k=rsa; p=${domain.dkim_public_key.toString('base64')};`],
      true,
      ms('5m')
    )
  );

  // spf
  map.set(
    `txt:${env.WEB_HOST}`,
    resolver.spoofPacket(
      `${env.WEB_HOST}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true
    )
  );

  // cname
  map.set(
    `cname:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'CNAME',
      [env.WEB_HOST],
      true,
      ms('5m')
    )
  );

  // cname -> txt
  map.set(
    `txt:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true
    )
  );

  // dmarc
  map.set(
    `txt:_dmarc.${domain.name}`,
    resolver.spoofPacket(
      `_dmarc.${domain.name}`,
      'TXT',
      [
        // TODO: consume dmarc reports and parse dmarc-$domain
        `v=DMARC1; p=reject; pct=100; rua=mailto:dmarc-${domain.id}@forwardemail.net;`
      ],
      true,
      ms('5m')
    )
  );

  //
  // spoof envelope RCPT TO mx records
  //
  for (const to of recipients) {
    const [, recipientDomain] = to.split('@');
    // A
    map.set(
      `a:${recipientDomain}`,
      resolver.spoofPacket(recipientDomain, 'A', [IP_ADDRESS], true)
    );
    // MX
    map.set(
      `mx:${recipientDomain}`,
      resolver.spoofPacket(
        `mx:${recipientDomain}`,
        'MX',
        [{ exchange: recipientDomain, priority: 0 }],
        true,
        ms('5m')
      )
    );
  }

  // store spoofed dns cache
  await resolver.options.cache.mset(map);

  // spin up a test smtp server that simply responds with spam rejection
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  const server = new SMTPServer({
    disabledCommands: ['AUTH'],
    onRcptTo(address, session, fn) {
      fn(new Error('Message detected as spam'));
    },
    onConnect(session, fn) {
      fn();
    },
    onData(stream, session, fn) {
      const chunks = [];
      const writer = new Writable({
        write(chunk, encoding, fn) {
          chunks.push(chunk);
          fn();
        }
      });
      stream.pipe(writer);
      stream.on('end', () => {
        fn();
      });
    },
    logger: false,
    secure: false
  });

  // start test smtp server
  await pify(server.listen.bind(server))(port);

  const createAndProcess = async (to) => {
    const response = await t.context.api
      .post('/v1/emails')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        from: `${alias.name}@${domain.name}`,
        to,
        subject: 'spam',
        text: 'yo'
      });

    t.is(response.status, 200);

    // validate envelope
    t.is(response.body.envelope.from, `${alias.name}@${domain.name}`);
    t.deepEqual(response.body.envelope.to, [to]);

    //
    // process the email
    //
    const queuedEmail = await Emails.findOne({ id: response.body.id })
      .lean()
      .exec();
    t.is(queuedEmail.id, response.body.id);
    t.is(queuedEmail.status, 'queued');

    await processEmail({
      email: queuedEmail,
      port,
      resolver,
      client
    });

    //
    // ensure email bounced (the receiving server refused it)
    //
    const rejectedEmail = await Emails.findOne({ id: response.body.id })
      .lean()
      .exec();
    delete rejectedEmail.message;
    t.is(rejectedEmail.id, response.body.id);
    t.is(rejectedEmail.status, 'bounced');
    t.deepEqual(rejectedEmail.accepted, []);
    t.true(rejectedEmail.rejectedErrors.length === 1);
    t.is(rejectedEmail.rejectedErrors[0].responseCode, 550);
    t.is(rejectedEmail.rejectedErrors[0].recipient, to);

    // the server's own answer is kept
    t.is(rejectedEmail.rejectedErrors[0].code, 'EENVELOPE');
    t.is(
      rejectedEmail.rejectedErrors[0].response,
      '550 Message detected as spam'
    );
    t.is(rejectedEmail.rejectedErrors[0].responseCode, 550);
    t.is(rejectedEmail.rejectedErrors[0].bounceInfo.category, 'spam');
    t.is(rejectedEmail.rejectedErrors[0].command, 'RCPT TO');

    return {
      response,
      email: rejectedEmail
    };
  };

  // first trusted-source detection should reject the message but not suspend
  await createAndProcess(recipients[0]);
  let isSuspended = await Domains.exists({
    _id: domain._id,
    is_smtp_suspended: true
  });
  t.false(Boolean(isSuspended));

  // second trusted-source detection should still not suspend
  await createAndProcess(recipients[1]);
  isSuspended = await Domains.exists({
    _id: domain._id,
    is_smtp_suspended: true
  });
  t.false(Boolean(isSuspended));

  // third trusted-source detection across distinct recipients should suspend
  const thirdAttempt = await createAndProcess(recipients[2]);
  isSuspended = await Domains.exists({
    _id: domain._id,
    is_smtp_suspended: true
  });
  t.true(
    isSuspended &&
      typeof isSuspended === 'object' &&
      typeof isSuspended._id === 'object'
  );

  // ensure future attempts to deliver emails throw suspension error
  {
    let email = await Emails.findById(thirdAttempt.email._id).lean().exec();
    delete email.message;
    t.is(email.id, thirdAttempt.response.body.id);
    t.is(email.status, 'bounced');
    await Emails.findByIdAndUpdate(email._id, {
      $set: { is_locked: false, status: 'queued' },
      $unset: { locked_at: 1, locked_by: 1 }
    });

    email = await Emails.findById(email._id).lean().exec();
    t.is(email.status, 'queued');
    t.is(email.is_locked, false);
    t.is(email.locked_at, undefined);
    t.is(email.locked_by, undefined);

    await processEmail({
      email,
      port,
      resolver,
      client
    });
  }

  // latest error should not have been attempted (should have returned early)
  {
    const email = await Emails.findOne({ id: thirdAttempt.response.body.id })
      .lean()
      .exec();
    delete email.message;
    t.is(email.id, thirdAttempt.response.body.id);
    t.is(email.status, 'bounced');
    t.deepEqual(email.accepted, []);
    t.true(email.rejectedErrors.length === 1);
    t.is(email.rejectedErrors[0].responseCode, 550);
    t.is(
      email.rejectedErrors[0].recipient,
      thirdAttempt.response.body.envelope.to[0]
    );
    t.true(email.rejectedErrors[0].error === undefined);
  }

  // cleanup: close the test smtp server
  await pify(server.close.bind(server))();

  //
  // wait a second for redis connections to close (?)
  //
  // NOTE: we should fix this so we can remove this artificial delay
  //
  await setTimeout(1000);
});

test('creates, retrieves, and lists domains', async (t) => {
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

  // create domain
  {
    const res = await t.context.api
      .post('/v1/domains')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        domain: 'testdomain1.com',
        catchall: 'false'
      });

    t.is(res.status, 200);
    // (a created or retrieved domain also has its DNS records as a zone file)
    t.deepEqual(
      _.sortBy(Object.keys(res.body)),
      _.sortBy([...keys, 'zone_file'])
    );
    t.regex(
      res.body.zone_file,
      /^testdomain1\.com\.\s+3600 IN MX\s+0 mx1\.forwardemail\.net\.$/m
    );
    t.true(
      res.body.zone_file.includes(
        `"${config.recordPrefix}-site-verification=${res.body.verification_record}"`
      )
    );
  }

  // list domains
  // (excludes "invites", "locale", and "members")
  {
    const res = await t.context.api
      .get('/v1/domains')
      .auth(user[config.userFields.apiToken])
      .set('Accept', 'application/json')
      .send();

    t.is(res.status, 200);
    t.is(res.body.length, 1);
    t.deepEqual(
      _.sortBy(Object.keys(res.body[0])),
      _.sortBy(_.without(keys, 'invites', 'members'))
    );
  }

  // retrieve domain
  // (excludes "locale")
  {
    const res = await t.context.api
      .get('/v1/domains/testdomain1.com')
      .auth(user[config.userFields.apiToken])
      .set('Accept', 'application/json')
      .send();

    t.is(res.status, 200);
    t.deepEqual(
      _.sortBy(Object.keys(res.body)),
      _.sortBy([...keys, 'zone_file'])
    );
    t.true(res.body.zone_file.includes('_dmarc.testdomain1.com.'));
  }

  // update domain
  {
    const res = await t.context.api
      .put('/v1/domains/testdomain1.com')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        ignore_mx_check: true
      });

    t.is(res.status, 200);
    t.deepEqual(_.sortBy(Object.keys(res.body)), keys);
  }
});

test('create domain without catchall', async (t) => {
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

  {
    const res = await t.context.api
      .post('/v1/domains')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        domain: 'testdomain1.com',
        catchall: 'false'
      });

    t.is(res.status, 200);
  }

  // list aliases for the domain should paginate response
  {
    const res = await t.context.api
      .get(`/v1/domains/testdomain1.com/aliases`)
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json');

    t.is(res.status, 200);
    t.deepEqual(res.body, []);
    t.is(res.headers['x-page-count'], '1');
    t.is(res.headers['x-page-current'], '1');
    t.is(res.headers['x-page-size'], '1');
    t.is(res.headers['x-item-count'], '0');
    t.is(
      res.headers.link,
      `<${t.context.apiURL}/v1/domains/testdomain1.com/aliases?page=1>; rel="last", <${t.context.apiURL}/v1/domains/testdomain1.com/aliases?page=1>; rel="first"`
    );
  }

  // list domains should paginate response
  {
    const res = await t.context.api
      .get('/v1/domains')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json');

    t.is(res.status, 200);
    t.is(res.body.length, 1);
    t.true(res.body[0].name === 'testdomain1.com');
    t.true(res.body[0].plan === 'enhanced_protection');

    // filter for properties for exposed values
    t.deepEqual(
      _.sortBy(Object.keys(res.body[0])),
      _.sortBy(_.without(keys, 'invites', 'members'))
    );
    t.is(res.headers['x-page-count'], '1');
    t.is(res.headers['x-page-current'], '1');
    t.is(res.headers['x-page-size'], '1');
    t.is(res.headers['x-item-count'], '1');
    t.is(
      res.headers.link,
      `<${t.context.apiURL}/v1/domains?page=1>; rel="last", <${t.context.apiURL}/v1/domains?page=1>; rel="first"`
    );
  }

  {
    const res = await t.context.api
      .post('/v1/domains')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        domain: 'testdomain2.com',
        catchall: false
      });

    t.is(res.status, 200);
  }

  {
    const res = await t.context.api
      .post('/v1/domains')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        domain: 'testdomain3.com',
        catchall: '0'
      });

    t.is(res.status, 200);
  }

  const res = await t.context.api
    .post('/v1/domains')
    .auth(user[config.userFields.apiToken])
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json')
    .send({
      domain: 'testdomain4.com',
      catchall: 0
    });

  t.is(res.status, 200);
});

test('lists emails', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email]
    })
    .create();

  let id;
  {
    const res = await t.context.api
      .post('/v1/emails')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        from: `${alias.name}@${domain.name}`,
        to: 'foo@bar.com',
        subject: `${emoji('tada')} beep`,
        text: 'yo'
      });

    t.is(res.status, 200);
    t.true(typeof res.body.id === 'string');
    t.is(res.body.subject, `${emoji('tada')} beep`);
    t.is(res.body.headers.Subject, `${emoji('tada')} beep`);
    t.deepEqual(
      _.sortBy(Object.keys(res.body)),
      _.sortBy([
        'deliveries',
        'rejectedErrors',
        'accepted',
        'alias',
        'created_at',
        'date',
        'domain',
        'envelope',
        'hard_bounces',
        'remote_address',
        'requireTLS',
        'size',
        'headers',
        'id',
        'is_bounce',
        'is_dsn',
        'is_locked',
        'is_redacted',
        'link',
        'message',
        'messageId',
        'object',
        'soft_bounces',
        'status',
        'subject',
        'updated_at',
        'user'
      ])
    );
    t.true(typeof res.body.message === 'string');
    id = res.body.id;
  }

  {
    const res = await t.context.api
      .get(`/v1/emails/${id}`)
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json');
    t.is(res.status, 200);
    t.true(typeof res.body.id === 'string');
    t.is(res.body.subject, `${emoji('tada')} beep`);
    t.is(res.body.headers.Subject, `${emoji('tada')} beep`);
    t.deepEqual(
      _.sortBy(Object.keys(res.body)),
      _.sortBy([
        'deliveries',
        'rejectedErrors',
        'accepted',
        'alias',
        'created_at',
        'date',
        'domain',
        'envelope',
        'hard_bounces',
        'remote_address',
        'requireTLS',
        'size',
        'headers',
        'id',
        'is_bounce',
        'is_dsn',
        'is_locked',
        'is_redacted',
        'link',
        'message',
        'messageId',
        'object',
        'soft_bounces',
        'status',
        'subject',
        'updated_at',
        'user'
      ])
    );
    t.true(typeof res.body.message === 'string');
  }

  {
    const res = await t.context.api
      .get('/v1/emails')
      .auth(user[config.userFields.apiToken])
      .set('Accept', 'application/json');

    t.is(res.status, 200);
    t.log(res.body);
    t.log(res.headers);
    t.is(res.headers['x-page-count'], '1');
    t.is(res.headers['x-page-current'], '1');
    t.is(res.headers['x-page-size'], '1');
    t.is(res.headers['x-item-count'], '1');
    t.is(
      res.headers.link,
      `<${t.context.apiURL}/v1/emails?page=1>; rel="last", <${t.context.apiURL}/v1/emails?page=1>; rel="first"`
    );

    t.is(res.body[0].id, id);
    t.is(res.body[0].subject, `${emoji('tada')} beep`);

    t.deepEqual(
      _.sortBy(Object.keys(res.body[0])),
      _.sortBy([
        // 'accepted',
        'alias',
        'created_at',
        'date',
        'deliveries',
        'domain',
        'envelope',
        'hard_bounces',
        'id',
        'is_bounce',
        'is_dsn',
        'is_locked',
        'is_redacted',
        'link',
        'messageId',
        'object',
        'remote_address',
        'requireTLS',
        'size',
        'soft_bounces',
        'status',
        'subject',
        'updated_at',
        'user'
      ])
    );
  }
});

test('retrieves email', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email]
    })
    .create();

  let id;
  {
    const res = await t.context.api
      .post('/v1/emails')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        from: `${alias.name}@${domain.name}`,
        to: 'foo@bar.com',
        subject: 'beep',
        text: 'yo'
      });

    t.is(res.status, 200);
    t.true(typeof res.body.id === 'string');
    t.is(res.body.subject, 'beep');
    id = res.body.id;
  }

  {
    const res = await t.context.api
      .get(`/v1/emails/${id}`)
      .auth(user[config.userFields.apiToken])
      .set('Accept', 'application/json');

    t.is(res.status, 200);
    t.is(res.body.id, id);
    t.is(res.body.subject, 'beep');
  }
});

test('404 instead of 500', async (t) => {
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
  const res = await t.context.api
    .get(`/v1/emails/512312312`)
    .auth(user[config.userFields.apiToken])
    .set('Accept', 'application/json');
  t.is(res.status, 404);
});

test('update email route is removed', async (t) => {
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

  const res = await t.context.api
    .put('/v1/emails/123')
    .auth(user[config.userFields.apiToken])
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json')
    .send({
      date: dayjs().add(10, 'minutes').toISOString()
    });

  t.is(res.status, 404);
});

test('removes email', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email]
    })
    .create();

  let id;
  {
    const res = await t.context.api
      .post('/v1/emails')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        from: `${alias.name}@${domain.name}`,
        to: 'foo@bar.com',
        subject: 'beep',
        text: 'yo'
      });

    t.is(res.status, 200);
    t.true(typeof res.body.id === 'string');
    t.is(res.body.subject, 'beep');
    id = res.body.id;
  }

  {
    const res = await t.context.api
      .delete(`/v1/emails/${id}`)
      .auth(user[config.userFields.apiToken])
      .set('Accept', 'application/json');

    t.is(res.status, 200);
    t.is(res.body.status, 'rejected');
  }
});

test('creates future-dated email', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email]
    })
    .create();

  // Create email for 5 minutes in the future
  const scheduledDate = dayjs().add(5, 'minutes').toDate();
  const res = await t.context.api
    .post('/v1/emails')
    .auth(user[config.userFields.apiToken])
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json')
    .send({
      from: `${alias.name}@${domain.name}`,
      to: 'foo@bar.com',
      subject: 'Scheduled Email Test',
      text: 'This is a scheduled email',
      date: scheduledDate.toISOString()
    });

  t.is(res.status, 200);
  t.true(typeof res.body.id === 'string');

  // Verify the email has queued status
  const email = await Emails.findOne({ id: res.body.id });
  t.is(email.status, 'queued');
  t.true(Math.abs(email.date.getTime() - scheduledDate.getTime()) < 1000);
});

test('creates queued email with immediate date', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email]
    })
    .create();

  // Create email with current date (should be queued, not scheduled)
  const res = await t.context.api
    .post('/v1/emails')
    .auth(user[config.userFields.apiToken])
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json')
    .send({
      from: `${alias.name}@${domain.name}`,
      to: 'foo@bar.com',
      subject: 'Immediate Email Test',
      text: 'This is an immediate email',
      date: new Date().toISOString()
    });

  t.is(res.status, 200);

  // Verify the email has queued status (not scheduled)
  const email = await Emails.findOne({ id: res.body.id });
  t.is(email.status, 'queued');
});

test('removes future-dated email', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email]
    })
    .create();

  // Create future-dated email
  const scheduledDate = dayjs().add(5, 'minutes').toDate();
  let id;
  {
    const res = await t.context.api
      .post('/v1/emails')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        from: `${alias.name}@${domain.name}`,
        to: 'foo@bar.com',
        subject: 'Scheduled Email Test',
        text: 'This is a scheduled email',
        date: scheduledDate.toISOString()
      });

    t.is(res.status, 200);
    t.is(res.body.status, 'queued');
    id = res.body.id;
  }

  // Delete the future-dated email
  {
    const res = await t.context.api
      .delete(`/v1/emails/${id}`)
      .auth(user[config.userFields.apiToken])
      .set('Accept', 'application/json');

    t.is(res.status, 200);
    t.is(res.body.status, 'rejected');
  }
});

test('smtp email blocklist', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  t.true(domain !== null);

  domain.smtp_emails_blocked.push('foo@foo.com', 'beep@beep.com');
  await domain.save();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email]
    })
    .create();

  //
  // create email
  //
  const res = await t.context.api
    .post('/v1/emails')
    .auth(user[config.userFields.apiToken])
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json')
    .send({
      from: `${alias.name}@${domain.name}`,
      to: 'foo@foo.com',
      subject: 'test',
      text: 'test'
    });

  t.is(res.status, 200);

  // validate envelope
  t.is(res.body.envelope.from, `${alias.name}@${domain.name}`);
  t.deepEqual(res.body.envelope.to, ['foo@foo.com']);

  // spoof dns records
  const map = new Map();

  // dkim
  map.set(
    `txt:${domain.dkim_key_selector}._domainkey.${domain.name}`,
    resolver.spoofPacket(
      `${domain.dkim_key_selector}._domainkey.${domain.name}`,
      'TXT',
      [`v=DKIM1; k=rsa; p=${domain.dkim_public_key.toString('base64')};`],
      true
    )
  );

  // spf
  map.set(
    `txt:${env.WEB_HOST}`,
    resolver.spoofPacket(
      `${env.WEB_HOST}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  // cname
  map.set(
    `cname:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'CNAME',
      [env.WEB_HOST],
      true
    )
  );

  // cname -> txt
  map.set(
    `txt:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  // dmarc
  map.set(
    `txt:_dmarc.${domain.name}`,
    resolver.spoofPacket(
      `_dmarc.${domain.name}`,
      'TXT',
      [
        // TODO: consume dmarc reports and parse dmarc-$domain
        `v=DMARC1; p=reject; pct=100; rua=mailto:dmarc-${domain.id}@forwardemail.net;`
      ],
      true
    )
  );

  //
  // spoof envelope RCPT TO mx records
  //
  for (const to of res.body.envelope.to) {
    const [, domain] = to.split('@');
    map.set(
      `mx:${domain}`,
      resolver.spoofPacket(
        `mx:${domain}`,
        'MX',
        [{ exchange: IP_ADDRESS, priority: 0 }],
        true,
        ms('5m')
      )
    );
  }

  // store spoofed dns cache
  await resolver.options.cache.mset(map);

  //
  // process the email
  //
  {
    const email = await Emails.findOne({ id: res.body.id }).lean().exec();
    t.is(email.id, res.body.id);
    t.is(email.status, 'queued');

    await processEmail({
      email,
      resolver,
      client
    });
  }

  //
  // ensure email rejected
  //
  {
    const email = await Emails.findOne({ id: res.body.id }).lean().exec();
    delete email.message; // suppress buffer output from console log
    t.is(email.id, res.body.id);
    t.is(email.status, 'rejected');
    t.deepEqual(email.accepted, []);
    t.true(email.rejectedErrors.length === 1);
    t.is(email.rejectedErrors[0].responseCode, 550);
    t.is(email.rejectedErrors[0].recipient, res.body.envelope.to[0]);
    t.is(
      email.rejectedErrors[0].message,
      'Recipient is blocked from sending mail to.'
    );
  }

  //
  // ensure email rejected
  //
  {
    // add another recipient so we test the plural version
    await Emails.findByIdAndUpdate(res.body.id, {
      $set: {
        is_locked: false,
        status: 'queued',
        'envelope.to': ['foo@foo.com', 'beep@beep.com']
      },
      $unset: { locked_at: 1, locked_by: 1 }
    });
    const email = await Emails.findOne({ id: res.body.id }).lean().exec();
    t.is(email.id, res.body.id);
    t.is(email.status, 'queued');

    await processEmail({
      email,
      resolver,
      client
    });
  }

  {
    const email = await Emails.findOne({ id: res.body.id }).lean().exec();
    t.is(email.id, res.body.id);
    t.is(email.status, 'rejected');
    t.deepEqual(email.accepted, []);
    t.true(email.rejectedErrors.length === 2);
    t.is(email.rejectedErrors[0].responseCode, 550);
    t.is(email.rejectedErrors[1].responseCode, 550);
    // (the one refused for good before keeps its error)
    const messages = Object.fromEntries(
      email.rejectedErrors.map((err) => [err.recipient, err.message])
    );
    t.is(
      messages[res.body.envelope.to[0]],
      'Recipient is blocked from sending mail to.'
    );
    t.is(
      messages[email.envelope.to.find((to) => to !== res.body.envelope.to[0])],
      'All recipients are blocked from sending mail to.'
    );
  }
});

test('error_code_if_disabled', async (t) => {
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

  let domain;
  {
    const res = await t.context.api
      .post('/v1/domains')
      .auth(user[config.userFields.apiToken])
      .send({
        domain: 'example.com'
      });
    t.is(res.status, 200);
    t.is(res.body.name, 'example.com');
    domain = res.body;
  }

  // create an alias with ! -> 250
  {
    const res = await t.context.api
      .post(`/v1/domains/${domain.name}/aliases`)
      .auth(user[config.userFields.apiToken])
      .send({
        name: 'foo',
        is_enabled: false,
        error_code_if_disabled: 250
      });
    t.is(res.status, 200);
    t.is(res.body.name, 'foo');
    t.is(res.body.is_enabled, false);
    t.is(res.body.error_code_if_disabled, 250);
  }

  // create an alias with !! -> 421
  {
    const res = await t.context.api
      .post(`/v1/domains/${domain.name}/aliases`)
      .auth(user[config.userFields.apiToken])
      .send({
        name: 'bar',
        is_enabled: false,
        error_code_if_disabled: 421
      });
    t.is(res.status, 200);
    t.is(res.body.name, 'bar');
    t.is(res.body.is_enabled, false);
    t.is(res.body.error_code_if_disabled, 421);
  }

  // create an alias with !!! -> 550
  {
    const res = await t.context.api
      .post(`/v1/domains/${domain.name}/aliases`)
      .auth(user[config.userFields.apiToken])
      .send({
        name: 'baz',
        is_enabled: false,
        error_code_if_disabled: 550
      });
    t.is(res.status, 200);
    t.is(res.body.name, 'baz');
    t.is(res.body.is_enabled, false);
    t.is(res.body.error_code_if_disabled, 550);
  }

  // errors when attempts to use invalid status code
  {
    const res = await t.context.api
      .post(`/v1/domains/${domain.name}/aliases`)
      .auth(user[config.userFields.apiToken])
      .send({
        name: 'beep',
        is_enabled: false,
        error_code_if_disabled: 123
      });
    t.is(res.status, 400);
    t.is(
      res.body.message,
      'Error code if disabled must be either 250, 421, or 550.'
    );
  }

  const res = await t.context.api
    .get('/v1/lookup')
    .auth(Array.isArray(env.API_SECRETS) ? env.API_SECRETS[0] : env.API_SECRETS)
    .query({
      verification_record: domain.verification_record
    });
  t.is(res.status, 200);
  t.deepEqual(res.body, {
    alias_has_wkd_disabled: false,
    alias_ids: [],
    alias_public_key: false,
    alias_smime_certificate: false,
    has_imap: false,
    mapping: [user.email, '!foo', '!!bar', '!!!baz'],
    vacation_responder: false
  });
});

test('encrypts and decrypts TXT', async (t) => {
  const input = 'forward-email=foo@bar.com';
  const res = await t.context.api
    .post('/v1/encrypt')
    .auth(Array.isArray(env.API_SECRETS) ? env.API_SECRETS[0] : env.API_SECRETS)
    .send({
      input
    });
  t.is(res.status, 200);
  t.true(res.text.startsWith('forward-email='));
  t.true(isBase64(res.text.split('forward-email=')[1]));
  t.is(
    decrypt(
      Buffer.from(res.text.split('forward-email=')[1], 'base64').toString(
        'utf8'
      ),
      env.TXT_ENCRYPTION_KEY
    ),
    'foo@bar.com'
  );
});

// TODO: this same test is on SMTP side too for consistency
test('parses UTF-8 encoded headers', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email]
    })
    .create();

  const raw = `From: Test <${alias.name}@${domain.name}>
To: Forward Email <support@forwardemail.net>
Subject: =?UTF-8?Q?Forward_Email_=E2=80=93_Code_Bug=3A_Erro?=
 =?UTF-8?Q?r_-_Mail_command_failed=3A_550_5=2E7=2E1?=
 =?UTF-8?Q?_Unfortunately=2C_messages_from_=5B164?=
 =?UTF-8?Q?=2E92=2E70=2E200=5D_weren=27t_sent=2E_Pl?=
 =?UTF-8?Q?ease_contact_your_Internet_service_provi?=
 =?UTF-8?Q?der_since_part_of_their_network_is_on_ou?=
 =?UTF-8?Q?r_block_list_=28S3150=29=2E_You_can_also?=
 =?UTF-8?Q?_refer_your_provider_to_http=3A//mail=2E?=
 =?UTF-8?Q?live=2Ecom/mail/troubleshooting=2Easpx?=
 =?UTF-8?Q?=23errors=2E_=5BName=3DProtocol_Filter_A?=
 =?UTF-8?Q?gent=5D=5BAGT=3DPFA=5D=5BMxId=3D11B98999?=
 =?UTF-8?Q?1C72A5F2=5D_=5BBL6PEPF00022571=2Enamprd0?=
 =?UTF-8?Q?2=2Eprod=2Eoutlook=2Ecom_2024-08-25T23?=
 =?UTF-8?Q?=3A54=3A32=2E568Z_08DCC4CC8ECEBA56=5D_?=
 =?UTF-8?Q?=2866cbc438d0090cee7c346279=29?=
Message-ID: <2774d75d-b6a2-7146-7eca-6b226d0ce5fc@forwardemail.net>
Date: Sun, 25 Aug 2024 23:54:33 +0000
Content-Type: text/plain; charset=utf-8
Content-Transfer-Encoding: quoted-printable

SYSTEM ALERT
`.trim();

  const res = await t.context.api
    .post('/v1/emails')
    .auth(user[config.userFields.apiToken])
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json')
    .send({
      raw
    });

  t.is(res.status, 200);

  t.is(
    res.body.headers.Subject,
    "Forward Email – Code Bug: Error - Mail command failed: 550 5.7.1 Unfortunately, messages from [164.92.70.200] weren't sent. Please contact your Internet service provider since part of their network is on our block list (S3150). You can also refer your provider to http://mail.live.com/mail/troubleshooting.aspx#errors. [Name=Protocol Filter Agent][AGT=PFA][MxId=11B989991C72A5F2] [BL6PEPF00022571.namprd02.prod.outlook.com 2024-08-25T23:54:32.568Z 08DCC4CC8ECEBA56] (66cbc438d0090cee7c346279)"
  );
});

// <https://github.com/forwardemail/forwardemail.net/issues/285>
test('alias pagination', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  for (let i = 0; i < 15; i++) {
    await t.context.aliasFactory
      .withState({
        name: dashify(falso.randFirstName().toLowerCase() + i.toString()),
        user: user._id,
        domain: domain._id,
        recipients: [falso.randEmail()]
      })
      .create();
  }

  {
    const res = await t.context.api
      .get(`/v1/domains/${domain.name}/aliases?page=1&limit=10`)
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json');
    t.is(res.status, 200);
    t.is(res.body.length, 10);
    t.is(res.headers['x-page-count'], '2');
    t.is(res.headers['x-page-current'], '1');
    t.is(res.headers['x-page-size'], '10');
    t.is(res.headers['x-item-count'], '15');
  }

  {
    const res = await t.context.api
      .get(`/v1/domains/${domain.name}/aliases?page=2&limit=10`)
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json');
    t.is(res.status, 200);
    t.is(res.body.length, 5);
    t.is(res.headers['x-page-count'], '2');
    t.is(res.headers['x-page-current'], '2');
    t.is(res.headers['x-page-size'], '5');
    t.is(res.headers['x-item-count'], '15');
  }
});

test('updates domain allowlist via API', async (t) => {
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

  // create domain
  {
    const res = await t.context.api
      .post('/v1/domains')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        domain: 'testdomain-allowlist.com',
        catchall: 'false'
      });

    t.is(res.status, 200);
  }

  // set allowlist with array of entries
  {
    const res = await t.context.api
      .put('/v1/domains/testdomain-allowlist.com/allowlist')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        allowlist: [
          '1.2.3.4',
          'example.com',
          'test@example.com',
          '*.GOV.CO',
          '*.gov.br',
          '*.github.io',
          '*.公司.cn',
          '*.example.com'
        ]
      });

    t.is(res.status, 200);
    t.deepEqual(_.sortBy(Object.keys(res.body)), keys);
    t.deepEqual(res.body.allowlist, [
      '1.2.3.4',
      'example.com',
      'test@example.com',
      '*.gov.co',
      '*.gov.br',
      '*.github.io',
      '*.xn--55qx5d.cn'
    ]);
    t.deepEqual(res.body.denylist, []);
  }

  // update allowlist with new entries (replaces previous)
  {
    const res = await t.context.api
      .put('/v1/domains/testdomain-allowlist.com/allowlist')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        allowlist: ['5.6.7.8']
      });

    t.is(res.status, 200);
    t.deepEqual(res.body.allowlist, ['5.6.7.8']);
  }

  // clear allowlist by sending empty array
  {
    const res = await t.context.api
      .put('/v1/domains/testdomain-allowlist.com/allowlist')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        allowlist: []
      });

    t.is(res.status, 200);
    t.deepEqual(res.body.allowlist, []);
  }
});

test('updates domain denylist via API', async (t) => {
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

  // create domain
  {
    const res = await t.context.api
      .post('/v1/domains')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        domain: 'testdomain-denylist.com',
        catchall: 'false'
      });

    t.is(res.status, 200);
  }

  // set denylist with array of entries
  {
    const res = await t.context.api
      .put('/v1/domains/testdomain-denylist.com/denylist')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        denylist: [
          '10.0.0.1',
          'spam.example.com',
          'spammer@example.com',
          '*.gov.co',
          '*.GOV.BR',
          '*.blogspot.com',
          '*.example.com'
        ]
      });

    t.is(res.status, 200);
    t.deepEqual(_.sortBy(Object.keys(res.body)), keys);
    // (a wildcard domain is saved as the domain, which covers its subdomains)
    t.deepEqual(res.body.denylist, [
      '10.0.0.1',
      'spam.example.com',
      'spammer@example.com',
      '*.gov.co',
      '*.gov.br',
      '*.blogspot.com',
      'example.com'
    ]);
    t.deepEqual(res.body.allowlist, []);
  }

  // an entry that is not valid is refused, and nothing is saved
  {
    const res = await t.context.api
      .put('/v1/domains/testdomain-denylist.com/denylist')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        denylist: ['192.168.1.1', 'not a domain', '*.', 42]
      });

    t.is(res.status, 400);
    t.regex(res.body.message, /Nothing was saved/);
    t.regex(res.body.message, /not a domain/);
    t.regex(res.body.message, /42/);
    const domain = await Domains.findOne({ name: 'testdomain-denylist.com' })
      .lean()
      .exec();
    t.is(domain.denylist.length, 7);
  }

  // update denylist with new entries (replaces previous)
  {
    const res = await t.context.api
      .put('/v1/domains/testdomain-denylist.com/denylist')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        denylist: ['192.168.1.1']
      });

    t.is(res.status, 200);
    t.deepEqual(res.body.denylist, ['192.168.1.1']);
  }

  // clear denylist by sending empty array
  {
    const res = await t.context.api
      .put('/v1/domains/testdomain-denylist.com/denylist')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        denylist: []
      });

    t.is(res.status, 200);
    t.deepEqual(res.body.denylist, []);
  }
});

test('allowlist and denylist are independent of each other', async (t) => {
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

  // create domain
  {
    const res = await t.context.api
      .post('/v1/domains')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        domain: 'testdomain-both-lists.com',
        catchall: 'false'
      });

    t.is(res.status, 200);
  }

  // set allowlist
  {
    const res = await t.context.api
      .put('/v1/domains/testdomain-both-lists.com/allowlist')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        allowlist: ['good.example.com']
      });

    t.is(res.status, 200);
    t.deepEqual(res.body.allowlist, ['good.example.com']);
    t.deepEqual(res.body.denylist, []);
  }

  // set denylist (should not affect allowlist)
  {
    const res = await t.context.api
      .put('/v1/domains/testdomain-both-lists.com/denylist')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        denylist: ['bad.example.com']
      });

    t.is(res.status, 200);
    t.deepEqual(res.body.allowlist, ['good.example.com']);
    t.deepEqual(res.body.denylist, ['bad.example.com']);
  }

  // update allowlist (should not affect denylist)
  {
    const res = await t.context.api
      .put('/v1/domains/testdomain-both-lists.com/allowlist')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        allowlist: ['trusted.example.com']
      });

    t.is(res.status, 200);
    t.deepEqual(res.body.allowlist, ['trusted.example.com']);
    t.deepEqual(res.body.denylist, ['bad.example.com']);
  }
});

test('allowlist deduplicates and lowercases entries', async (t) => {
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

  // create domain
  {
    const res = await t.context.api
      .post('/v1/domains')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        domain: 'testdomain-dedup.com',
        catchall: 'false'
      });

    t.is(res.status, 200);
  }

  // set allowlist with duplicates and mixed case
  {
    const res = await t.context.api
      .put('/v1/domains/testdomain-dedup.com/allowlist')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        allowlist: ['Example.COM', 'example.com', 'EXAMPLE.COM']
      });

    t.is(res.status, 200);
    // model pre-validate hook deduplicates and lowercases
    t.is(res.body.allowlist.length, 1);
    t.is(res.body.allowlist[0], 'example.com');
  }
});

//
// Alias Retention Tests
//

test('creates alias with retention=0 (default)', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const res = await t.context.api
    .post(`/v1/domains/${domain.name}/aliases`)
    .auth(user[config.userFields.apiToken])
    .send({
      name: 'retention-zero',
      retention: 0
    });

  t.is(res.status, 200);
  t.is(res.body.name, 'retention-zero');
  t.is(res.body.retention, 0);
});

test('creates alias without retention field (uses model default)', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const res = await t.context.api
    .post(`/v1/domains/${domain.name}/aliases`)
    .auth(user[config.userFields.apiToken])
    .send({
      name: 'retention-default'
    });

  t.is(res.status, 200);
  t.is(res.body.name, 'retention-default');
  t.is(res.body.retention, 0);
});

test('creates alias with valid retention=30', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const res = await t.context.api
    .post(`/v1/domains/${domain.name}/aliases`)
    .auth(user[config.userFields.apiToken])
    .send({
      name: 'retention-thirty',
      retention: 30
    });

  t.is(res.status, 200);
  t.is(res.body.name, 'retention-thirty');
  t.is(res.body.retention, 30);
});

test('updates alias retention from 0 to 90', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  // Create alias first
  const createRes = await t.context.api
    .post(`/v1/domains/${domain.name}/aliases`)
    .auth(user[config.userFields.apiToken])
    .send({
      name: 'retention-update'
    });

  t.is(createRes.status, 200);
  t.is(createRes.body.retention, 0);

  // Update retention
  const updateRes = await t.context.api
    .put(`/v1/domains/${domain.name}/aliases/${createRes.body.id}`)
    .auth(user[config.userFields.apiToken])
    .send({
      retention: 90
    });

  t.is(updateRes.status, 200);
  t.is(updateRes.body.retention, 90);
});

test('rejects alias creation with retention > 365', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const res = await t.context.api
    .post(`/v1/domains/${domain.name}/aliases`)
    .auth(user[config.userFields.apiToken])
    .send({
      name: 'retention-invalid',
      retention: 400
    });

  t.is(res.status, 400);
  t.is(res.body.message, phrases.ALIAS_RETENTION_INVALID);
});

test('rejects alias creation with negative retention', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const res = await t.context.api
    .post(`/v1/domains/${domain.name}/aliases`)
    .auth(user[config.userFields.apiToken])
    .send({
      name: 'retention-negative',
      retention: -5
    });

  t.is(res.status, 400);
  t.is(res.body.message, phrases.ALIAS_RETENTION_INVALID);
});

test('creates alias with empty string retention (form default)', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  // Simulate HTML form submission where number input sends empty string
  const res = await t.context.api
    .post(`/v1/domains/${domain.name}/aliases`)
    .auth(user[config.userFields.apiToken])
    .send({
      name: 'retention-empty-string',
      retention: ''
    });

  t.is(res.status, 200);
  t.is(res.body.name, 'retention-empty-string');
  t.is(res.body.retention, 0);
});

// =============================================================================
// Default Forwarding Address Tests
// =============================================================================

test('creates alias using default forwarding address when set', async (t) => {
  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate(),
      [config.userFields.defaultForwardingAddress]: 'custom@example.org'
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
      resolver,
      has_smtp: true
    })
    .create();

  const res = await t.context.api
    .post(`/v1/domains/${domain.name}/aliases`)
    .auth(user[config.userFields.apiToken])
    .send({
      name: 'fwd-test'
    });

  t.is(res.status, 200);
  t.is(res.body.name, 'fwd-test');
  t.deepEqual(res.body.recipients, ['custom@example.org']);
});

test('creates alias falling back to user email when default forwarding address is not set', async (t) => {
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
      resolver,
      has_smtp: true
    })
    .create();

  const res = await t.context.api
    .post(`/v1/domains/${domain.name}/aliases`)
    .auth(user[config.userFields.apiToken])
    .send({
      name: 'fwd-fallback'
    });

  t.is(res.status, 200);
  t.is(res.body.name, 'fwd-fallback');
  t.deepEqual(res.body.recipients, [user.email]);
});

test('sets default forwarding address via API account update', async (t) => {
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

  // Set a valid email as default forwarding address
  let res = await t.context.api
    .put('/v1/account')
    .auth(user[config.userFields.apiToken])
    .send({
      [config.userFields.defaultForwardingAddress]: 'forward-to@example.net'
    });

  t.is(res.status, 200);
  t.is(
    res.body[config.userFields.defaultForwardingAddress],
    'forward-to@example.net'
  );

  // Set a valid webhook URL
  res = await t.context.api
    .put('/v1/account')
    .auth(user[config.userFields.apiToken])
    .send({
      [config.userFields.defaultForwardingAddress]:
        'https://webhook.example.com/incoming'
    });

  t.is(res.status, 200);
  t.is(
    res.body[config.userFields.defaultForwardingAddress],
    'https://webhook.example.com/incoming'
  );

  // Clear the field by sending empty string
  res = await t.context.api
    .put('/v1/account')
    .auth(user[config.userFields.apiToken])
    .send({
      [config.userFields.defaultForwardingAddress]: ''
    });

  t.is(res.status, 200);
  t.is(res.body[config.userFields.defaultForwardingAddress], undefined);
});

test('cannot change the account email via API', async (t) => {
  const user = await createPaidUser(t);
  const { email } = user;

  let res = await t.context.api
    .put('/v1/account')
    .auth(user[config.userFields.apiToken])
    .set('Accept', 'application/json')
    .send({ email: 'attacker@example.com' });

  t.is(res.status, 400);
  t.is(res.body.message, phrases.EMAIL_CHANGE_NOT_ALLOWED_VIA_API);

  const fresh = await Users.findById(user._id).lean().exec();
  t.is(fresh.email, email);
  t.true(fresh[config.userFields.hasVerifiedEmail]);

  // sending the current email back (e.g. from GET /v1/account) is a no-op
  res = await t.context.api
    .put('/v1/account')
    .auth(user[config.userFields.apiToken])
    .set('Accept', 'application/json')
    .send({
      email: ` ${email.toUpperCase()} `,
      [config.passport.fields.givenName]: 'Test'
    });

  t.is(res.status, 200);
  t.is(res.body.email, email);
  t.is(res.body[config.passport.fields.givenName], 'Test');
});

test('default forwarding address accepts FQDN and IP', async (t) => {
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

  // Set a valid FQDN
  let res = await t.context.api
    .put('/v1/account')
    .auth(user[config.userFields.apiToken])
    .send({
      [config.userFields.defaultForwardingAddress]: 'mail.example.com'
    });

  t.is(res.status, 200);
  t.is(
    res.body[config.userFields.defaultForwardingAddress],
    'mail.example.com'
  );

  // Set a valid IP address
  res = await t.context.api
    .put('/v1/account')
    .auth(user[config.userFields.apiToken])
    .send({
      [config.userFields.defaultForwardingAddress]: '192.168.1.100'
    });

  t.is(res.status, 200);
  t.is(res.body[config.userFields.defaultForwardingAddress], '192.168.1.100');
});

test('alias_default_smtp_limit - set, validate, and apply to new aliases', async (t) => {
  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate(),
      [config.userFields.smtpLimit]: 300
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

  // create domain
  {
    const res = await t.context.api
      .post('/v1/domains')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        domain: 'testdomain-smtp-default.com',
        catchall: 'false'
      });
    t.is(res.status, 200);
    // Should default to 0
    t.is(res.body.alias_default_smtp_limit, 0);
  }

  // set alias_default_smtp_limit to 50
  {
    const res = await t.context.api
      .put('/v1/domains/testdomain-smtp-default.com')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        alias_default_smtp_limit: 50
      });
    t.is(res.status, 200);
    t.is(res.body.alias_default_smtp_limit, 50);
  }

  // create an alias - it should inherit the domain default
  {
    const res = await t.context.api
      .post('/v1/domains/testdomain-smtp-default.com/aliases')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        name: 'test-default-limit',
        recipients: [user.email]
      });
    t.is(res.status, 200);
    t.is(res.body.smtp_limit, 50);
  }

  // clear the domain default (set to 0)
  {
    const res = await t.context.api
      .put('/v1/domains/testdomain-smtp-default.com')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        alias_default_smtp_limit: 0
      });
    t.is(res.status, 200);
    t.is(res.body.alias_default_smtp_limit, 0);
  }

  // create another alias - should NOT get a default (domain default is 0)
  {
    const res = await t.context.api
      .post('/v1/domains/testdomain-smtp-default.com/aliases')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        name: 'test-no-default',
        recipients: [user.email]
      });
    t.is(res.status, 200);
    t.is(res.body.smtp_limit, 0);
  }
});

test('alias_default_smtp_limit - cannot exceed domain effective limit', async (t) => {
  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate(),
      [config.userFields.smtpLimit]: 300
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

  // create domain
  {
    const res = await t.context.api
      .post('/v1/domains')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        domain: 'testdomain-smtp-security.com',
        catchall: 'false'
      });
    t.is(res.status, 200);
  }

  // try to set alias_default_smtp_limit higher than the admin's limit (300)
  {
    const res = await t.context.api
      .put('/v1/domains/testdomain-smtp-security.com')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        alias_default_smtp_limit: 500
      });
    t.is(res.status, 400);
  }

  // set to exactly the admin's limit (should succeed)
  {
    const res = await t.context.api
      .put('/v1/domains/testdomain-smtp-security.com')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        alias_default_smtp_limit: 300
      });
    t.is(res.status, 200);
    t.is(res.body.alias_default_smtp_limit, 300);
  }

  // negative values should fail
  {
    const res = await t.context.api
      .put('/v1/domains/testdomain-smtp-security.com')
      .auth(user[config.userFields.apiToken])
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json')
      .send({
        alias_default_smtp_limit: -1
      });
    t.is(res.status, 400);
  }
});

test.serial(
  'custom S3 - private endpoint is refused before the bucket is probed',
  async (t) => {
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

    const hits = [];
    const server = http.createServer((req, res) => {
      hits.push(req.url);
      res.writeHead(200);
      res.end();
    });
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    // let the probe itself through so only the controller's own validation
    // can keep the request from being made
    const stub = sinon
      .stub(checkS3BucketAccess, 'isPrivateTarget')
      .resolves(false);

    try {
      {
        const res = await t.context.api
          .post('/v1/domains')
          .auth(user[config.userFields.apiToken])
          .set('Accept', 'application/json')
          .send({ domain: 'testdomain-custom-s3.com', catchall: 'false' });
        t.is(res.status, 200);
      }

      for (const s3Endpoint of [
        `http://127.0.0.1:${server.address().port}`,
        'http://169.254.169.254',
        'http://[::ffff:127.0.0.1]'
      ]) {
        const res = await t.context.api
          .put('/v1/domains/testdomain-custom-s3.com')
          .auth(user[config.userFields.apiToken])
          .set('Accept', 'application/json')
          .send({
            has_custom_s3: true,
            s3_endpoint: s3Endpoint,
            s3_access_key_id: 'access-key',
            s3_secret_access_key: 'secret-key',
            s3_bucket: 'test-bucket'
          });
        t.is(res.status, 400, `endpoint ${s3Endpoint}`);
        t.is(res.body.message, phrases.INVALID_LOCALHOST_URL);
      }

      t.is(hits.length, 0, 'the private endpoint must not be requested');
      t.false(stub.called);
    } finally {
      stub.restore();
      server.close();
    }
  }
);
