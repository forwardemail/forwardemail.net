/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// An address that forwards to an address of another domain of ours reaches
// that domain's mailbox, addresses and webhooks without the message being
// sent on (see `getRecipients`): they are subject to that domain's settings
// (its denylist, allowlist, TLS requirement, webhook key and Spam Scanner
// settings), as when its address is written to directly.
//

const { randomUUID } = require('node:crypto');

const Redis = require('ioredis-mock');
const dayjs = require('dayjs-with-plugins');
const test = require('ava');
const { ObjectId } = require('mongoose').Types;

const utils = require('../utils');

const Aliases = require('#models/aliases');
const Domains = require('#models/domains');
const Users = require('#models/users');
const config = require('#config');
const getRecipients = require('#helpers/get-recipients');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);

const WEBHOOK = 'https://hooks.example.net/inbound';
const ELSEWHERE = 'carol@elsewhere.example.org';
const DAVE = 'dave@elsewhere.example.org';
const SENDER = 'sender@sender.example.org';
const DENYLIST = { denylist: ['sender.example.org'] };

// (TXT records by host: each of these domains' mail is ours)
function context(txtByHost) {
  return {
    client: new Redis(),
    resolver: {
      async resolveTxt(host) {
        if (txtByHost[host]) return txtByHost[host].map((record) => [record]);
        const err = new Error(`queryTxt ENODATA ${host}`);
        err.code = 'ENODATA';
        throw err;
      },
      async resolveMx(host) {
        return txtByHost[host]
          ? [{ exchange: 'mx1.forwardemail.net', priority: 10 }]
          : [];
      }
    }
  };
}

function session(address, overrides = {}) {
  return {
    id: 'session',
    remoteAddress: '192.0.2.1',
    envelope: {
      mailFrom: { address: SENDER },
      rcptTo: [{ address }]
    },
    ...overrides
  };
}

// a domain on a paid plan with the alias "bob", and its TXT record
async function insertDomain(settings, alias) {
  const userId = new ObjectId();
  await Users.collection.insertOne({
    _id: userId,
    id: userId.toString(),
    email: `${randomUUID()}@example.net`,
    api_token: randomUUID(),
    group: 'user',
    plan: 'enhanced_protection',
    [config.userFields.isBanned]: false,
    [config.userFields.planExpiresAt]: dayjs().add(1, 'year').toDate()
  });

  const _id = new ObjectId();
  const domain = {
    _id,
    id: _id.toString(),
    name: `hosted-${randomUUID().slice(0, 8)}.net`,
    plan: 'enhanced_protection',
    verification_record: randomUUID().slice(0, 10),
    members: [{ user: userId, group: 'admin' }],
    has_catchall: false,
    has_regex: false,
    webhook_key: `key-${randomUUID()}`,
    ...settings
  };
  await Domains.collection.insertOne(domain);

  const aliasId = new ObjectId();
  await Aliases.collection.insertOne({
    _id: aliasId,
    id: aliasId.toString(),
    domain: _id,
    user: userId,
    name: 'bob',
    is_enabled: true,
    verified_recipients: [],
    ...alias
  });

  return {
    name: domain.name,
    webhookKey: domain.webhook_key,
    aliasId: aliasId.toString(),
    txt: {
      [domain.name]: [
        `forward-email-site-verification=${domain.verification_record}`
      ]
    }
  };
}

// the domain forwarded to: "bob" is a mailbox that also forwards to a
// webhook and to an address elsewhere
const insertTarget = (settings) =>
  insertDomain(settings, { has_imap: true, recipients: [WEBHOOK, ELSEWHERE] });

// a domain whose TXT record forwards "alice" to these
function source(...addresses) {
  const name = `source-${randomUUID().slice(0, 8)}.net`;
  return {
    name,
    txt: {
      [name]: [
        `forward-email=${addresses.map((to) => `alice:${to}`).join(',')}`
      ]
    }
  };
}

test('what an address forwards to at another domain gets that domain’s webhook key and protections', async (t) => {
  const target = await insertTarget({
    has_adult_content_protection: true,
    has_executable_protection: false
  });
  const from = source(`bob@${target.name}`);
  const ctx = context({ ...target.txt, ...from.txt });

  // (written to directly)
  const direct = await getRecipients.call(ctx, session(`bob@${target.name}`));
  t.deepEqual(
    direct.imap.map((alias) => [alias.id, alias.protection]),
    [[target.aliasId, { adult: true, phishing: true, executable: false }]]
  );

  // (through the address of the other domain: what either domain blocks)
  const protection = { adult: true, phishing: true, executable: true };
  for (const [address, elsewhere] of [
    [`alice@${from.name}`, ELSEWHERE],
    [`alice+news@${from.name}`, ELSEWHERE.replace('@', '+news@')]
  ]) {
    const { imap, normalized } = await getRecipients.call(
      ctx,
      session(address)
    );
    t.deepEqual(
      imap.map((alias) => [alias.address, alias.id, alias.protection]),
      [[address, target.aliasId, protection]]
    );

    const webhook = normalized.find((r) => r.webhook === WEBHOOK);
    t.is(webhook.webhookKey, target.webhookKey);
    t.deepEqual(webhook.protection, protection);

    const forward = normalized.find((r) => r.to.includes(elsewhere));
    t.truthy(forward, `${address} is forwarded to ${elsewhere}`);
    t.deepEqual(forward.protection, protection);
  }
});

test('what the domain written to blocks stays blocked for what it forwards to another domain', async (t) => {
  const target = await insertTarget({ has_executable_protection: false });
  const from = await insertDomain(
    { has_adult_content_protection: true },
    { recipients: [`bob@${target.name}`, DAVE] }
  );
  const { imap, normalized } = await getRecipients.call(
    context({ ...target.txt, ...from.txt }),
    session(`bob@${from.name}`)
  );
  const protection = { adult: true, phishing: true, executable: true };
  t.deepEqual(
    imap.map((alias) => [alias.id, alias.protection]),
    [[target.aliasId, protection]]
  );
  t.is(normalized.length, 3);
  for (const recipient of normalized)
    t.deepEqual(recipient.protection, protection);

  // (the webhook is the other domain's)
  t.is(
    normalized.find((r) => r.webhook === WEBHOOK).webhookKey,
    target.webhookKey
  );
});

test('a sender on the denylist of the domain forwarded to is refused', async (t) => {
  const target = await insertTarget(DENYLIST);
  for (const from of [
    source(`bob@${target.name}`),
    // (a domain a name forwards to, as the name at it)
    {
      name: 'domain-form-source.net',
      address: 'bob@domain-form-source.net',
      txt: { 'domain-form-source.net': [`forward-email=bob:${target.name}`] }
    }
  ]) {
    const err = await t.throwsAsync(
      getRecipients.call(
        context({ ...target.txt, ...from.txt }),
        session(from.address || `alice@${from.name}`)
      )
    );
    // (as when the domain written to refuses it, without naming the other)
    t.regex(err.message, /was denylisted by admins of/);
    t.true(err.message.includes(from.name));
    t.false(err.message.includes(target.name));
  }
});

test('a sender not on the allowlist of the domain forwarded to is refused', async (t) => {
  const target = await insertTarget({ allowlist: ['partner.example.org'] });
  const from = source(`bob@${target.name}`);
  const ctx = context({ ...target.txt, ...from.txt });
  const err = await t.throwsAsync(
    getRecipients.call(ctx, session(`alice@${from.name}`))
  );
  t.regex(err.message, /is not yet allowlisted by admins of/);

  // (one that is on it is not)
  const { imap } = await getRecipients.call(
    ctx,
    session(`alice@${from.name}`, {
      envelope: {
        mailFrom: { address: 'someone@partner.example.org' },
        rcptTo: [{ address: `alice@${from.name}` }]
      }
    })
  );
  t.is(imap.length, 1);
});

test('a domain forwarded to that requires TLS gets nothing over a plain connection', async (t) => {
  const target = await insertTarget({ require_tls_inbound: true });
  const from = source(`bob@${target.name}`, DAVE);
  const ctx = context({ ...target.txt, ...from.txt });

  // (the addresses the domain written to names itself still get it)
  const plain = await getRecipients.call(ctx, session(`alice@${from.name}`));
  t.deepEqual(plain.imap, []);
  t.deepEqual(
    plain.normalized.map((r) => r.to),
    [[DAVE]]
  );

  const secure = await getRecipients.call(
    ctx,
    session(`alice@${from.name}`, { secure: true })
  );
  t.deepEqual(
    secure.imap.map((alias) => alias.id),
    [target.aliasId]
  );
  t.true(secure.normalized.some((r) => r.webhook === WEBHOOK));
  t.true(secure.normalized.some((r) => r.to.includes(ELSEWHERE)));
});

test('an address its own domain names keeps that domain’s settings, also with a "+" filter', async (t) => {
  // (the other domain forwards to the same address, with a filter of its own)
  const target = await insertDomain(DENYLIST, {
    recipients: [ELSEWHERE.replace('@', '+x@')]
  });
  const from = source(ELSEWHERE, `bob@${target.name}`);
  const ctx = context({ ...target.txt, ...from.txt });
  for (const [address, elsewhere] of [
    [`alice@${from.name}`, ELSEWHERE],
    [`alice+news@${from.name}`, ELSEWHERE.replace('@', '+news@')]
  ]) {
    const { normalized } = await getRecipients.call(ctx, session(address));
    t.deepEqual(
      normalized.map((r) => [r.to, r.protection]),
      [[[elsewhere], { adult: false, phishing: true, executable: true }]]
    );
  }
});

test('each domain on the way refuses, and another way to the same mailbox still delivers', async (t) => {
  const target = await insertTarget();
  const forwards = { recipients: [`bob@${target.name}`] };
  const refusing = await insertDomain(DENYLIST, forwards);
  const accepting = await insertDomain({}, forwards);
  const txt = { ...target.txt, ...refusing.txt, ...accepting.txt };

  // (through the domain that refuses it alone)
  const only = source(`bob@${refusing.name}`);
  await t.throwsAsync(
    getRecipients.call(
      context({ ...txt, ...only.txt }),
      session(`alice@${only.name}`)
    ),
    { message: /was denylisted by admins of/ }
  );

  // (and through one that does not, whichever is named first)
  for (const names of [
    [refusing.name, accepting.name],
    [accepting.name, refusing.name]
  ]) {
    const both = source(...names.map((name) => `bob@${name}`));
    const { imap } = await getRecipients.call(
      context({ ...txt, ...both.txt }),
      session(`alice@${both.name}`)
    );
    t.deepEqual(
      imap.map((alias) => alias.id),
      [target.aliasId],
      `${names.join(', ')}`
    );
  }
});

//
// An alias that lists its own domain is delivered to the domain's own mail
// server too (behind a tunnel, or on a custom port), as the name at it.
//
test('an alias that lists its own domain is still sent on to the domain’s mail server', async (t) => {
  const domain = await insertDomain({}, { recipients: [WEBHOOK] });
  await Aliases.collection.updateOne(
    { id: domain.aliasId },
    { $set: { recipients: [WEBHOOK, domain.name] } }
  );
  const destinations = (normalized) =>
    normalized.map((r) => r.webhook || r.to.join(',')).sort();
  const expected = [`bob@${domain.name}`, WEBHOOK];

  const own = await getRecipients.call(
    context(domain.txt),
    session(`bob@${domain.name}`)
  );
  t.deepEqual(destinations(own.normalized), expected);

  // (and a name another domain forwards to it is sent on to it as before,
  //  for the domain to deliver to its webhook and its mail server itself)
  const from = {
    name: 'own-server-source.net',
    txt: { 'own-server-source.net': [`forward-email=bob:${domain.name}`] }
  };
  const other = await getRecipients.call(
    context({ ...domain.txt, ...from.txt }),
    session(`bob@${from.name}`)
  );
  t.deepEqual(destinations(other.normalized), [`bob@${domain.name}`]);
});
