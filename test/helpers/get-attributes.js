/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { Buffer } = require('node:buffer');

const test = require('ava');

const getAttributes = require('#helpers/get-attributes');
const config = require('#config');

// Mock headers object that mimics mailsplit headers
function createMockHeaders(replyToValue, fromValue = 'sender@example.com') {
  const lines = [`From: ${fromValue}`];
  if (replyToValue) lines.push(`Reply-To: ${replyToValue}`);
  lines.push(''); // trailing CRLF

  return {
    headers: Buffer.from(lines.join('\r\n')),
    _normalizeHeader(key) {
      return key.toLowerCase();
    },
    libmime: {
      decodeWords(str) {
        return str;
      }
    }
  };
}

// Minimal session object for non-aligned (isAligned=false) tests
function createMockSession(opts = {}) {
  return {
    resolvedClientHostname: opts.clientHostname || 'mail.example.com',
    resolvedRootClientHostname: opts.rootClientHostname || 'example.com',
    remoteAddress: opts.remoteAddress || '192.0.2.1',
    originalFromAddress: opts.fromAddress || 'sender@example.com',
    originalFromAddressDomain: opts.fromDomain || 'example.com',
    originalFromAddressRootDomain: opts.fromRootDomain || 'example.com',
    envelope: {
      mailFrom: {
        address: opts.mailFrom || 'sender@example.com'
      }
    }
  };
}

// Stub resolver (not used in non-aligned mode)
const stubResolver = { resolve() {} };

// =============================================================================
// Reserved TLD filtering in Reply-To
// =============================================================================

test('filters Reply-To with .invalid TLD (e.g. devnull@localhost.invalid)', async (t) => {
  const headers = createMockHeaders(
    '"DO NOT REPLY" <devnull@localhost.invalid>'
  );
  const session = createMockSession();
  const attrs = await getAttributes(headers, session, stubResolver);
  // localhost.invalid should NOT appear in attributes
  t.false(attrs.some((a) => a.includes('invalid')));
  t.false(attrs.some((a) => a.includes('localhost.invalid')));
  t.false(attrs.some((a) => a.includes('devnull')));
});

test('filters Reply-To with .test TLD', async (t) => {
  const headers = createMockHeaders('noreply@something.test');
  const session = createMockSession();
  const attrs = await getAttributes(headers, session, stubResolver);
  t.false(attrs.some((a) => a.includes('.test')));
  t.false(attrs.some((a) => a.includes('something.test')));
});

test('filters Reply-To with .localhost TLD', async (t) => {
  const headers = createMockHeaders('test@app.localhost');
  const session = createMockSession();
  const attrs = await getAttributes(headers, session, stubResolver);
  t.false(attrs.some((a) => a.includes('localhost')));
});

test('filters Reply-To with .example TLD', async (t) => {
  const headers = createMockHeaders('user@mail.example');
  const session = createMockSession();
  const attrs = await getAttributes(headers, session, stubResolver);
  // .example TLD should be filtered; note example.com is a real domain (different from .example TLD)
  t.false(attrs.includes('mail.example'));
  t.false(attrs.includes('user@mail.example'));
});

test('filters Reply-To with .local TLD', async (t) => {
  const headers = createMockHeaders('admin@server.local');
  const session = createMockSession();
  const attrs = await getAttributes(headers, session, stubResolver);
  t.false(attrs.some((a) => a.includes('.local')));
});

test('filters Reply-To with .onion TLD', async (t) => {
  const headers = createMockHeaders('user@hidden.onion');
  const session = createMockSession();
  const attrs = await getAttributes(headers, session, stubResolver);
  t.false(attrs.some((a) => a.includes('.onion')));
});

test('filters Reply-To with .internal TLD', async (t) => {
  const headers = createMockHeaders('svc@app.internal');
  const session = createMockSession();
  const attrs = await getAttributes(headers, session, stubResolver);
  t.false(attrs.some((a) => a.includes('.internal')));
});

test('filters Reply-To with .alt TLD', async (t) => {
  const headers = createMockHeaders('user@something.alt');
  const session = createMockSession();
  const attrs = await getAttributes(headers, session, stubResolver);
  t.false(attrs.some((a) => a.includes('.alt')));
});

// =============================================================================
// Noreply domain filtering in Reply-To (existing behavior)
// =============================================================================

test('filters Reply-To with noreply.com domain', async (t) => {
  const headers = createMockHeaders('bounce@noreply.com');
  const session = createMockSession();
  const attrs = await getAttributes(headers, session, stubResolver);
  t.false(attrs.some((a) => a.includes('noreply.com')));
});

test('filters Reply-To with no-reply.net domain', async (t) => {
  const headers = createMockHeaders('bounce@no-reply.net');
  const session = createMockSession();
  const attrs = await getAttributes(headers, session, stubResolver);
  t.false(attrs.some((a) => a.includes('no-reply.net')));
});

// =============================================================================
// Legitimate Reply-To addresses should NOT be filtered
// =============================================================================

test('does NOT filter Reply-To with normal .com domain', async (t) => {
  const headers = createMockHeaders('support@company.com');
  const session = createMockSession();
  const attrs = await getAttributes(headers, session, stubResolver);
  t.true(attrs.includes('support@company.com'));
  t.true(attrs.includes('company.com'));
});

test('does NOT filter Reply-To with normal .org domain', async (t) => {
  const headers = createMockHeaders('admin@nonprofit.org');
  const session = createMockSession();
  const attrs = await getAttributes(headers, session, stubResolver);
  t.true(attrs.includes('admin@nonprofit.org'));
  t.true(attrs.includes('nonprofit.org'));
});

test('does NOT filter Reply-To with normal .net domain', async (t) => {
  const headers = createMockHeaders('info@service.net');
  const session = createMockSession();
  const attrs = await getAttributes(headers, session, stubResolver);
  t.true(attrs.includes('info@service.net'));
  t.true(attrs.includes('service.net'));
});

// =============================================================================
// No Reply-To header at all
// =============================================================================

test('works when no Reply-To header is present', async (t) => {
  const headers = createMockHeaders(null);
  const session = createMockSession();
  const attrs = await getAttributes(headers, session, stubResolver);
  // Should still have session-level attributes
  t.true(attrs.includes('192.0.2.1'));
  t.true(attrs.includes('example.com'));
});

// =============================================================================
// config.testDomains coverage
// =============================================================================

test('config.testDomains includes all RFC 2606 reserved TLDs', (t) => {
  for (const tld of ['example', 'invalid', 'localhost', 'test']) {
    t.true(
      config.testDomains.includes(tld),
      `config.testDomains should include RFC 2606 TLD: ${tld}`
    );
  }
});

test('config.testDomains includes non-routable TLDs', (t) => {
  for (const tld of ['local', 'onion', 'internal', 'alt']) {
    t.true(
      config.testDomains.includes(tld),
      `config.testDomains should include non-routable TLD: ${tld}`
    );
  }
});

test('an SRS Reply-To address is reversed only on our own domain', async (t) => {
  const { SRS } = require('sender-rewriting-scheme');
  const env = require('#config/env');
  const srs = new SRS(config.srs);
  const ours = srs.forward('someone@victim.org', env.WEB_HOST);
  const session = createMockSession();
  const reversed = await getAttributes(
    createMockHeaders(ours),
    session,
    stubResolver
  );
  t.true(reversed.includes('someone@victim.org'));
  // (its signature does not cover its domain, so one put on another domain
  //  is not taken as the address it reverses to)
  const forged = `${ours.slice(0, ours.lastIndexOf('@'))}@attacker.org`;
  const attrs = await getAttributes(
    createMockHeaders(forged),
    session,
    stubResolver
  );
  t.false(attrs.includes('someone@victim.org'));
  t.false(attrs.includes('victim.org'));
  t.true(attrs.includes('attacker.org'));
});

// =============================================================================
// Aligned attributes (what bounces and spam may put on the denylist)
// =============================================================================

// (SPF passes only for the domains here, from 192.0.2.1)
function spfResolver(...domains) {
  return {
    async resolve(name, type) {
      if (type === 'TXT' && domains.includes(name))
        return [['v=spf1 ip4:192.0.2.1 -all']];
      const err = new Error('ENOTFOUND');
      err.code = 'ENOTFOUND';
      throw err;
    }
  };
}

function alignedSession(opts) {
  return {
    ...createMockSession({
      clientHostname: 'mx.sender.net',
      rootClientHostname: 'sender.net',
      ...opts
    }),
    signingDomains: new Set(opts.signed || []),
    spfFromHeader: { status: { result: opts.spfFrom || 'none' } }
  };
}

test('a signed message sent again from elsewhere names no sender to denylist', async (t) => {
  // (its DKIM signature still passes, but no SPF for its domain does)
  const attrs = await getAttributes(
    createMockHeaders(null, 'news@victim.org'),
    alignedSession({
      fromAddress: 'news@victim.org',
      fromDomain: 'victim.org',
      fromRootDomain: 'victim.org',
      mailFrom: 'bounce@victim.org',
      signed: ['victim.org'],
      spfFrom: 'fail'
    }),
    spfResolver(),
    true
  );
  t.false(attrs.some((attr) => attr.endsWith('victim.org')));
  // (the server that sent it is still named)
  t.true(attrs.includes('192.0.2.1'));
});

test('SPF alone (e.g. a shared provider) names no sender to denylist', async (t) => {
  const attrs = await getAttributes(
    createMockHeaders(null, 'someone@victim.org'),
    alignedSession({
      fromAddress: 'someone@victim.org',
      fromDomain: 'victim.org',
      fromRootDomain: 'victim.org',
      mailFrom: 'someone@victim.org',
      spfFrom: 'pass'
    }),
    spfResolver('victim.org'),
    true
  );
  t.false(attrs.some((attr) => attr.endsWith('victim.org')));
});

test('a sender that signs and sends from its own servers is named, and only the Reply-To addresses that are its own', async (t) => {
  const attrs = await getAttributes(
    createMockHeaders(
      'sales@spammer.net, someone@victim.org',
      'sales@spammer.net'
    ),
    alignedSession({
      fromAddress: 'sales@spammer.net',
      fromDomain: 'spammer.net',
      fromRootDomain: 'spammer.net',
      mailFrom: 'bounce@spammer.net',
      signed: ['spammer.net'],
      spfFrom: 'pass'
    }),
    spfResolver('spammer.net'),
    true
  );
  for (const attr of ['sales@spammer.net', 'spammer.net', 'bounce@spammer.net'])
    t.true(attrs.includes(attr), `${attr}`);
  t.false(attrs.some((attr) => attr.endsWith('victim.org')));
});
