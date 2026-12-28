/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The pages of a domain's mailboxes (their list and form), and the records
// and check of its outbound SMTP setup.
//

const { randomUUID } = require('node:crypto');

const Redis = require('ioredis-mock');
const falso = require('@ngneat/falso');
const ms = require('ms');
const sinon = require('sinon');
const test = require('ava');
const { JSDOM } = require('jsdom');

const utils = require('../utils');

const config = require('#config');
const createTangerine = require('#helpers/create-tangerine');
const importAliases = require('#controllers/web/my-account/import-aliases');
const { Aliases, Domains, Logs, Users } = require('#models');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupFactories);
test.beforeEach(async (t) => {
  t.context.password = falso.randPassword();
  let user = await t.context.userFactory.make();
  user = await Users.register(user, t.context.password);
  user[config.userFields.hasSetPassword] = true;
  user[config.userFields.hasVerifiedEmail] = true;
  user.timezone = 'America/Chicago';
  t.context.user = await user.save();
  await Users.updateOne(
    { _id: user._id },
    {
      $set: {
        plan: 'team',
        [config.userFields.planExpiresAt]: new Date(Date.now() + ms('30d'))
      }
    }
  );
  await utils.setupWebServer(t);
  await utils.loginUser(t);
});
test.afterEach.always(utils.teardownWebServer);

function makeDomain(t, state) {
  return t.context.domainFactory
    .withState({
      name: `test-${randomUUID()}.example.com`,
      members: [{ user: t.context.user._id, group: 'admin' }],
      plan: 'team',
      has_mx_record: true,
      has_txt_record: true,
      skip_verification: true,
      ...state
    })
    .create();
}

function makeAlias(t, domain, state) {
  return t.context.aliasFactory
    .withState({
      user: t.context.user._id,
      domain: domain._id,
      recipients: ['user@example.com'],
      ...state
    })
    .create();
}

async function open(t, path) {
  const res = await t.context.web.get(path).set('Accept', 'text/html');
  t.is(res.status, 200);
  return new JSDOM(res.text).window.document;
}

function textOf(document, selector) {
  return document.querySelector(selector).textContent.trim();
}

test('the list of mailboxes labels its backup formats and dates', async (t) => {
  const domain = await makeDomain(t);
  await makeAlias(t, domain, { has_imap: true });
  await makeAlias(t, domain, { has_imap: true });
  await makeAlias(t, domain, {
    has_imap: false,
    vacation_responder: {
      is_enabled: true,
      start_date: new Date('2026-12-25T00:00:00Z'),
      end_date: new Date('2026-12-31T00:00:00Z')
    }
  });
  const document = await open(
    t,
    `/en/my-account/domains/${domain.name}/aliases`
  );

  // every format has a label of its own, in the dialog of its mailbox
  const radios = [...document.querySelectorAll('input[name="format"]')];
  t.true(radios.length >= 6);
  t.is(new Set(radios.map((input) => input.id)).size, radios.length);
  for (const input of radios) {
    const label = input.parentElement.querySelector('label');
    t.is(label.getAttribute('for'), input.id);
    t.true(label.textContent.toLowerCase().includes(input.value));
  }

  // the days that were picked, whatever the time zone
  const dates = new Set(
    [
      ...document.querySelectorAll(
        '.badge-warning .dayjs[data-time-zone="UTC"]'
      )
    ].map((el) => el.textContent)
  );
  t.true(dates.has('12/25/26'));
  t.true(dates.has('12/31/26'));
});

test('the form of a mailbox labels its fields', async (t) => {
  const domain = await makeDomain(t);
  const alias = await makeAlias(t, domain);
  for (const path of ['new', alias.id]) {
    const document = await open(
      t,
      `/en/my-account/domains/${domain.name}/aliases/${path}`
    );
    const field = document.querySelector('#input-end-date');
    const form = field.closest('form');
    for (const label of form.querySelectorAll('label[for]'))
      t.truthy(
        document.querySelector(`#${label.htmlFor}`),
        `label for ${label.htmlFor}`
      );
  }
});

test('a 2048-bit DKIM key is one TXT record of two quoted strings', async (t) => {
  const domain = await makeDomain(t, { dkim_modulus_length: 2048 });
  const record = `v=DKIM1; k=rsa; p=${domain.dkim_public_key.toString(
    'base64'
  )};`;
  await Domains.updateOne(
    { _id: domain._id },
    { $set: { ns: ['ns1.hover.com', 'ns2.hover.com'] } }
  );
  const document = await open(
    t,
    `/en/my-account/domains/${domain.name}/verify-smtp`
  );
  t.is(document.querySelectorAll('[id^="copy-dkim"]').length, 1);
  const strings = textOf(document, '#copy-dkim').match(/"[^"]*"/g);
  t.is(strings.length, 2);
  t.true(strings.every((string) => string.length <= 257));
  t.is(strings.map((string) => string.slice(1, -1)).join(''), record);
  t.true(document.body.textContent.includes('Do not create two TXT records'));
});

test('the SMTP records of a subdomain have its name in their host', async (t) => {
  const root = `${randomUUID()}.com`;
  for (const [name, suffix] of [
    [`mail.${root}`, '.mail'],
    [root, '']
  ]) {
    const domain = await makeDomain(t, { name });
    const document = await open(
      t,
      `/en/my-account/domains/${domain.name}/verify-smtp`
    );
    t.is(textOf(document, '#copy-host-spf'), suffix.slice(1) || '@');
    t.is(textOf(document, '#copy-host-autoconfig'), `autoconfig${suffix}`);
    t.is(textOf(document, '#copy-host-autodiscover'), `autodiscover${suffix}`);
  }
});

const verified = {
  ns: false,
  dkim: true,
  returnPath: true,
  dmarc: true,
  strictDmarc: true,
  spf: true,
  autoconfig: true,
  autodiscover: true,
  hasLegitimateHosting: false,
  errors: []
};

test.serial(
  'verifying SMTP says to try again after a DNS error, and forgets a warning once fixed',
  async (t) => {
    const domain = await makeDomain(t, { has_smtp: true });
    await Domains.updateOne(
      { _id: domain._id },
      { $set: { missing_smtp_sent_at: new Date() } }
    );
    const verify = () =>
      t.context.web
        .post(`/en/my-account/domains/${domain.name}/verify-smtp`)
        .set('Accept', 'application/json')
        .send({});
    const stub = sinon.stub(Domains, 'verifySMTP');
    t.teardown(() => stub.restore());

    const err = new Error('Please try again in a moment');
    err.code = 'ETIMEOUT';
    stub.resolves({ ...verified, errors: [err] });
    let res = await verify();
    t.is(res.status, 400);
    t.true(res.body.message.includes('Please try again in a moment'));
    let fresh = await Domains.findById(domain._id).lean().exec();
    t.truthy(fresh.missing_smtp_sent_at);

    stub.resolves(verified);
    res = await verify();
    t.is(res.status, 200);
    fresh = await Domains.findById(domain._id).lean().exec();
    t.falsy(fresh.missing_smtp_sent_at);
  }
);

test('recipients are imported to the catch-all of another admin', async (t) => {
  const other = await t.context.userFactory.create();
  const domain = await makeDomain(t, {
    members: [
      { user: t.context.user._id, group: 'admin' },
      { user: other._id, group: 'admin' }
    ]
  });
  const alias = await makeAlias(t, domain, { name: '*', user: other._id });
  const client = new Redis({ keyPrefix: randomUUID() });
  const resolver = createTangerine(client);
  await resolver.options.cache.mset(
    new Map([
      [
        `txt:${domain.name}`,
        resolver.spoofPacket(
          domain.name,
          'TXT',
          ['forward-email=new@example.com'],
          true,
          ms('5m')
        )
      ]
    ])
  );
  // (the TXT records are otherwise looked up again)
  const resolveTxt = resolver.resolveTxt.bind(resolver);
  resolver.resolveTxt = (name) => resolveTxt(name);
  const ctx = {
    state: { domain, user: t.context.user, l: (path) => path },
    locale: 'en',
    resolver,
    logger: { warn() {}, error() {} },
    translate: (key) => key,
    translateError: (key) => new Error(key),
    accepts: () => false
  };
  await importAliases(ctx);
  t.true(ctx.body.message.includes('IMPORT_CATCHALL_SUCCESSFUL'));
  const fresh = await Aliases.findById(alias._id).lean().exec();
  t.deepEqual(fresh.recipients.sort(), ['new@example.com', 'user@example.com']);
  t.is(String(fresh.user), other.id);
});

test.serial('the logs of an account are counted up to a limit', async (t) => {
  const domain = await makeDomain(t);
  await Logs.collection.insertMany(
    Array.from({ length: 10_001 }, () => ({
      id: randomUUID(),
      hash: randomUUID(),
      domains: [domain._id]
    }))
  );
  const spy = sinon.spy(Logs, 'aggregate');
  t.teardown(() => spy.restore());
  const res = await t.context.web
    .get('/en/my-account/domains')
    .set('Accept', 'application/json')
    .set('X-Open-Startup', 'true');
  t.is(res.status, 200);
  const { value } = res.body.metrics.find(
    (metric) => metric.selector === '#metrics-total-logs'
  );
  t.is(value, '10,000+');
  const [, options] = spy.lastCall.args;
  t.is(options.maxTimeMS, 30_000);
});
