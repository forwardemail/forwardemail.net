/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The alert about an invalid regular expression alias quotes the alias and
// its pattern from the domain's DNS records, so they are escaped: the
// records' owner must not be able to put markup in an email sent from us
// (to the domain's admins, with a copy to our alerts address).
//
// It, and the alert that a domain was denylisted, go to the admins of the
// domain the name's DNS verifies: several accounts can have a domain of one
// name, and only one of them has its verification record in DNS.
//

const emailPath = require.resolve('#helpers/email');
require(emailPath);
const sent = [];
require.cache[emailPath].exports = async (data) => {
  sent.push(data);
};

const mongoose = require('mongoose');
const pWaitFor = require('p-wait-for');
const Redis = require('ioredis-mock');
const test = require('ava');

const utils = require('../utils');

const Domains = require('#models/domains');
const Users = require('#models/users');
const config = require('#config');
const getForwardingAddresses = require('#helpers/get-forwarding-addresses');
const isExpiredOrNewlyCreated = require('#helpers/is-expired-or-newly-created');
const { addToDenylist } = require('#helpers/on-data-mx');
const encryptTxt = require('#controllers/web/encrypt');

// (no lookups at the registries: they are not what is tested)
isExpiredOrNewlyCreated.whois = async () => ({ found: false });

const DOMAIN = 'invalid-regex.example';
const PATTERN = '/<a href=https://phish.example>reset(/';

test.before(utils.setupMongoose);
test.before(async () => {
  const now = new Date();
  const admin = new mongoose.Types.ObjectId();
  await Users.collection.insertOne({
    _id: admin,
    id: admin.toString(),
    email: 'admin@example.com',
    group: 'user',
    plan: 'free',
    is_banned: false,
    has_verified_email: true,
    created_at: now,
    updated_at: now
  });
  const _id = new mongoose.Types.ObjectId();
  await Domains.collection.insertOne({
    _id,
    id: _id.toString(),
    name: DOMAIN,
    plan: 'free',
    has_txt_record: true,
    has_mx_record: true,
    is_global: false,
    members: [{ user: admin, group: 'admin' }],
    created_at: now,
    updated_at: now
  });
});
test.after.always(utils.teardownMongoose);

test.after.always(() => {
  delete require.cache[emailPath];
});

test.serial('the alias and its pattern are escaped', async (t) => {
  const ctx = {
    client: new Redis(),
    resolver: {
      async resolveTxt(host) {
        if (host !== DOMAIN) {
          const err = new Error(`ENODATA ${host}`);
          err.code = 'ENODATA';
          throw err;
        }

        return [[`forward-email=${PATTERN}:someone@example.org`]];
      },
      async resolveMx() {
        return [{ exchange: 'mx1.forwardemail.net', priority: 10 }];
      }
    }
  };

  try {
    await getForwardingAddresses.call(ctx, `user@${DOMAIN}`, []);
  } catch {}

  await pWaitFor(() => sent.length > 0, { timeout: 10_000 });
  const { message } = sent[0].locals;
  t.true(message.includes('&lt;a href=https://phish.example&gt;'));
  t.false(message.includes('<a href'));
});

// (an admin with a verified email address, and a domain of theirs)
async function createDomain(email, domain) {
  const now = new Date();
  const user = new mongoose.Types.ObjectId();
  await Users.collection.insertOne({
    _id: user,
    id: user.toString(),
    // (unique)
    api_token: user.toString(),
    email,
    group: 'user',
    plan: domain.plan,
    is_banned: false,
    has_verified_email: true,
    created_at: now,
    updated_at: now
  });
  const _id = new mongoose.Types.ObjectId();
  await Domains.collection.insertOne({
    _id,
    id: _id.toString(),
    has_txt_record: true,
    has_mx_record: true,
    is_global: false,
    members: [{ user, group: 'admin' }],
    created_at: now,
    updated_at: now,
    ...domain
  });
}

function txt(records) {
  return {
    async resolveTxt(host) {
      if (records[host]) return records[host].map((record) => [record]);
      const err = new Error(`ENODATA ${host}`);
      err.code = 'ENODATA';
      throw err;
    },
    async resolveMx() {
      return [{ exchange: 'mx1.forwardemail.net', priority: 10 }];
    }
  };
}

test.serial(
  'no one is told of an invalid pattern in the records of a free plan domain two accounts have',
  async (t) => {
    const name = 'shared-name.example';
    await createDomain('first@example.com', {
      name,
      plan: 'free',
      verification_record: 'firstrecord'
    });
    await createDomain('second@example.com', {
      name,
      plan: 'free',
      verification_record: 'secondrecord'
    });
    const count = sent.length;
    try {
      await getForwardingAddresses.call(
        {
          client: new Redis(),
          resolver: txt({ [name]: [`forward-email=${PATTERN}:a@example.org`] })
        },
        `user@${name}`,
        []
      );
    } catch {}

    await new Promise((resolve) => {
      setTimeout(resolve, 1500);
    });
    t.is(sent.length, count);
  }
);

test.serial(
  'a denylisted domain is told to the admins of the domain its DNS verifies, not of one of the same name in another account',
  async (t) => {
    const name = 'denylisted-name.example';
    // (the account that had the domain before, and the one that has it now)
    await createDomain('former@example.com', {
      name,
      plan: 'enhanced_protection',
      verification_record: 'formerrecord'
    });
    await createDomain('current@example.com', {
      name,
      plan: 'enhanced_protection',
      verification_record: 'currentrecord'
    });
    const bounce = { err: { bounceInfo: { category: 'spam' } } };
    const session = { remoteAddress: '192.0.2.10' };
    const tell = async (records) => {
      const count = sent.length;
      await addToDenylist.call(
        { client: new Redis(), resolver: txt(records) },
        name,
        null,
        bounce,
        session
      );
      await new Promise((resolve) => {
        setTimeout(resolve, 500);
      });
      return sent.slice(count);
    };

    const told = await tell({
      [name]: [`${config.paidPrefix}currentrecord`, 'v=spf1 -all']
    });
    t.is(told.length, 1);
    t.deepEqual(told[0].message.to, ['current@example.com']);
    // (and no one when its DNS verifies neither, or more than one)
    t.deepEqual(await tell({ [name]: ['v=spf1 -all'] }), []);
    t.deepEqual(
      await tell({
        [name]: [
          `${config.paidPrefix}currentrecord`,
          `${config.paidPrefix}formerrecord`
        ]
      }),
      []
    );
  }
);

//
// A value made by `/encrypt` decrypts on any domain that publishes it, so a
// copy of another domain's record must not have its decrypted entries quoted
// back to the sender (in the 550 reply) or to the copying domain's admins
// (in this alert).
//
async function encrypted(input) {
  const ctx = { api: true, request: { body: { input } } };
  await encryptTxt(ctx);
  return ctx.body;
}

async function reply(name, to, records) {
  try {
    await getForwardingAddresses.call(
      { client: new Redis(), resolver: txt({ [name]: records }) },
      `${to}@${name}`,
      []
    );
  } catch (err) {
    return err.message;
  }
}

test.serial(
  'a record does not run on into the decrypted contents of the next',
  async (t) => {
    const copied = await encrypted(
      'alice:victim@example.org,bob:bob-secret@example.net'
    );
    const message = await reply('copier.example', 'hello', [
      'forward-email=/x:',
      copied
    ]);
    t.true(message.includes('"/x:"'));
    t.false(message.includes('victim@example.org'));
    t.false(message.includes('bob-secret@example.net'));
  }
);

test.serial(
  'an invalid entry of an encrypted record is not quoted',
  async (t) => {
    const copied = await encrypted(
      'alice:not an address,bob:bob-secret@example.net'
    );
    const message = await reply('copier-two.example', 'alice', [copied]);
    t.true(message.includes('[encrypted record]'));
    t.false(message.includes('not an address'));
  }
);

test.serial(
  'the alert of an invalid pattern in an encrypted record does not quote it',
  async (t) => {
    const name = 'encrypted-pattern.example';
    await createDomain('encrypted-pattern@example.com', {
      name,
      plan: 'free',
      verification_record: 'encryptedpattern'
    });
    const copied = await encrypted('/(secret-TOKEN/:dest@example.net');
    await reply(name, 'hello', [copied]);
    const alerts = () =>
      sent.filter((data) =>
        data.message.to.includes('encrypted-pattern@example.com')
      );
    await pWaitFor(() => alerts().length > 0, { timeout: 10_000 });
    const { message } = alerts()[0].locals;
    t.true(message.includes('[encrypted record]'));
    t.false(message.includes('secret-TOKEN'));
  }
);

test.serial(
  'a record does not run on into a decrypted webhook of the next',
  async (t) => {
    const name = 'copier-webhook.example';
    await createDomain('copier-webhook@example.com', {
      name,
      plan: 'free',
      verification_record: 'copierwebhook'
    });
    const copied = await encrypted(
      'https://hooks.victim.example/inbound/TOKEN-SECRET'
    );
    const count = sent.length;
    const message = await reply(name, 'hello', ['forward-email=/(:', copied]);
    t.true(message.includes('"/(:"'));
    t.false(message.includes('TOKEN-SECRET'));
    t.false(
      sent
        .slice(count)
        .some((data) => String(data.locals?.message).includes('TOKEN-SECRET'))
    );
  }
);
