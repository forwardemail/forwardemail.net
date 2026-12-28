/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { Buffer } = require('node:buffer');

const MailComposer = require('nodemailer/lib/mail-composer');
const test = require('ava');
const { Libmime } = require('libmime');
const { simpleParser } = require('mailparser');

const getNodemailerMessageFromRequest = require('#helpers/get-nodemailer-message-from-request');

const libmime = new Libmime();

// The headers of the message Nodemailer builds from an API request body,
// unfolded, as a recipient's mail client receives them.
async function builtHeaders(body) {
  const message = getNodemailerMessageFromRequest({
    request: { body },
    pathWithoutLocale: '/v1/emails'
  });
  const raw = await new Promise((resolve, reject) => {
    new MailComposer(message).compile().build((err, buffer) => {
      if (err) reject(err);
      else resolve(buffer.toString());
    });
  });
  const headers = {};
  for (const line of raw.split('\r\n\r\n')[0].split(/\r\n(?=\S)/)) {
    const index = line.indexOf(':');
    headers[line.slice(0, index).toLowerCase()] = line
      .slice(index + 1)
      .replace(/\r\n\s+/g, ' ')
      .trim();
  }

  return headers;
}

// A mail client decodes the encoded-words of a header once.
const SUBJECTS = [
  // kanji with katakana (mail.forwardemail.net issue #130)
  '送信テスト',
  // accents with a dash and curly quotes
  'Über uns — “Angebot” für Sie',
  // Cyrillic with a dash
  'Привет — мир',
  'テスト',
  'Hello 👋 world',
  '© 2026 Example ® notice',
  'Plain ASCII subject'
];

for (const subject of SUBJECTS) {
  test(`a recipient reads the subject ${JSON.stringify(
    subject
  )} after one decode`, async (t) => {
    const headers = await builtHeaders({
      from: 'a@example.com',
      to: 'b@example.com',
      subject,
      text: 'test'
    });
    // nothing but ASCII goes out in the header
    t.regex(headers.subject, /^[ -~]*$/);
    t.is(libmime.decodeWords(headers.subject), subject);
  });
}

test('a sender name that mixes kana, kanji and emoji is encoded once', async (t) => {
  const headers = await builtHeaders({
    from: 'テスト 太郎 😀 <a@example.com>',
    to: 'Zoë — Büro <b@example.com>',
    subject: 'test',
    text: 'test'
  });
  t.regex(headers.from, /^[ -~]*$/);
  t.is(libmime.decodeWords(headers.from), 'テスト 太郎 😀 <a@example.com>');
  t.is(libmime.decodeWords(headers.to), 'Zoë — Büro <b@example.com>');
});

function encodedRaw(raw) {
  return getNodemailerMessageFromRequest({
    request: { body: { raw } },
    pathWithoutLocale: '/v1/emails'
  }).raw;
}

// The unfolded header fields of a raw message.
function rawHeaders(raw) {
  const headers = {};
  for (const line of raw.split(/\r?\n\r?\n/)[0].split(/\r?\n(?=\S)/)) {
    const index = line.indexOf(':');
    headers[line.slice(0, index).toLowerCase()] = line
      .slice(index + 1)
      .replace(/\r?\n\s/g, '')
      .trim();
  }

  return headers;
}

test('a raw message with a single emoji in its subject is encoded', (t) => {
  const raw = encodedRaw(
    'From: a@example.com\nSubject: 😊 testing this\n\nBody'
  );
  t.is(
    raw,
    'From: a@example.com\nSubject: =?UTF-8?Q?=F0=9F=98=8A_testing_this?=\n\nBody'
  );
});

test('the non-ASCII header fields of a raw message are each encoded once', (t) => {
  const raw = encodedRaw(
    [
      'From: テスト 太郎 😀 <a@example.com>',
      'To: "Zoë — Büro" <b@example.com>, c@example.com',
      'Subject: 送信テスト Über uns — “Angebot” für Sie',
      'X-Custom: =?UTF-8?Q?caf=C3=A9?= and crème',
      'Message-ID: <id@example.com>',
      '',
      'Body with 😊 送信テスト'
    ].join('\r\n')
  );
  const [head, body] = raw.split('\r\n\r\n');
  // nothing but ASCII goes out in the header, and the body is left as it was
  t.regex(head, /^[ -~\t\r\n]*$/);
  t.notRegex(head, /(?<!\r)\n/);
  t.is(body, 'Body with 😊 送信テスト');
  const headers = rawHeaders(raw);
  t.is(libmime.decodeWords(headers.from), 'テスト 太郎 😀 <a@example.com>');
  t.is(
    libmime.decodeWords(headers.to),
    'Zoë — Büro <b@example.com>, c@example.com'
  );
  t.is(
    libmime.decodeWords(headers.subject),
    '送信テスト Über uns — “Angebot” für Sie'
  );
  t.is(libmime.decodeWords(headers['x-custom']), 'café and crème');
  t.is(headers['message-id'], '<id@example.com>');
  // a display name is an encoded-word on its own, never inside quotes
  t.false(headers.from.includes('"'));
  t.false(headers.to.includes('"'));
});

// Subjects that mixed a character the old emoji pattern matched (U+00A9,
// U+00AE, U+2000-U+3300, U+1F000-U+1FFFF) with any other non-ASCII text were
// encoded twice, and the encoded-words were not set off by white space.
const MIXED_SUBJECTS = [
  '字《',
  'é—',
  '麻雀 🀄',
  '《》',
  '麻雀',
  'a《b》',
  ...[
    0xa9, 0xae, 0x20_00, 0x20_14, 0x30_42, 0x33_00, 0x1_f0_00, 0x1_f6_00,
    0x1_f9_16, 0xaa, 0xe9, 0x3_a9, 0x1f_ff, 0x33_01, 0x4e_00, 0xff_1a,
    0x1_d4_b3, 0x2_00_00
  ].map((cp) => '字' + String.fromCodePoint(cp))
];

// RFC 2047 section 5: an encoded-word is set off by white space
const ENCODED_WORD = /=\?[^?\s]+\?[bq]\?[^?\s]*\?=/gi;
function assertEncodedOnce(t, value, expected) {
  t.regex(value, /^[ -~]*$/);
  t.is(libmime.decodeWords(value), expected);
  for (const match of value.matchAll(ENCODED_WORD)) {
    const before = value[match.index - 1];
    const after = value[match.index + match[0].length];
    t.true(before === undefined || before === ' ', value);
    t.true(after === undefined || after === ' ', value);
  }
}

for (const subject of MIXED_SUBJECTS) {
  test(`the subject ${JSON.stringify(
    subject
  )} is encoded once, in the body and in a raw message`, async (t) => {
    const headers = await builtHeaders({
      from: 'a@example.com',
      to: 'b@example.com',
      subject,
      text: 'x'
    });
    assertEncodedOnce(t, headers.subject, subject);
    const raw = encodedRaw(
      `From: a@example.com\r\nSubject: ${subject}\r\n\r\nx`
    );
    assertEncodedOnce(t, rawHeaders(raw).subject, subject);
  });
}

test('a raw subject keeps leading and trailing non-ASCII white space', (t) => {
  const subject = '\u3000件名\u00A0\u2000';
  const raw = encodedRaw(`From: a@example.com\r\nSubject: ${subject}\r\n\r\nx`);
  t.is(libmime.decodeWords(rawHeaders(raw).subject), subject);
});

test('a raw subject has no space from a CR, VT or FF at its ends', (t) => {
  for (const c of ['\r', '\v', '\f']) {
    const raw = encodedRaw(
      `From: a@example.com\r\nSubject: ${c}件名${c}\r\n\r\nx`
    );
    t.is(
      libmime.decodeWords(rawHeaders(raw).subject),
      '件名',
      `with ${JSON.stringify(c)}`
    );
  }
});

test('a raw field with a long run of spaces in it is encoded in linear time', (t) => {
  // (a backtracking pattern such as /[ \t]+$/ took seconds for each field)
  const value = `件 ${' '.repeat(100_000 - 20)}名`;
  const fields = Array.from({ length: 5 }, (_, i) => `X-Note-${i}: ${value}`);
  const start = Date.now();
  const raw = encodedRaw(
    `From: a@example.com\r\n${fields.join('\r\n')}\r\n\r\nx`
  );
  t.true(Date.now() - start < 2000, `took ${Date.now() - start} ms`);
  t.is(libmime.decodeWords(rawHeaders(raw)['x-note-0']), value);
});

test('a raw message with an ASCII header is left as it is', (t) => {
  const raw = 'From: a@example.com\r\nSubject: Hi\r\n\r\nBody with 😊';
  t.is(encodedRaw(raw), raw);
});

test('only the display names of other address fields are encoded, and structured fields are left as they are', (t) => {
  const raw = encodedRaw(
    [
      'Subject: test',
      'Disposition-Notification-To: 😊 Test <a@example.com>',
      'Resent-From: Zoë <b@example.com>',
      'List-Unsubscribe: <https://example.com/ü>',
      '',
      'Body'
    ].join('\n')
  );
  const headers = rawHeaders(raw);
  t.is(
    headers['disposition-notification-to'],
    '=?UTF-8?Q?=F0=9F=98=8A_Test?= <a@example.com>'
  );
  t.is(headers['resent-from'], '=?UTF-8?Q?Zo=C3=AB?= <b@example.com>');
  t.is(headers['list-unsubscribe'], '<https://example.com/ü>');
});

// Text that is already encoded, in whole or in part, is encoded once.
const ENCODED_SUBJECTS = [
  ['=?UTF-8?Q?=F0=9F=A4=93_Hello?=', '🤓 Hello'],
  ['=?UTF-8?Q?Hi?= 😊 送信テスト', 'Hi 😊 送信テスト'],
  ['=?ISO-8859-1?Q?caf=E9?= =?Shift_JIS?B?g2WDWINn?=', 'caféテスト'],
  ['Price =? 5 =?foo?=', 'Price =? 5 =?foo?=']
];

for (const [subject, expected] of ENCODED_SUBJECTS) {
  test(`an encoded subject ${JSON.stringify(
    subject
  )} is encoded once`, async (t) => {
    const headers = await builtHeaders({
      from: 'a@example.com',
      to: 'b@example.com',
      subject,
      text: 'test'
    });
    t.regex(headers.subject, /^[ -~]*$/);
    t.is(libmime.decodeWords(headers.subject), expected);
  });
}

test('encoded display names are encoded once and never inside quotes', async (t) => {
  const headers = await builtHeaders({
    from: '=?UTF-8?Q?Doe=2C_J=C3=B6hn?= <a@example.com>',
    sender: {
      name: '=?UTF-8?Q?Zo=C3=AB_=F0=9F=98=8A?=',
      address: 's@example.com'
    },
    to: [
      '=?UTF-8?Q?Zo=C3=AB?= <b@example.com>',
      { name: 'Jürgen', address: 'c@example.com' },
      'd@example.com'
    ],
    cc: '=?UTF-8?Q?Gr=C3=BCppe?=: =?UTF-8?Q?A?= <e@example.com>, f@example.com;',
    replyTo: '=?UTF-8?Q?Zo=C3=AB?= <r@example.com>',
    subject: 'test',
    text: 'test'
  });
  for (const key of ['from', 'sender', 'to', 'cc', 'reply-to']) {
    t.regex(headers[key], /^[ -~]*$/);
    t.notRegex(headers[key], /"=\?/);
  }

  t.is(libmime.decodeWords(headers.from), 'Doe, Jöhn <a@example.com>');
  t.is(libmime.decodeWords(headers.sender), 'Zoë 😊 <s@example.com>');
  t.is(
    libmime.decodeWords(headers.to),
    'Zoë <b@example.com>, Jürgen <c@example.com>, d@example.com'
  );
  t.is(
    libmime.decodeWords(headers.cc),
    'Grüppe:A <e@example.com>, f@example.com;'
  );
  t.is(libmime.decodeWords(headers['reply-to']), 'Zoë <r@example.com>');
});

test('a decoded name can not add a recipient or a header', async (t) => {
  const message = getNodemailerMessageFromRequest({
    request: {
      body: {
        from: '=?UTF-8?Q?x=22_=3Cevil=40x.co=3E=2C_=0D=0ABcc=3A_y=40z.co?= <a@example.com>',
        to: 'b@example.com',
        subject: 'test',
        text: 'test'
      }
    },
    pathWithoutLocale: '/v1/emails'
  });
  const mail = new MailComposer(message).compile();
  t.deepEqual(mail.getEnvelope(), {
    from: 'a@example.com',
    to: ['b@example.com']
  });
  const raw = await new Promise((resolve, reject) => {
    mail.build((err, buffer) => {
      if (err) reject(err);
      else resolve(buffer.toString());
    });
  });
  t.notRegex(raw.split('\r\n\r\n')[0], /^bcc:/im);
});

test('encoded custom headers are encoded once and prepared ones are left as they are', async (t) => {
  const headers = await builtHeaders({
    from: 'a@example.com',
    to: 'b@example.com',
    subject: 'test',
    text: 'test',
    headers: {
      'X-Tag': '=?UTF-8?Q?Hi?= 😊',
      'X-Prepared': { prepared: true, value: '=?UTF-8?Q?keep?=' }
    }
  });
  t.is(libmime.decodeWords(headers['x-tag']), 'Hi 😊');
  t.is(headers['x-prepared'], '=?UTF-8?Q?keep?=');
});

test('other address headers keep their address and only the name is encoded', async (t) => {
  const headers = await builtHeaders({
    from: 'a@example.com',
    to: 'b@example.com',
    subject: 'test',
    text: 'test',
    headers: {
      'Disposition-Notification-To': '=?UTF-8?Q?N=C3=A4?= <n@example.com>',
      'Return-Receipt-To': 'Zoë <z@example.com>',
      'Errors-To': 'e@example.com'
    }
  });
  t.is(
    libmime.decodeWords(headers['disposition-notification-to']),
    'Nä <n@example.com>'
  );
  t.regex(headers['disposition-notification-to'], /^[ -~]*<n@example\.com>$/);
  t.regex(headers['return-receipt-to'], /^[ -~]*<z@example\.com>$/);
  t.is(
    libmime.decodeWords(headers['return-receipt-to']),
    'Zoë <z@example.com>'
  );
  t.is(headers['errors-to'], 'e@example.com');
});

test('text that decodes to nothing is kept as it was', async (t) => {
  const headers = await builtHeaders({
    from: 'a@example.com',
    to: 'b@example.com',
    subject: '=?UTF-8?B?!!!?=',
    text: 'test'
  });
  t.is(headers.subject, '=?UTF-8?B?!!!?=');
});

// A message attached as a file (a spam report's original.eml): Nodemailer
// marks message/rfc822 inline by default, so mail clients showed it in the
// body and listed no attachment.
async function builtRaw(body) {
  const message = getNodemailerMessageFromRequest({
    request: { body },
    pathWithoutLocale: '/v1/emails'
  });
  return new Promise((resolve, reject) => {
    new MailComposer(message).compile().build((err, buffer) => {
      if (err) reject(err);
      else resolve(buffer.toString());
    });
  });
}

test('an attached message is sent as an attachment unless the request says otherwise', async (t) => {
  const original = Buffer.from(
    'From: a@example.com\r\nSubject: Prize\r\n\r\nClaim it.\r\n'
  ).toString('base64');
  const attachment = {
    filename: 'original.eml',
    contentType: 'message/rfc822',
    content: original,
    encoding: 'base64'
  };
  const body = {
    from: 'a@example.com',
    to: 'abuse@example.com',
    subject: 'Fwd: Prize',
    text: 'Reported.'
  };

  const raw = await builtRaw({ ...body, attachments: [{ ...attachment }] });
  t.regex(raw, /Content-Disposition: attachment; filename=original\.eml/);
  const parsed = await simpleParser(raw);
  t.deepEqual(
    parsed.attachments.map((a) => [a.filename, a.contentType]),
    [['original.eml', 'message/rfc822']]
  );
  t.is(parsed.text.trim(), 'Reported.');

  const inline = await builtRaw({
    ...body,
    attachments: [{ ...attachment, contentDisposition: 'inline' }]
  });
  t.regex(inline, /Content-Disposition: inline; filename=original\.eml/);
});

test('many long non-ASCII address fields do not hold up the event loop', (t) => {
  const field = `To: é${'x,'.repeat(51_000)}`.slice(0, 100_000);
  const raw = `${Array.from({ length: 40 }, () => field).join(
    '\r\n'
  )}\r\nSubject: test\r\n\r\ntest`;
  const start = Date.now();
  // (left for the header checks to refuse)
  t.is(
    getNodemailerMessageFromRequest({
      request: { body: { raw } },
      pathWithoutLocale: '/v1/emails'
    }).raw,
    raw
  );

  const to = `=?UTF-8?Q?=C3=A9?= <a@example.com>,${'x,'.repeat(2_000_000)}`;
  const message = getNodemailerMessageFromRequest({
    request: { body: { to, headers: { 'Errors-To': to } } },
    pathWithoutLocale: '/v1/emails'
  });
  t.is(message.to, to);
  const took = Date.now() - start;
  t.true(took < 1000, `took ${took}ms`);
});
