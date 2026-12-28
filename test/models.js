/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const timers = require('node:timers/promises');

const sinon = require('sinon');
const test = require('ava');
const Redis = require('ioredis-mock');

const ms = require('ms');
const utils = require('./utils');

const config = require('#config');
const { Aliases, Domains, Users } = require('#models');
const createTangerine = require('#helpers/create-tangerine');

const client = new Redis();
client.setMaxListeners(0);
const resolver = createTangerine(client);

test.before(utils.setupMongoose);

// <https://github.com/forwardemail/forwardemail.net/issues/229>
test('correctly parses TXT records', async (t) => {
  // spoof dns records
  const map = new Map();

  map.set(
    `txt:test.com`,
    resolver.spoofPacket(
      'test.com',
      'TXT',
      [`forward-email=alias:https://requestbin.com/r/en8pfhdgcculn`],
      true,
      ms('5m')
    )
  );

  // store spoofed dns cache
  await resolver.options.cache.mset(map);

  {
    const records = await resolver.resolveTxt('test.com');
    t.deepEqual(records, [
      [`forward-email=alias:https://requestbin.com/r/en8pfhdgcculn`]
    ]);
  }

  {
    const records = await Domains.getTxtAddresses(
      'test.com',
      'en',
      false,
      resolver,
      false // purgeCache = false
    );
    t.is(records.hasRegex, false);
  }
});

test('escapes TXT record values in error messages shown as HTML', async (t) => {
  const map = new Map();
  map.set(
    'txt:html-in-txt.com',
    resolver.spoofPacket(
      'html-in-txt.com',
      'TXT',
      [
        'forward-email=x:<meta http-equiv=refresh content=0;url=https://evil.example>'
      ],
      true,
      ms('5m')
    )
  );
  await resolver.options.cache.mset(map);

  const { errors } = await Domains.getTxtAddresses(
    'html-in-txt.com',
    'en',
    false,
    resolver,
    false
  );
  t.is(errors.length, 1);
  t.false(errors[0].message.includes('<meta'));
  t.true(
    errors[0].message.includes(
      '&lt;meta http-equiv=refresh content=0;url=https://evil.example&gt;'
    )
  );
});

// the DNS answers of a domain, with a TXT record that comes after its MX
function getResolver(txt, mx) {
  const notFound = async () => {
    const err = new Error('not found');
    err.code = 'ENOTFOUND';
    throw err;
  };

  return {
    async resolveTxt() {
      await timers.setTimeout(50);
      return txt;
    },
    async resolveMx() {
      return mx.map((exchange) => ({ exchange, priority: 0 }));
    },
    resolveNs: notFound,
    resolve4: notFound,
    resolve6: notFound,
    resolve: notFound
  };
}

const paidDomain = {
  name: 'example.com',
  locale: 'en',
  plan: 'team',
  verification_record: 'abcdefghij'
};

test('a correct verification record counts whatever the MX records are', async (t) => {
  const check = (record, mx) =>
    Domains.getVerificationResults(
      paidDomain,
      getResolver([[`${config.paidPrefix}${record}`]], mx)
    );
  let result = await check('abcdefghij', ['aspmx.l.google.com']);
  t.true(result.txt);
  t.false(result.mx);
  result = await check('klmnopqrst', ['aspmx.l.google.com']);
  t.false(result.txt);
});

test('MX records of ours next to others are told apart from others alone', async (t) => {
  const check = async (mx) => {
    const { errors } = await Domains.getVerificationResults(
      paidDomain,
      getResolver([[`${config.paidPrefix}abcdefghij`]], mx)
    );
    return errors.some((err) => err.has_multiple_exchanges);
  };

  t.true(await check([config.exchanges[0], 'aspmx.l.google.com']));
  t.false(await check(['aspmx.l.google.com']));
  t.false(await check(config.exchanges));
});

test('the text of a custom verification email follows its HTML', async (t) => {
  utils.setupFactories(t);
  const user = await t.context.userFactory
    .withState({ plan: 'enhanced_protection' })
    .create();
  await Users.updateOne(
    { _id: user._id },
    { $set: { plan: 'enhanced_protection' } }
  );
  let domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: 'enhanced_protection',
      skip_verification: true,
      has_custom_verification: true,
      custom_verification: { html: '<p>one VERIFICATION_LINK</p>' }
    })
    .create();
  t.true(domain.custom_verification.text.includes('one'));

  domain = await Domains.findById(domain._id);
  domain.skip_verification = true;
  domain.custom_verification.html = '<p>two VERIFICATION_LINK</p>';
  await domain.save();
  t.is(domain.custom_verification.text, 'two VERIFICATION_LINK');
});

test.serial(
  'saving an alias does not read every alias of the domain',
  async (t) => {
    utils.setupFactories(t);
    const user = await t.context.userFactory.create();
    const domain = await t.context.domainFactory
      .withState({
        members: [{ user: user._id, group: 'admin' }],
        plan: 'free',
        skip_verification: true
      })
      .create();
    const spy = sinon.spy(Aliases, 'aggregate');
    t.teardown(() => spy.restore());
    const flags = async () => {
      const { has_catchall: hasCatchall, has_regex: hasRegex } =
        await Domains.findById(domain._id).lean().exec();
      return [Boolean(hasCatchall), Boolean(hasRegex)];
    };

    const create = (name) =>
      t.context.aliasFactory
        .withState({
          name,
          user: user._id,
          domain: domain._id,
          recipients: ['user@example.com']
        })
        .create();

    await create('hello');
    t.deepEqual(await flags(), [false, false]);
    await create('*');
    t.deepEqual(await flags(), [true, false]);
    await create('/^test/');
    t.deepEqual(await flags(), [true, true]);
    t.false(
      spy
        .getCalls()
        .some((call) => String(call.args[0][0].$match?.domain) === domain.id)
    );
  }
);
