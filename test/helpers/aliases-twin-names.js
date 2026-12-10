/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// An alias named another written form of someone else's alias (in punycode,
// or with its accents decomposed) gets mail written to that alias instead of
// it, or as well (see `getForwardingConfiguration`), so it cannot be added
// (see `app/models/aliases.js`).
//

const punycode = require('node:punycode');
const { randomUUID } = require('node:crypto');

const dayjs = require('dayjs-with-plugins');
const test = require('ava');
const { ObjectId } = require('mongoose').Types;

const utils = require('../utils');

const Aliases = require('#models/aliases');
const Domains = require('#models/domains');
const Users = require('#models/users');
const config = require('#config');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);

// "josé" with a composed "é", with a decomposed one, and in punycode
const COMPOSED = 'josé';
const DECOMPOSED = 'josé';
const PUNYCODE = 'xn--jos-dma';
// "việt" neither composed nor decomposed, as some keyboards type it
const MIXED = 'vi\u00EA\u0323t';

async function insertUser() {
  const _id = new ObjectId();
  await Users.collection.insertOne({
    _id,
    id: _id.toString(),
    email: `${randomUUID()}@example.net`,
    api_token: randomUUID(),
    group: 'user',
    plan: 'team',
    [config.userFields.isBanned]: false,
    [config.userFields.planExpiresAt]: dayjs().add(1, 'year').toDate()
  });
  return _id;
}

// a team domain with an admin and two other members
async function setup() {
  const [admin, alice, bob] = await Promise.all([
    insertUser(),
    insertUser(),
    insertUser()
  ]);
  const _id = new ObjectId();
  await Domains.collection.insertOne({
    _id,
    id: _id.toString(),
    name: `team-${randomUUID().slice(0, 8)}.net`,
    plan: 'team',
    verification_record: randomUUID().slice(0, 10),
    members: [
      { user: admin, group: 'admin' },
      { user: alice, group: 'user' },
      { user: bob, group: 'user' }
    ]
  });
  const create = (user, name) =>
    Aliases.create({
      domain: _id,
      user,
      name,
      recipients: ['someone@elsewhere.example.org']
    });
  return { domain: _id, admin, alice, bob, create };
}

test('a member cannot add another written form of someone else’s alias', async (t) => {
  for (const [name, twins] of [
    [COMPOSED, [PUNYCODE, DECOMPOSED]],
    [PUNYCODE, [COMPOSED, DECOMPOSED]],
    [DECOMPOSED, [COMPOSED, PUNYCODE]],
    [MIXED, [punycode.toASCII(MIXED)]],
    [punycode.toASCII(MIXED), [MIXED]]
  ]) {
    const { alice, bob, create } = await setup();
    await create(alice, name);
    for (const twin of twins) {
      const err = await t.throwsAsync(create(bob, twin));
      t.is(err.output.statusCode, 400);
      t.regex(err.message, /already exists/i);
    }
  }
});

test('nor rename an alias to one', async (t) => {
  const { alice, bob, create } = await setup();
  await create(alice, COMPOSED);
  const alias = await create(bob, 'bob');
  alias.name = PUNYCODE;
  const err = await t.throwsAsync(alias.save());
  t.regex(err.message, /already exists/i);
});

test('nor can an admin, whichever alias came first', async (t) => {
  const { admin, alice, bob, create } = await setup();
  await create(alice, COMPOSED);
  const err = await t.throwsAsync(create(admin, DECOMPOSED));
  t.regex(err.message, /already exists/i);

  // (a member's alias named in punycode, then the name itself)
  await create(bob, 'xn--mller-kva');
  await t.throwsAsync(create(admin, 'm\u00FCller'));
});

test('the one who has the alias can, and other names are added as before', async (t) => {
  const { admin, alice, bob, create } = await setup();
  await create(alice, COMPOSED);
  await t.notThrowsAsync(create(alice, PUNYCODE));
  await t.notThrowsAsync(create(bob, 'jose'));
  await t.notThrowsAsync(create(bob, 'ren\u00E9e'));
  await t.notThrowsAsync(create(admin, '*'));
  await t.notThrowsAsync(create(admin, '/^jos\u00E9-(.*)$/'));
});

test('an alias named so before can still be changed', async (t) => {
  const { domain, alice, bob, create } = await setup();
  await create(alice, COMPOSED);
  const _id = new ObjectId();
  await Aliases.collection.insertOne({
    _id,
    id: _id.toString(),
    domain,
    user: bob,
    name: PUNYCODE,
    is_enabled: true,
    recipients: ['someone@elsewhere.example.org'],
    verified_recipients: []
  });
  const alias = await Aliases.findById(_id);
  alias.recipients = ['someone-else@elsewhere.example.org'];
  await t.notThrowsAsync(alias.save());
});
