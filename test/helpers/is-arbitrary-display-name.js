/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { Buffer } = require('node:buffer');
const process = require('node:process');

const test = require('ava');

process.env.WEB_HOST = 'forwardemail.net';

const env = require('#config/env');
const isArbitrary = require('#helpers/is-arbitrary');

const { createLiteralRegex } = isArbitrary;

test('configured anti-spoofing hostname is escaped and exactly matched', (t) => {
  const regex = createLiteralRegex('forwardemail.net', true);

  t.true(regex.test('forwardemail.net'));
  t.true(regex.test('FORWARDEMAIL.NET'));
  t.false(regex.test('forwardemailXnet'));
  t.false(regex.test('forwardemail.net.attacker.test'));
  t.false(regex.test('attacker.forwardemail.net'));
});

// Mock headers object that mimics mailsplit headers
function createMockHeaders(fromValue, subjectValue = 'Test Subject') {
  const headersMap = new Map();
  headersMap.set('from', fromValue);
  headersMap.set('subject', subjectValue);

  return {
    headers: Buffer.from(`From: ${fromValue}\r\nSubject: ${subjectValue}\r\n`),
    _normalizeHeader(key) {
      return key.toLowerCase();
    },
    hasHeader(key) {
      return headersMap.has(key.toLowerCase());
    },
    getFirst(key) {
      return headersMap.get(key.toLowerCase()) || '';
    },
    libmime: {
      decodeWords(str) {
        return str;
      }
    }
  };
}

// Mock session object for non-authenticated sender
function createMockSession(fromAddress = 'sender@example.com') {
  const domain = fromAddress.split('@')[1] || 'example.com';
  return {
    originalFromAddress: fromAddress,
    originalFromAddressRootDomain: domain,
    resolvedRootClientHostname: null,
    resolvedClientHostname: null,
    hadAlignedAndPassingDKIM: false,
    hasSameHostnameAsFrom: false,
    isAllowlisted: false,
    spfFromHeader: {
      status: {
        result: 'fail'
      }
    },
    spf: {
      domain
    },
    envelope: {
      rcptTo: [{ address: 'support@forwardemail.net' }]
    }
  };
}

// Mock session for authenticated Forward Email sender
// Uses env.WEB_HOST to match the actual domain check in is-arbitrary.js
function createAuthenticatedSession() {
  return {
    originalFromAddress: `support@${env.WEB_HOST}`,
    originalFromAddressRootDomain: env.WEB_HOST,
    resolvedRootClientHostname: env.WEB_HOST,
    resolvedClientHostname: `mx1.${env.WEB_HOST}`,
    hadAlignedAndPassingDKIM: true,
    hasSameHostnameAsFrom: true,
    isAllowlisted: true,
    spfFromHeader: {
      status: {
        result: 'pass'
      }
    },
    spf: {
      domain: env.WEB_HOST
    },
    envelope: {
      rcptTo: [{ address: 'user@example.com' }]
    }
  };
}

//
// Test cases for display name impersonation
//

test('blocks display name impersonation: forwardemail.net<sender@example.com>', (t) => {
  const headers = createMockHeaders('forwardemail.net<sender@example.com>');
  const session = createMockSession();

  const error = t.throws(() => isArbitrary(session, headers));
  t.true(error.message.includes('Blocked display name spoofing'));
});

test('blocks display name impersonation: forwardemail<sender@example.com>', (t) => {
  const headers = createMockHeaders('forwardemail<sender@example.com>');
  const session = createMockSession();

  const error = t.throws(() => isArbitrary(session, headers));
  t.true(error.message.includes('Blocked display name spoofing'));
});

test('blocks display name impersonation: forward email<sender@example.com>', (t) => {
  const headers = createMockHeaders('forward email<sender@example.com>');
  const session = createMockSession();

  const error = t.throws(() => isArbitrary(session, headers));
  t.true(error.message.includes('Blocked display name spoofing'));
});

test('blocks display name impersonation: Forward Email<sender@example.com>', (t) => {
  const headers = createMockHeaders('Forward Email<sender@example.com>');
  const session = createMockSession();

  const error = t.throws(() => isArbitrary(session, headers));
  t.true(error.message.includes('Blocked display name spoofing'));
});

test('blocks display name impersonation: FORWARD EMAIL<sender@example.com>', (t) => {
  const headers = createMockHeaders('FORWARD EMAIL<sender@example.com>');
  const session = createMockSession();

  const error = t.throws(() => isArbitrary(session, headers));
  t.true(error.message.includes('Blocked display name spoofing'));
});

test('blocks display name impersonation: FORWARDEMAIL<sender@example.com>', (t) => {
  const headers = createMockHeaders('FORWARDEMAIL<sender@example.com>');
  const session = createMockSession();

  const error = t.throws(() => isArbitrary(session, headers));
  t.true(error.message.includes('Blocked display name spoofing'));
});

test('blocks display name impersonation: ForwardEmail Support<sender@example.com>', (t) => {
  const headers = createMockHeaders('ForwardEmail Support<sender@example.com>');
  const session = createMockSession();

  const error = t.throws(() => isArbitrary(session, headers));
  t.true(error.message.includes('Blocked display name spoofing'));
});

test('blocks display name impersonation: "forwardemail.net" <sender@example.com>', (t) => {
  const headers = createMockHeaders('"forwardemail.net" <sender@example.com>');
  const session = createMockSession();

  const error = t.throws(() => isArbitrary(session, headers));
  t.true(error.message.includes('Blocked display name spoofing'));
});

test('blocks display name impersonation: "Forward Email Team" <sender@example.com>', (t) => {
  const headers = createMockHeaders(
    '"Forward Email Team" <sender@example.com>'
  );
  const session = createMockSession();

  const error = t.throws(() => isArbitrary(session, headers));
  t.true(error.message.includes('Blocked display name spoofing'));
});

//
// Test cases for IDN homograph attacks in display name
//

test('blocks IDN homograph attack: fоrwardemail (Cyrillic о)<sender@example.com>', (t) => {
  // Using Cyrillic 'о' (U+043E) instead of Latin 'o'
  const headers = createMockHeaders('fоrwardemail<sender@example.com>');
  const session = createMockSession();

  const error = t.throws(() => isArbitrary(session, headers));
  t.true(error.message.includes('Blocked display name spoofing'));
});

test('blocks IDN homograph attack: fоrwаrdеmаil (multiple Cyrillic chars)<sender@example.com>', (t) => {
  // Using multiple Cyrillic characters
  const headers = createMockHeaders('fоrwаrdеmаil<sender@example.com>');
  const session = createMockSession();

  const error = t.throws(() => isArbitrary(session, headers));
  t.true(error.message.includes('Blocked display name spoofing'));
});

test('blocks IDN homograph attack: Fоrward Еmail (Cyrillic with spaces)<sender@example.com>', (t) => {
  // Cyrillic 'о' and 'Е' with space
  const headers = createMockHeaders('Fоrward Еmail<sender@example.com>');
  const session = createMockSession();

  const error = t.throws(() => isArbitrary(session, headers));
  t.true(error.message.includes('Blocked display name spoofing'));
});

test('blocks IDN homograph attack: ƒorwardemail (Latin small f with hook)<sender@example.com>', (t) => {
  // Using Latin small f with hook (U+0192)
  const headers = createMockHeaders('ƒorwardemail<sender@example.com>');
  const session = createMockSession();

  const error = t.throws(() => isArbitrary(session, headers));
  t.true(error.message.includes('Blocked display name spoofing'));
});

//
// Test cases that should NOT be blocked (legitimate emails)
//

test('allows legitimate email without display name: sender@example.com', (t) => {
  const headers = createMockHeaders('sender@example.com');
  const session = createMockSession();

  // Should not throw
  t.notThrows(() => isArbitrary(session, headers));
});

test('allows legitimate email without display name: <sender@example.com>', (t) => {
  const headers = createMockHeaders('<sender@example.com>');
  const session = createMockSession();

  // Should not throw
  t.notThrows(() => isArbitrary(session, headers));
});

test('allows legitimate email with unrelated display name: John Doe<sender@example.com>', (t) => {
  const headers = createMockHeaders('John Doe<sender@example.com>');
  const session = createMockSession();

  // Should not throw
  t.notThrows(() => isArbitrary(session, headers));
});

test('allows legitimate email with company name: ACME Corp<sender@example.com>', (t) => {
  const headers = createMockHeaders('ACME Corp<sender@example.com>');
  const session = createMockSession();

  // Should not throw
  t.notThrows(() => isArbitrary(session, headers));
});

test('allows the special DocuSign sender when SPF has no domain result', (t) => {
  const headers = createMockHeaders('DocuSign <dse_na4@docusign.net>');
  const session = createMockSession('dse_na4@docusign.net');
  session.spf = { status: { result: 'none' } };

  t.notThrows(() => isArbitrary(session, headers));
});

test('allows authenticated Forward Email sender with display name', (t) => {
  // Use env.WEB_HOST to match the authenticated session domain
  const headers = createMockHeaders(`Forward Email<support@${env.WEB_HOST}>`);
  const session = createAuthenticatedSession();

  // Should not throw because sender is authenticated as Forward Email
  t.notThrows(() => isArbitrary(session, headers));
});

//
// Edge cases
//

test('blocks display name with extra whitespace: "  Forward   Email  " <sender@example.com>', (t) => {
  const headers = createMockHeaders(
    '"  Forward   Email  " <sender@example.com>'
  );
  const session = createMockSession();

  const error = t.throws(() => isArbitrary(session, headers));
  t.true(error.message.includes('Blocked display name spoofing'));
});

test('blocks display name with mixed case: fOrWaRdEmAiL<sender@example.com>', (t) => {
  const headers = createMockHeaders('fOrWaRdEmAiL<sender@example.com>');
  const session = createMockSession();

  const error = t.throws(() => isArbitrary(session, headers));
  t.true(error.message.includes('Blocked display name spoofing'));
});

test('blocks display name containing brand: MyForwardEmailService<sender@example.com>', (t) => {
  const headers = createMockHeaders(
    'MyForwardEmailService<sender@example.com>'
  );
  const session = createMockSession();

  const error = t.throws(() => isArbitrary(session, headers));
  t.true(error.message.includes('Blocked display name spoofing'));
});

test('blocks display name containing domain: support@forwardemail.net<sender@example.com>', (t) => {
  const headers = createMockHeaders(
    '"support@forwardemail.net" <sender@example.com>'
  );
  const session = createMockSession();

  const error = t.throws(() => isArbitrary(session, headers));
  t.true(error.message.includes('Blocked display name spoofing'));
});
