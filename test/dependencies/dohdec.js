/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const path = require('node:path');
const { Buffer } = require('node:buffer');

const Redis = require('ioredis-mock');
const test = require('ava');

const createTangerine = require('#helpers/create-tangerine');
const logger = require('#helpers/logger');

// (Tangerine's own DNS message encoder)
const dnsPacket = require(require.resolve('dns-packet', {
  paths: [path.dirname(require.resolve('tangerine'))]
}));

//
// dohdec 5.0.3 (patched in patches/dohdec@5.0.3.patch) pads each query to a
// multiple of 128 bytes with an EDNS option whose header is 4 bytes. When
// the query ended less than 4 bytes short of a multiple, the length of the
// padding it worked out was negative and writing it threw ERR_OUT_OF_RANGE
// (`The value of "value" is out of range. It must be >= 0 and <= 65535.
// Received -2`): for a name of 96 to 99 characters, or of 224 to 227, no
// record of any type could be looked up, and mail to such a domain was
// deferred as a DNS error until it bounced.
//
// The app's resolver, with its DNS-over-HTTPS servers answered here
function createResolver() {
  const resolver = createTangerine(new Redis(), logger);
  const sizes = [];
  resolver.request = async (url) => {
    const dns = Buffer.from(new URL(url).searchParams.get('dns'), 'base64url');
    sizes.push(dns.length);
    const query = dnsPacket.decode(dns);
    const [{ name, type }] = query.questions;
    return {
      statusCode: 200,
      headers: {},
      body: dnsPacket.encode({
        type: 'response',
        id: query.id,
        questions: query.questions,
        answers: [
          type === 'MX'
            ? {
                type,
                name,
                ttl: 60,
                data: { preference: 10, exchange: 'mx.example.net' }
              }
            : { type, name, ttl: 60, data: ['v=spf1 -all'] }
        ]
      })
    };
  };

  return { resolver, sizes };
}

// a name of `length` characters, in labels of up to 50 (a long subdomain)
function nameOfLength(length) {
  const end = '.sandbox.example.com';
  const size = length - end.length;
  let name = '';
  for (let i = 0; i < size; i++)
    name += i % 50 === 49 && i !== size - 1 ? '.' : 'a';
  return name + end;
}

test('a name of any length is looked up, and its query is padded', async (t) => {
  const { resolver, sizes } = createResolver();
  for (let length = 21; length <= 253; length++) {
    const name = nameOfLength(length);
    t.is(name.length, length);

    const records = await resolver.resolveMx(name);
    t.deepEqual(
      records,
      [{ exchange: 'mx.example.net', priority: 10 }],
      `MX of a name of ${length} characters`
    );
  }

  t.is(sizes.length, 233);
  t.true(sizes.every((size) => size % 128 === 0));
});

test('a name of 97 characters, as the one mail could not be sent to', async (t) => {
  const { resolver } = createResolver();
  const name = `${'k'.repeat(
    49
  )}.wf-example1.usa000s.case.sandbox.example123.com`;
  t.is(name.length, 97);
  t.deepEqual(await resolver.resolveMx(name), [
    { exchange: 'mx.example.net', priority: 10 }
  ]);
  t.deepEqual(await resolver.resolveTxt(name), [['v=spf1 -all']]);
});
