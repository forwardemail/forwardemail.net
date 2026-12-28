/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// A host's settings are those of the domain whose aliases get its mail (see
// `getVerifiedDomain` in `helpers/get-settings.js`): mail to a subdomain
// routed to a domain's aliases is checked against that domain's allowlist,
// denylist and protections, not the defaults.
//

const { randomUUID } = require('node:crypto');

const test = require('ava');
const { ObjectId } = require('mongoose').Types;

const utils = require('../utils');

const Domains = require('#models/domains');
const encryptTxt = require('#controllers/web/encrypt');
const getMaxForwardedAddresses = require('#helpers/get-max-forwarded-addresses');
const getSettings = require('#helpers/get-settings');
const port = require('#controllers/api/v1/port');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);

// (a resolver of these TXT records, by host; none: ENOTFOUND)
function resolverOf(records) {
  return {
    async resolveTxt(name) {
      if (records[name]) return records[name].map((record) => [record]);
      const err = new Error(`queryTxt ENOTFOUND ${name}`);
      err.code = 'ENOTFOUND';
      throw err;
    }
  };
}

async function insertDomain(overrides) {
  const _id = new ObjectId();
  const domain = {
    _id,
    id: _id.toString(),
    name: `${randomUUID().slice(0, 8)}.example.com`,
    plan: 'enhanced_protection',
    verification_record: randomUUID().slice(0, 10),
    denylist: ['spammer.example'],
    require_tls_inbound: true,
    has_adult_content_protection: true,
    webhook_key: 'key',
    smtp_port: '2525',
    ...overrides
  };
  await Domains.collection.insertOne(domain);
  return domain;
}

const verification = (domain) =>
  `forward-email-site-verification=${domain.verification_record}`;

function assertDomainSettings(t, settings) {
  t.deepEqual(settings.denylist, ['spammer.example']);
  t.true(settings.require_tls_inbound);
  t.true(settings.has_adult_content_protection);
  t.is(settings.webhook_key, 'key');
  t.is(settings.port, '2525');
}

test('the domain itself has its settings', async (t) => {
  const domain = await insertDomain();
  assertDomainSettings(
    t,
    await getSettings(
      domain.name,
      resolverOf({ [domain.name]: [verification(domain)] })
    )
  );
});

test('a port encrypted with /encrypt is decrypted', async (t) => {
  const name = `${randomUUID().slice(0, 8)}.example.com`;
  const ctx = {
    api: true,
    request: { body: { input: 'forward-email-port=2526' } }
  };
  await encryptTxt(ctx);
  t.regex(ctx.body, /^forward-email-port=(?!2526)/);

  const resolver = resolverOf({ [name]: [ctx.body] });
  let settings = await getSettings(name, resolver);
  t.is(settings.port, '2526');
  const res = { query: { domain: name }, resolver, logger: { debug() {} } };
  await port(res);
  t.deepEqual(res.body, { port: '2526' });

  // (a plain port can look like base64)
  const plain = resolverOf({ [name]: ['forward-email-port=2526'] });
  settings = await getSettings(name, plain);
  t.is(settings.port, '2526');
});

test('a domain stored without a port keeps its settings', async (t) => {
  const domain = await insertDomain();
  await Domains.collection.updateOne(
    { _id: domain._id },
    { $unset: { smtp_port: 1 } }
  );
  const settings = await getSettings(
    domain.name,
    resolverOf({ [domain.name]: [verification(domain)] })
  );
  t.deepEqual(settings.denylist, ['spammer.example']);
  t.true(settings.require_tls_inbound);
  t.is(settings.port, '25');
});

test('a subdomain publishing the domain’s verification has the domain’s settings', async (t) => {
  const domain = await insertDomain();
  const sub = `mail.${domain.name}`;
  assertDomainSettings(
    t,
    await getSettings(sub, resolverOf({ [sub]: [verification(domain)] }))
  );

  // (not another domain publishing it)
  const settings = await getSettings(
    'other.example.net',
    resolverOf({ 'other.example.net': [verification(domain)] })
  );
  t.deepEqual(settings.denylist, []);
  t.false(settings.require_tls_inbound);
  t.is(settings.webhook_key, undefined);
});

test('a subdomain without records of its own has the settings of a root domain that opted in to subdomain forwarding', async (t) => {
  const root = `${randomUUID().slice(0, 8)}.com`;
  const domain = await insertDomain({
    name: root,
    allow_subdomain_forwarding: true
  });
  const resolver = resolverOf({ [root]: [verification(domain)] });
  assertDomainSettings(t, await getSettings(`anything.${root}`, resolver));
  assertDomainSettings(t, await getSettings(`a.b.${root}`, resolver));
  // (a port record alone is no forwarding of its own: the subdomain has the
  //  domain's settings, and the port it names itself, as before it had them)
  const withPort = await getSettings(
    `port.${root}`,
    resolverOf({
      [root]: [verification(domain)],
      [`port.${root}`]: ['forward-email-port=2526']
    })
  );
  assertDomainSettings(t, { ...withPort, port: '2525' });
  t.is(withPort.port, '2526');

  // (a subdomain with records of its own keeps its own)
  const own = await getSettings(
    `own.${root}`,
    resolverOf({
      [root]: [verification(domain)],
      [`own.${root}`]: ['forward-email=user@example.net']
    })
  );
  t.deepEqual(own.denylist, []);
  t.is(own.port, '25');
});

test('a root domain that did not opt in, is on the free plan, or publishes another value gives nothing to its subdomains', async (t) => {
  const cases = [
    { allow_subdomain_forwarding: false },
    { allow_subdomain_forwarding: true, plan: 'free' }
  ];
  for (const overrides of cases) {
    const root = `${randomUUID().slice(0, 8)}.com`;
    const domain = await insertDomain({ name: root, ...overrides });
    const err = await t.throwsAsync(
      getSettings(
        `anything.${root}`,
        resolverOf({ [root]: [verification(domain)] })
      )
    );
    // (as before: the host has no records)
    t.is(err.output.statusCode, 408, `${JSON.stringify(overrides)}`);
  }

  const root = `${randomUUID().slice(0, 8)}.com`;
  await insertDomain({ name: root, allow_subdomain_forwarding: true });
  const err = await t.throwsAsync(
    getSettings(
      `anything.${root}`,
      resolverOf({ [root]: ['forward-email-site-verification=someone-else'] })
    )
  );
  t.is(err.output.statusCode, 408);
});

test('a lookup that got no answer is answered with the status to retry', async (t) => {
  for (const code of ['ETIMEOUT', 'ESERVFAIL', 'ENOTFOUND']) {
    const resolver = {
      async resolveTxt(name) {
        throw Object.assign(new Error(`queryTxt ${code} ${name}`), { code });
      }
    };
    for (const lookup of [getSettings, getMaxForwardedAddresses]) {
      const err = await t.throwsAsync(lookup('example.com', resolver));
      t.is(err.output.statusCode, 408);
      t.is(err.code, code);
    }
  }
});
