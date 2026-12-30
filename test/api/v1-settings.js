/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { Buffer } = require('node:buffer');

const dayjs = require('dayjs-with-plugins');
const ms = require('ms');
const test = require('ava');

const utils = require('../utils');
const config = require('#config');
const phrases = require('#config/phrases');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupApiServer);
test.beforeEach(utils.setupFactories);
test.afterEach.always(utils.teardownApiServer);

// Helper function to create alias auth header
function createAliasAuth(aliasEmail, pass) {
  return `Basic ${Buffer.from(`${aliasEmail}:${pass}`).toString('base64')}`;
}

// Helper function to create test alias with paid plan and IMAP enabled
async function createTestAlias(t) {
  let user = await t.context.userFactory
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

  user = await user.save();

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      resolver: t.context.resolver,
      has_smtp: true,
      ignore_mx_check: true
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email],
      has_imap: true
    })
    .create();

  const pass = await alias.createToken();
  await alias.save();

  // spoof dns records for paid domain verification
  const map = new Map();
  map.set(
    `txt:${domain.name}`,
    t.context.resolver.spoofPacket(
      domain.name,
      'TXT',
      [`${config.paidPrefix}${domain.verification_record}`],
      true,
      ms('5m')
    )
  );
  await t.context.resolver.options.cache.mset(map);

  return { user, domain, alias, pass };
}

test('gets alias settings with defaults', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .get('/v1/account')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  if (res.status !== 200)
    t.log('GET /v1/account response', {
      status: res.status,
      body: res.body
    });

  t.is(res.status, 200);
  t.is(res.body.settings.mail.archive_folder, null);
  t.is(res.body.settings.mail.sent_folder, null);
  t.is(res.body.settings.mail.drafts_folder, null);
  t.deepEqual(res.body.settings.label_settings, {});
  t.deepEqual(res.body.settings.aliases.defaults, {});
});

test('updates alias settings partially', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const payload = {
    settings: {
      mail: {
        archive_folder: 'Archive',
        sent_folder: 'Sent',
        drafts_folder: 'Drafts'
      },
      aliases: {
        defaults: { display_name: 'Me', signature: '-- Thanks' }
      }
    }
  };

  const res = await api
    .put('/v1/account')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(payload);

  if (res.status !== 200)
    t.log('PUT /v1/account response', {
      status: res.status,
      body: res.body
    });

  t.is(res.status, 200);
  t.is(res.body.settings.mail.archive_folder, 'Archive');
  t.is(res.body.settings.mail.sent_folder, 'Sent');
  t.is(res.body.settings.mail.drafts_folder, 'Drafts');
  t.is(res.body.settings.aliases.defaults.display_name, 'Me');
});

test('label CRUD', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  // initial labels list via account
  let res = await api.get('/v1/account').set('Authorization', auth);
  if (res.status !== 200)
    t.log('GET /v1/account response', {
      status: res.status,
      body: res.body
    });
  t.is(res.status, 200);
  t.deepEqual(res.body.settings.label_settings, {});

  // create label via account update
  res = await api
    .put('/v1/account')
    .set('Authorization', auth)
    .send({
      settings: {
        label_settings: {
          work: {
            name: 'Work',
            color: '#33AADD'
          }
        }
      }
    });
  if (res.status !== 200)
    t.log('PUT /v1/account (labels create) response', {
      status: res.status,
      body: res.body
    });
  t.is(res.status, 200);
  t.is(Object.keys(res.body.settings.label_settings).length, 1);
  t.is(res.body.settings.label_settings.work.name, 'Work');

  // update label (hide it)
  res = await api
    .put('/v1/account')
    .set('Authorization', auth)
    .send({
      settings: {
        label_settings: {
          work: {
            name: 'Work',
            color: '#112233',
            hidden: true
          }
        }
      }
    });
  if (res.status !== 200)
    t.log('PUT /v1/account (labels update) response', {
      status: res.status,
      body: res.body
    });
  t.is(res.status, 200);
  t.is(res.body.settings.label_settings.work.hidden, true);
  t.is(res.body.settings.label_settings.work.color, '#112233');

  // list returns label regardless of hidden
  res = await api.get('/v1/account').set('Authorization', auth);
  t.is(res.status, 200);
  t.is(Object.keys(res.body.settings.label_settings).length, 1);
  t.is(res.body.settings.label_settings.work.name, 'Work');

  // delete label
  res = await api
    .put('/v1/account')
    .set('Authorization', auth)
    .send({ settings: { label_settings: {} } });
  t.is(res.status, 200);

  res = await api.get('/v1/account').set('Authorization', auth);
  t.is(res.status, 200);
  t.deepEqual(res.body.settings.label_settings, {});
});

test('rejects invalid settings payloads', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  // invalid archive_folder type
  let res = await api
    .put('/v1/account')
    .set('Authorization', auth)
    .send({ settings: { mail: { archive_folder: 12345 } } });
  t.is(res.status, 400);

  // invalid sent_folder type
  res = await api
    .put('/v1/account')
    .set('Authorization', auth)
    .send({ settings: { mail: { sent_folder: 12345 } } });
  t.is(res.status, 400);

  // invalid drafts_folder type
  res = await api
    .put('/v1/account')
    .set('Authorization', auth)
    .send({ settings: { mail: { drafts_folder: 12345 } } });
  t.is(res.status, 400);

  // invalid aliases.defaults
  res = await api
    .put('/v1/account')
    .set('Authorization', auth)
    .send({ settings: { aliases: { defaults: ['not-an-object'] } } });
  t.is(res.status, 400);
});

test('rejects invalid label keyword and color', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  // invalid keyword (spaces)
  let res = await api
    .put('/v1/account')
    .set('Authorization', auth)
    .send({
      settings: {
        label_settings: {
          'bad keyword': {
            name: 'Bad',
            color: '#33AADD'
          }
        }
      }
    });
  t.is(res.status, 400);

  // invalid color
  res = await api
    .put('/v1/account')
    .set('Authorization', auth)
    .send({
      settings: {
        label_settings: {
          badcolor: {
            name: 'Bad Color',
            color: 'red'
          }
        }
      }
    });
  t.is(res.status, 400);

  // label_settings must contain object values
  res = await api
    .put('/v1/account')
    .set('Authorization', auth)
    .send({
      settings: {
        label_settings: {
          work: 'not-an-object'
        }
      }
    });
  t.is(res.status, 400);
});

test('keeps the preferences of the mail apps with the alias', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass, user } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);
  const put = (preferences) =>
    api
      .put('/v1/account')
      .set('Authorization', auth)
      .send({ settings: { preferences } });

  // none to begin with
  let res = await api.get('/v1/account').set('Authorization', auth);
  t.is(res.status, 200);
  t.deepEqual(res.body.settings.preferences, {});

  res = await put({ theme: 'dark', signature: 'Kind regards,\nAlex' });
  t.is(res.status, 200);
  t.deepEqual(res.body.settings.preferences, {
    theme: 'dark',
    signature: 'Kind regards,\nAlex'
  });

  // another device saves another one: both are kept
  res = await put({ undo_send_delay: '10' });
  t.is(res.status, 200);
  t.deepEqual(res.body.settings.preferences, {
    theme: 'dark',
    signature: 'Kind regards,\nAlex',
    undo_send_delay: '10'
  });

  // one is changed, and `null` removes one
  res = await put({ theme: 'light', signature: null });
  t.is(res.status, 200);
  t.deepEqual(res.body.settings.preferences, {
    theme: 'light',
    undo_send_delay: '10'
  });

  // (the other settings are left as they were, and so are the preferences
  // when the other settings are saved)
  res = await api
    .put('/v1/account')
    .set('Authorization', auth)
    .send({ settings: { mail: { archive_folder: 'Archive' } } });
  t.is(res.status, 200);
  t.is(res.body.settings.mail.archive_folder, 'Archive');
  t.deepEqual(res.body.settings.preferences, {
    theme: 'light',
    undo_send_delay: '10'
  });

  res = await api.get('/v1/account').set('Authorization', auth);
  t.deepEqual(res.body.settings.preferences, {
    theme: 'light',
    undo_send_delay: '10'
  });

  // they are for whoever signs in to the alias: an admin of the domain that
  // lists its aliases with an API token is not given them
  res = await api
    .get(`/v1/domains/${domain.name}/aliases`)
    .auth(user[config.userFields.apiToken]);
  t.is(res.status, 200);
  const listed = res.body.find((item) => item.name === alias.name);
  t.truthy(listed);
  t.false(JSON.stringify(listed).includes('undo_send_delay'));

  res = await api
    .get(`/v1/domains/${domain.name}/aliases/${alias.id}`)
    .auth(user[config.userFields.apiToken]);
  t.is(res.status, 200);
  t.false(JSON.stringify(res.body).includes('undo_send_delay'));
});

test('rejects preferences that are not small strings under plain names', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);
  const put = (preferences) =>
    api
      .put('/v1/account')
      .set('Authorization', auth)
      .send({ settings: { preferences } });

  let res = await put({ theme: 'dark' });
  t.is(res.status, 200);

  const many = {};
  for (let i = 0; i < 101; i++) many[`setting_${i}`] = 'on';

  const big = {};
  for (let i = 0; i < 5; i++) big[`setting_${i}`] = 'x'.repeat(32768);

  for (const [reason, preferences] of [
    ['not an object', ['dark']],
    ['not an object', 'dark'],
    ['a value that is not a string', { theme: true }],
    ['a value that is not a string', { theme: 1 }],
    ['a value that is not a string', { theme: { $ne: 'dark' } }],
    ['a value that is not a string', { theme: ['dark'] }],
    ['a value that is too long', { signature: 'x'.repeat(32769) }],
    ['a name with an upper case letter', { Theme: 'dark' }],
    ['a name that starts with a number', { '1theme': 'dark' }],
    ['a name with a dot', { 'theme.name': 'dark' }],
    ['a name with a dollar sign', { $set: 'dark' }],
    ['an empty name', { '': 'dark' }],
    ['a name that is too long', { ['t'.repeat(65)]: 'dark' }],
    ['a name of the prototype', JSON.parse('{"__proto__":"dark"}')],
    ['a name of the prototype', { constructor: 'dark' }],
    ['a name of the prototype', { prototype: 'dark' }],
    ['a key', { pgp_keys: 'armored' }],
    ['a key', { my_private_key: 'armored' }],
    ['a password', { imap_password: 'hunter2' }],
    ['a password', { passphrase: 'hunter2' }],
    ['a password', { api_token: 'abc' }],
    ['too many', many],
    ['too much in all', big]
  ]) {
    res = await put(preferences);
    t.is(res.status, 400, `${reason}`);
  }

  // (too many is counted with those already kept)
  delete many.setting_100;
  delete many.setting_99;
  res = await put(many);
  t.is(res.status, 200);
  res = await put({ one_more: 'on' });
  t.is(res.status, 400);

  // nothing that was refused is kept
  res = await api.get('/v1/account').set('Authorization', auth);
  t.is(res.status, 200);
  t.is(Object.keys(res.body.settings.preferences).length, 100);
  t.is(res.body.settings.preferences.theme, 'dark');
  t.is(res.body.settings.preferences.one_more, undefined);
  t.is(Object.getPrototypeOf(res.body.settings.preferences), Object.prototype);

  // and they are only for an alias: an API token has nowhere to keep them
  const { user } = await createTestAlias(t);
  res = await api
    .put('/v1/account')
    .auth(user[config.userFields.apiToken])
    .send({ settings: { preferences: { theme: 'dark' } } });
  t.not(res.body?.settings?.preferences?.theme, 'dark');
});

test('says what is wrong with a setting in plain words', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  // (the message itself, not an error object turned into text: that read
  //  "Error: preferences must be an object..." or "[object Object]")
  for (const [settings, message] of [
    [{ preferences: { Theme: 'dark' } }, phrases.SETTINGS_PREFERENCES_INVALID],
    [
      { label_settings: { 'bad keyword!': { name: 'x' } } },
      phrases.SETTINGS_LABEL_KEYWORD_INVALID
    ],
    [
      { aliases: { defaults: 'nope' } },
      phrases.SETTINGS_ALIASES_DEFAULTS_MUST_BE_OBJECT
    ],
    [{ mail: { archive_folder: 5 } }, phrases.SETTINGS_ARCHIVE_FOLDER_INVALID]
  ]) {
    const res = await api
      .put('/v1/account')
      .set('Authorization', auth)
      .send({ settings });
    t.is(res.status, 400);
    t.is(res.body.message, message);
  }
});
