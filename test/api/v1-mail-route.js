/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { randomUUID } = require('node:crypto');

const ms = require('ms');
const test = require('ava');

const utils = require('../utils');

const config = require('#config');
const Domains = require('#models/domains');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupApiServer);
test.beforeEach(utils.setupFactories);
test.afterEach.always(utils.teardownApiServer);

const OURS = config.exchanges[0];
const ELSEWHERE = [{ exchange: 'filter.elsewhere.example', preference: 0 }];

// A domain with these MX and TXT records, as the API's resolver will see
// them (a spoofed MX packet takes the DNS name of the field, `preference`)
async function domainWith(t, { mx = [], txt = [] }) {
  const domain = `route-${randomUUID()}.example.com`;
  const { resolver } = t.context;
  await resolver.options.cache.mset(
    new Map([
      [`mx:${domain}`, resolver.spoofPacket(domain, 'MX', mx, true, ms('5m'))],
      [
        `txt:${domain}`,
        resolver.spoofPacket(domain, 'TXT', txt, true, ms('5m'))
      ]
    ])
  );
  return domain;
}

// its domain here, on a plan, with the verification record it was given
async function registered(t, name, plan = 'enhanced_protection') {
  const user = await t.context.userFactory.withState({ plan }).create();
  const domain = await t.context.domainFactory
    .withState({
      name,
      plan,
      members: [{ user: user._id, group: 'admin' }],
      resolver: t.context.resolver
    })
    .create();
  return `${config.paidPrefix}${domain.verification_record}`;
}

const ask = (t, domain) =>
  t.context.api.get('/v1/mail-route').query(domain ? { domain } : {});

test('a domain whose most preferred exchanger is ours is on Forward Email', async (t) => {
  const domain = await domainWith(t, {
    mx: [
      { exchange: 'backup.elsewhere.example', preference: 20 },
      { exchange: OURS, preference: 10 }
    ]
  });
  const res = await ask(t, domain);
  t.is(res.status, 200);
  t.deepEqual(res.body, { route: 'forwardemail' });
  // the answer follows the DNS, so nothing in between keeps it
  t.is(res.headers['cache-control'], 'no-store');

  // (asked in capitals and with the root's dot, and with no sign-in)
  const upper = await ask(t, `${domain.toUpperCase()}.`);
  t.deepEqual(upper.body, { route: 'forwardemail' });
});

test('a domain at another provider is not, even with ours as a backup', async (t) => {
  const domain = await domainWith(t, {
    mx: [
      { exchange: 'mx.elsewhere.example', preference: 5 },
      { exchange: OURS, preference: 10 }
    ]
  });
  const res = await ask(t, domain);
  t.is(res.status, 200);
  t.deepEqual(res.body, { route: 'other' });

  // a name that only looks like ours
  const lookalike = await domainWith(t, {
    mx: [{ exchange: `${OURS}.elsewhere.example`, preference: 0 }]
  });
  const answer = await ask(t, lookalike);
  t.deepEqual(answer.body, { route: 'other' });
});

test("a paid domain behind another provider's filter is ours while its DNS carries its verification record", async (t) => {
  const name = await domainWith(t, { mx: ELSEWHERE });
  const record = await registered(t, name);
  const { resolver } = t.context;
  const publish = (txt) =>
    resolver.options.cache.mset(
      new Map([
        [`txt:${name}`, resolver.spoofPacket(name, 'TXT', txt, true, ms('5m'))]
      ])
    );

  // registered here and marked verified, but its DNS does not say so now
  // (it moved its mail away): what is stored does not decide
  await Domains.updateOne(
    { name },
    { $set: { has_txt_record: true, has_mx_record: true } }
  );
  let res = await ask(t, name);
  t.deepEqual(res.body, { route: 'other' });

  // (the answer above is kept for a minute: this is the next ask after it)
  await t.context._api.app.context.client.del(`mail_route:${name}`);

  // the record, among the domain's other TXT records
  await publish(['v=spf1 include:spf.elsewhere.example -all', record]);
  res = await ask(t, name);
  t.deepEqual(res.body, { route: 'forwardemail' });
});

test('a verification record proves nothing for a domain it was not given to', async (t) => {
  const theirs = await domainWith(t, { mx: ELSEWHERE });
  const record = await registered(t, theirs);

  // someone else's domain publishes that record
  const copied = await domainWith(t, { mx: ELSEWHERE, txt: [record] });
  let res = await ask(t, copied);
  t.deepEqual(res.body, { route: 'other' });

  // a record nobody was given, and one that is no record value at all
  const invented = await domainWith(t, {
    mx: ELSEWHERE,
    txt: [
      `${config.paidPrefix}abcdefghij`,
      `${config.paidPrefix}{"$ne":null}`,
      `${config.paidPrefix}`
    ]
  });
  res = await ask(t, invented);
  t.deepEqual(res.body, { route: 'other' });

  // a domain on the free plan has no mailbox to sign in to
  const free = await domainWith(t, { mx: ELSEWHERE });
  const freeRecord = await registered(t, free, 'free');
  await t.context.resolver.options.cache.mset(
    new Map([
      [
        `txt:${free}`,
        t.context.resolver.spoofPacket(free, 'TXT', [freeRecord], true)
      ]
    ])
  );
  res = await ask(t, free);
  t.deepEqual(res.body, { route: 'other' });
});

test('a zone stuffed with verification records is answered, not searched', async (t) => {
  const name = await domainWith(t, { mx: ELSEWHERE });
  const record = await registered(t, name);
  const stuffed = Array.from(
    { length: 40 },
    (_, i) => `${config.paidPrefix}junk${String(i).padStart(6, '0')}`
  );
  await t.context.resolver.options.cache.mset(
    new Map([
      [
        `txt:${name}`,
        t.context.resolver.spoofPacket(name, 'TXT', [...stuffed, record], true)
      ]
    ])
  );
  const res = await ask(t, name);
  t.is(res.status, 200);
  t.deepEqual(res.body, { route: 'other' });
});

test.serial(
  'a lookup that fails or never answers is "unknown", not a guess',
  async (t) => {
    t.timeout(ms('30s'));
    const { resolver } = t.context._api.app.context;
    const { resolveMx, resolveTxt } = resolver;
    const failure = Object.assign(new Error('queryMx ESERVFAIL'), {
      code: 'ESERVFAIL'
    });
    const none = Object.assign(new Error('queryTxt ENODATA'), {
      code: 'ENODATA'
    });
    try {
      // the MX lookup fails: the record that points here may be hidden
      resolver.resolveMx = () => Promise.reject(failure);
      resolver.resolveTxt = () => Promise.reject(none);
      let res = await ask(t, 'servfail.example.com');
      t.is(res.status, 200);
      t.deepEqual(res.body, { route: 'unknown' });

      // the domain has neither record: that is an answer
      resolver.resolveMx = () => Promise.reject(none);
      res = await ask(t, 'nomail.example.com');
      t.deepEqual(res.body, { route: 'other' });

      // a name server that never answers does not hold the request open
      resolver.resolveMx = () => new Promise(() => {});
      resolver.resolveTxt = () => new Promise(() => {});
      const started = Date.now();
      res = await ask(t, 'slow.example.com');
      t.deepEqual(res.body, { route: 'unknown' });
      t.true(Date.now() - started < ms('12s'));
    } finally {
      resolver.resolveMx = resolveMx;
      resolver.resolveTxt = resolveTxt;
    }
  }
);

test('anything that is not one domain name is refused before any lookup', async (t) => {
  // (the resolver the API itself asks)
  const { resolver } = t.context._api.app.context;
  const { resolveMx, resolveTxt } = resolver;
  let lookups = 0;
  resolver.resolveMx = () => {
    lookups++;
    return Promise.resolve([]);
  };

  resolver.resolveTxt = resolver.resolveMx;
  try {
    for (const domain of [
      undefined,
      '',
      'someone@example.com',
      'not a domain',
      '192.0.2.1',
      'localhost',
      'example.com/v1/account',
      'example.com?domain=example.net',
      'example.com#x',
      'example.com:443',
      'https://example.com',
      '_dmarc.example.com',
      '*.example.com',
      `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(
        63
      )}.example.com`
    ]) {
      const res = await ask(t, domain);
      t.is(res.status, 400);
    }

    // (a repeated parameter, which arrives as a list)
    const res = await t.context.api.get(
      '/v1/mail-route?domain=example.com&domain=example.net'
    );
    t.is(res.status, 400);
    t.is(lookups, 0);
  } finally {
    resolver.resolveMx = resolveMx;
    resolver.resolveTxt = resolveTxt;
  }
});

test('an answer is kept for a minute, and "unknown" is not kept at all', async (t) => {
  const { resolver } = t.context._api.app.context;
  const { resolveMx, resolveTxt } = resolver;
  let lookups = 0;
  let fail = false;
  const failure = Object.assign(new Error('queryMx ESERVFAIL'), {
    code: 'ESERVFAIL'
  });
  resolver.resolveMx = () => {
    lookups++;
    return fail
      ? Promise.reject(failure)
      : Promise.resolve([{ exchange: OURS, priority: 0 }]);
  };

  resolver.resolveTxt = () => {
    lookups++;
    return fail ? Promise.reject(failure) : Promise.resolve([]);
  };

  try {
    const name = `kept-${randomUUID()}.example.com`;
    let res = await ask(t, name);
    t.deepEqual(res.body, { route: 'forwardemail' });
    t.is(lookups, 2);

    // asked again: answered from what was kept, in any spelling
    res = await ask(t, name.toUpperCase());
    t.deepEqual(res.body, { route: 'forwardemail' });
    t.is(lookups, 2);
    const ttl = await t.context._api.app.context.client.pttl(
      `mail_route:${name}`
    );
    t.true(ttl > 0 && ttl <= ms('1m'));

    // a failed lookup is asked again the next time
    fail = true;
    const other = `kept-${randomUUID()}.example.com`;
    res = await ask(t, other);
    t.deepEqual(res.body, { route: 'unknown' });
    fail = false;
    res = await ask(t, other);
    t.deepEqual(res.body, { route: 'forwardemail' });
  } finally {
    resolver.resolveMx = resolveMx;
    resolver.resolveTxt = resolveTxt;
  }
});

// The webmail asks from its own origin, with no credentials and no headers
// of its own, so the browser sends the request as it is (no preflight) and
// reads the answer only if the API allows that origin.
test('a browser on the webmail origin may read the answer', async (t) => {
  const domain = await domainWith(t, {
    mx: [{ exchange: OURS, preference: 0 }]
  });
  const res = await ask(t, domain).set(
    'Origin',
    'https://mail.forwardemail.net'
  );
  t.is(res.status, 200);
  t.is(
    res.headers['access-control-allow-origin'],
    'https://mail.forwardemail.net'
  );
  t.deepEqual(res.body, { route: 'forwardemail' });
  // no cookie is set by asking
  t.is(res.headers['set-cookie'], undefined);
});
