/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// A webhook shared by aliases of different domains gets a request for each
// domain (see `getRecipients`): its signature, protections and logged
// response are that domain's alone.
//

const Redis = require('ioredis-mock');
const test = require('ava');

const utils = require('../utils');

const getRecipients = require('#helpers/get-recipients');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);

const WEBHOOK = 'https://hooks.example.net/inbound';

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
      // (each domain's mail is ours)
      async resolveMx(host) {
        return txtByHost[host]
          ? [{ exchange: 'mx1.forwardemail.net', priority: 10 }]
          : [];
      }
    }
  };
}

function session(...rcptTo) {
  return {
    id: 'session',
    remoteAddress: '192.0.2.1',
    envelope: {
      mailFrom: { address: 'sender@sender.example.org' },
      rcptTo: rcptTo.map((address) => ({ address }))
    }
  };
}

test('aliases of two domains with the same webhook get a request each', async (t) => {
  const ctx = context({
    'victim-webhooks.net': [`forward-email=alice:${WEBHOOK}`],
    'attacker-webhooks.net': [`forward-email=mallory:${WEBHOOK}`]
  });
  const { normalized } = await getRecipients.call(
    ctx,
    session('alice@victim-webhooks.net', 'mallory@attacker-webhooks.net')
  );
  const webhooks = normalized.filter((r) => r.webhook === WEBHOOK);
  t.is(webhooks.length, 2);
  t.deepEqual(
    webhooks.map((r) => Object.keys(r.replacements)),
    [['alice@victim-webhooks.net'], ['mallory@attacker-webhooks.net']]
  );
});

test('aliases of one domain with the same webhook still share a request', async (t) => {
  const ctx = context({
    'shop-webhooks.net': [
      `forward-email=orders:${WEBHOOK}`,
      `forward-email=billing:${WEBHOOK}`
    ]
  });
  const { normalized } = await getRecipients.call(
    ctx,
    session('orders@shop-webhooks.net', 'billing@shop-webhooks.net')
  );
  const webhooks = normalized.filter((r) => r.webhook === WEBHOOK);
  t.is(webhooks.length, 1);
  t.deepEqual(Object.keys(webhooks[0].replacements).sort(), [
    'billing@shop-webhooks.net',
    'orders@shop-webhooks.net'
  ]);
});
