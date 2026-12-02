/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The From address used by every check after DMARC must be the address
// DMARC authenticated: the one in the angle brackets, also when the display
// name is itself (or contains) another address.
//

const { Buffer } = require('node:buffer');

const libmime = require('libmime');
const { SRS } = require('sender-rewriting-scheme');
const test = require('ava');

const config = require('#config');
const env = require('#config/env');
const getFromAddress = require('#helpers/get-from-address');

const srs = new SRS(config.srs);

test('the From address is the one in the angle brackets', (t) => {
  for (const [from, expected] of [
    // display name that is (or starts with) another address
    ['support@example.com <attacker@evil.com>', 'attacker@evil.com'],
    ['support@example.com<attacker@evil.com>', 'attacker@evil.com'],
    ['alice@example.org via Group <group@example.net>', 'group@example.net'],
    ['sales@company.com [via CRM] <noreply@crm.com>', 'noreply@crm.com'],
    ['JOHN@EXAMPLE.COM <john@example.com>', 'john@example.com'],
    // ordinary headers are read as before
    ['john@example.com', 'john@example.com'],
    ['<john@example.com>', 'john@example.com'],
    ['John Doe <john@example.com>', 'john@example.com'],
    ['"Doe, John" <john@example.com>', 'john@example.com'],
    ['john@example.com (John Doe)', 'john@example.com'],
    ['"support@paypal.com" <x@evil.com>', 'x@evil.com'],
    ["'alice@example.org' via Group <group@example.net>", 'group@example.net'],
    [
      'Alice (alice@example.org) via Group <group@example.net>',
      'group@example.net'
    ],
    ['=?UTF-8?B?Sm9obiBEb2U=?= <john@example.com>', 'john@example.com'],
    ['User <user+tag@sub.example.co.uk>', 'user+tag@sub.example.co.uk'],
    ['José <josé@exämple.com>', 'josé@xn--exmple-cua.com'],
    ['Group: John <john@example.com>;', 'john@example.com'],
    ['Name <john@example.com>, ', 'john@example.com']
  ])
    t.is(getFromAddress(from), expected, `${from}`);
});

test('headers without exactly one address are still refused', (t) => {
  for (const from of [
    '"MAILER-DAEMON" <>',
    'undisclosed-recipients:;',
    'a@example.com, b@example.com'
  ]) {
    const err = t.throws(() => getFromAddress(from));
    t.regex(err.message, /one valid email address/);
  }
});

test('an SRS From address is reversed only on our own domain', (t) => {
  const ours = srs.forward('support@example.com', env.WEB_HOST);
  t.is(getFromAddress(`Support <${ours}>`), 'support@example.com');
  // (its signature does not cover its domain: one we made, put on a domain
  //  someone else controls, is not reversed, so it cannot pass as the
  //  address it reverses to, e.g. one on our own domain)
  const local = ours.slice(0, ours.lastIndexOf('@'));
  const forged = `${local}@attacker.example`;
  t.is(getFromAddress(`Support <${forged}>`), forged.toLowerCase());
});

// (DMARC reads no address from a group, and authenticates the one it reads
//  also when it is not one we can use)
test('the From address is the one DMARC reads, or the field is refused', (t) => {
  t.is(
    getFromAddress('ceo@example.com <x@example.net>, Team: y@example.net;'),
    'x@example.net'
  );
  // (a local part in quotes that needs none is read without them)
  t.is(getFromAddress('Jane <"jane"@example.com>'), 'jane@example.com');
  t.is(getFromAddress('ceo@example.com <"x"@example.net>'), 'x@example.net');
  // (the field as it is sent, with its line breaks: the no-break space
  //  before one is part of a word to DMARC, which the next word continues)
  t.is(
    getFromAddress('"ceo@example.com"\u00A0\r\n .example.net'),
    'ceo@example.com.example.net'
  );
  t.is(getFromAddress('Jane Doe\r\n <jane@example.com>'), 'jane@example.com');

  for (const from of [
    'ceo@example.com <x@example.net.>',
    '"<ceo@example.com>"@example.net',
    // (read as ceo@example.com: what follows a second "@" was dropped)
    '<ceo@example.com@example.net>'
  ]) {
    const err = t.throws(() => getFromAddress(from), undefined, `${from}`);
    t.regex(err.message, /one valid email address/, `${from}`);
  }
});

test('isOnlyAddress holds when no reader finds another address', (t) => {
  const own = 'jane@example.com';
  const other = 'ceo@example.com';
  const word = (text) => `=?utf-8?B?${Buffer.from(text).toString('base64')}?=`;
  const isOnlyAddress = (from) =>
    getFromAddress.isOnlyAddress(
      from,
      typeof from === 'string' ? libmime.decodeWords(from) : from,
      own
    );

  for (const from of [
    own,
    `<${own}>`,
    `Jane Doe <${own}>`,
    `"Doe, Jane" <${own}>`,
    `Doe, Jane <${own}>`,
    `Example, Inc. [Sales] <${own}>`,
    `Alert: disk full <${own}>`,
    `${word('Jäne Doe')} <${own}>`,
    `${word('Re: Jäne (Sales')} <${own}>`,
    `${word('Jäne @ Example')} <${own}>`,
    `Jane Doe <${own}> (Sales)`,
    `${own} (Jane Doe)`,
    `${own} <${own}>`,
    // (a name or a note, which is no address to a reader)
    `"${other}" <${own}>`,
    `"Jane <${other}> via Sales" <${own}>`,
    `Jane (${other}) via Sales <${own}>`,
    // (folded, or with an escaped character, but with no other address)
    `"Doe, Jane\r\n (Sales)" <${own}>`,
    `Jane Doe\r\n <${own}>`,
    `"Jane \\"JD\\" Doe" <${own}> (Sales)`,
    `"Jane \\"The <Boss>\\" Doe" <${own}>`,
    `Jane (Sales (EU)) <${own}>`,
    `Jane <${own}>,`,
    'Jane Doe <JANE@example.com>'
  ])
    t.true(isOnlyAddress(from), `${from}`);

  for (const from of [
    // read as the display name by one reader, as the address by another
    `${own} <${other}>`,
    `${own} "Jane Doe" <${other}>`,
    `${own} (Jane Doe) <${other}>`,
    `Jane <${other}>:${own};`,
    `${other} <${own}>`,
    // (where one of our parsers does not look: it is not used past 1024
    //  characters or 16 comments, nor for what it cannot parse)
    `${other} <${own}> (${'x '.repeat(550)})`,
    `${other} <${own}> ${'()'.repeat(17)}`,
    `, ${other} <${own}>`,
    `Jane: ${other} <${own}>`,
    `ceo @ example.com <${own}> ${'()'.repeat(17)}`,
    // another address after it, or in it
    `<${own}>${other}`,
    `<${own}> <${other}>`,
    `${own} ${other}`,
    `<${other}<${own}>>`,
    `<${own}>\u0000<${other}>`,
    `"a" <${own}> "b <${other}>`,
    `<${own}> (a <${other}>`,
    `<${own}> "${other}"`,
    // words that some readers join to the address (RFC 5322 4.4)
    `ceo . ${own},`,
    `Jane <ceo . ${own}> ${'()'.repeat(17)}`,
    `${own} .example.net`,
    `<${own} m>`,
    // a quoted string or a comment that readers end at different places:
    // at a line break, at an escaped character, at a comment in a comment
    `"${other}\r\n " <${own}>`,
    `(Jane\r\n <${other}>) <${own}>`,
    `"${other}\rX: " <${own}>`,
    `"a\\" <${other}> " <${own}>`,
    `\\" <${other}> " <${own}>`,
    `(a (b) <${other}> ) <${own}>`,
    // at a bare CR, or after a square bracket or a closing parenthesis
    `"${other}"\r<${own}>`,
    `"${other}"[<${own}>`,
    `"${other}" [Sales] <${own}>`,
    `"${other}") <${own}>`,
    // another address once decoded
    `${word(other)} <${own}>`,
    `<${own}> ${word(`<${other}>`)}`,
    `<${own}> ${word(`${other}.`)}`,
    `${word(`Jäne <${own}>`)}`,
    // another address, more than one, or none
    `Jane Doe <${other}>`,
    `${own}, ${other}`,
    'Jane Doe',
    '',
    undefined
  ])
    t.false(isOnlyAddress(from), `${from}`);
});
