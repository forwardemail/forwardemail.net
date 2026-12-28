//
// Copyright (c) Forward Email LLC
// SPDX-License-Identifier: BUSL-1.1
//

const { Buffer } = require('node:buffer');

const test = require('ava');

const config = require('#config');
const {
  buildPayload,
  deliverApns,
  deliverFcm,
  formatSenderString,
  extractSenderName
} = require('#helpers/send-push-notification')._test;

test('extractSenderName > display names, quotes and bare addresses', (t) => {
  for (const [from, expected] of [
    ['John Smith <john@example.com>', 'John Smith'],
    ['"John Smith" <john@example.com>', 'John Smith'],
    ['  " John Smith "   <john@example.com>', 'John Smith'],
    ['John Smith<john@example.com>', 'John Smith'],
    ['<john@example.com>', 'john@example.com'],
    ['"" <john@example.com>', 'john@example.com'],
    ['"Jo"hn" <john@example.com>', 'john@example.com'],
    ['   <><x@example.com>', 'x@example.com'],
    ['john@example.com', 'john@example.com'],
    ['  John  ', 'John'],
    ['John <', 'John'],
    ['', '']
  ]) {
    t.is(extractSenderName(from), expected, `${from}`);
  }
});

test('buildPayload > a From header with a long whitespace run is handled in linear time', (t) => {
  for (const from of [
    'a' + ' '.repeat(100_000) + 'b',
    ' '.repeat(100_000) + '<',
    '<'.repeat(50_000)
  ]) {
    const start = Date.now();
    const payload = buildPayload('newMessage', {
      aliasId: 'alias-1',
      message: { from, subject: 'Hi' }
    });
    const elapsed = Date.now() - start;
    t.is(typeof payload.title, 'string');
    t.true(elapsed < 500, `took ${elapsed}ms`);
  }
});

test('formatSenderString > passes through raw header strings', (t) => {
  t.is(
    formatSenderString('John Smith <john@example.com>'),
    'John Smith <john@example.com>'
  );
  t.is(formatSenderString('john@example.com'), 'john@example.com');
});

test('formatSenderString > handles WildDuck parsedHeader address arrays', (t) => {
  t.is(
    formatSenderString([{ name: 'John Smith', address: 'john@example.com' }]),
    'John Smith <john@example.com>'
  );
  t.is(
    formatSenderString([{ name: '', address: 'john@example.com' }]),
    'john@example.com'
  );
  // First usable entry wins
  t.is(
    formatSenderString([
      { name: '', address: '' },
      { name: 'Jane', address: 'jane@example.com' }
    ]),
    'Jane <jane@example.com>'
  );
});

test('formatSenderString > returns empty string for unusable input', (t) => {
  t.is(formatSenderString(undefined), '');
  t.is(formatSenderString(null), '');
  t.is(formatSenderString(42), '');
  t.is(formatSenderString(''), '');
  t.is(formatSenderString([]), '');
  t.is(formatSenderString({}), '');
  t.is(formatSenderString([{ name: '', address: '' }]), '');
});

test('buildPayload > newMessage with string from uses sender name title', (t) => {
  const payload = buildPayload('newMessage', {
    aliasId: 'alias-1',
    message: {
      from: 'John Smith <john@example.com>',
      subject: 'Meeting tomorrow',
      snippet: 'Hey, just wanted to confirm our meeting'
    }
  });

  t.is(payload.title, 'John Smith');
  t.is(
    payload.body,
    'Meeting tomorrow\nHey, just wanted to confirm our meeting'
  );
  t.is(payload.data.sender, 'John Smith <john@example.com>');
  t.is(payload.data.subject, 'Meeting tomorrow');
  t.is(payload.data.snippet, 'Hey, just wanted to confirm our meeting');
});

test('buildPayload > newMessage with parsedHeader array from uses sender name title', (t) => {
  // Shape sent by the IMAP onAppend path (WildDuck mimeTree parsedHeader.from)
  const payload = buildPayload('newMessage', {
    aliasId: 'alias-1',
    message: {
      from: [{ name: 'John Smith', address: 'john@example.com' }],
      subject: 'Meeting tomorrow',
      snippet: 'Hey, just wanted to confirm our meeting'
    }
  });

  t.is(payload.title, 'John Smith');
  t.is(
    payload.body,
    'Meeting tomorrow\nHey, just wanted to confirm our meeting'
  );
  t.is(payload.data.sender, 'John Smith <john@example.com>');
});

test('buildPayload > newMessage without usable sender falls back to New Email', (t) => {
  const payload = buildPayload('newMessage', {
    aliasId: 'alias-1',
    message: {
      subject: 'Meeting tomorrow',
      snippet: 'Hey, just wanted to confirm our meeting'
    }
  });

  t.is(payload.title, 'New Email');
  t.is(
    payload.body,
    'Meeting tomorrow\nHey, just wanted to confirm our meeting'
  );
  t.is(payload.data.sender, '');
});

test('buildPayload > newMessage without snippet uses subject-only body', (t) => {
  const payload = buildPayload('newMessage', {
    aliasId: 'alias-1',
    message: {
      from: 'John Smith <john@example.com>',
      subject: 'Meeting tomorrow'
    }
  });

  t.is(payload.title, 'John Smith');
  t.is(payload.body, 'Meeting tomorrow');
});

test('buildPayload > suppressAlert forces an otherwise alert-worthy newMessage silent', (t) => {
  // Shape sent by onAppend when sync-temporary-mailbox drains tmp storage:
  // the tmp delivery already alerted the user, so this event must carry data
  // for cache sync but never draw a second notification.
  const payload = buildPayload('newMessage', {
    aliasId: 'alias-1',
    suppressAlert: true,
    message: {
      from: 'John Smith <john@example.com>',
      subject: 'Meeting tomorrow',
      snippet: 'Hey, just wanted to confirm our meeting',
      flags: [],
      is_unread: true
    }
  });

  t.true(payload.silent);
  t.is(payload.title, undefined);
  t.is(payload.body, undefined);
  // Data still flows for cache sync, and the flag is forwarded so clients
  // that draw from data also skip alerting.
  t.is(payload.data.subject, 'Meeting tomorrow');
  t.is(payload.data.suppressAlert, 'true');
});

test('buildPayload > absent suppressAlert keeps newMessage alert-worthy', (t) => {
  const payload = buildPayload('newMessage', {
    aliasId: 'alias-1',
    message: {
      from: 'John Smith <john@example.com>',
      subject: 'Meeting tomorrow',
      snippet: 'Hey, just wanted to confirm our meeting',
      flags: [],
      is_unread: true
    }
  });

  t.false(payload.silent);
  t.is(payload.title, 'John Smith');
  t.is(payload.data.suppressAlert, undefined);
});

test('buildPayload > decodes RFC 2047 sender and subject from an appended message', (t) => {
  // Parse a real message the way the IMAP append path does, so the payload
  // receives WildDuck's parsedHeader exactly as on-append.js forwards it.
  const Indexer = require('@zone-eu/wildduck/imap-core/lib/indexer/indexer');
  const { parsedHeader } = new Indexer().parseMimeTree(
    Buffer.from(
      [
        'From: "=?utf-8?Q?Mercury?=" <hello@mercury.com>',
        'To: user@example.com',
        'Subject: =?utf-8?Q?We_processed_your_IO_credit_payment?=',
        '',
        'Hello',
        ''
      ].join('\r\n')
    )
  );

  const payload = buildPayload('newMessage', {
    message: {
      from: parsedHeader.from,
      subject: parsedHeader.subject,
      snippet: 'Hello'
    }
  });

  t.is(payload.title, 'Mercury');
  t.is(payload.body, 'We processed your IO credit payment\nHello');
  t.is(payload.data.sender, 'Mercury <hello@mercury.com>');
  t.is(payload.data.subject, 'We processed your IO credit payment');
});

test('buildPayload > decodes an encoded sender from the MX header string', (t) => {
  const payload = buildPayload('newMessage', {
    message: {
      from: '=?UTF-8?B?8J+OiSBCZWVw?= <beep@example.com>',
      subject: 'Hi'
    }
  });
  t.is(payload.title, '🎉 Beep');
});

test('buildPayload > newMessage carries the message id a tap opens', (t) => {
  // The shape helpers/imap/on-append.js sends: the id is only on message.
  const payload = buildPayload('newMessage', {
    aliasId: 'alias-1',
    mailbox: 'Work/Projects',
    message: {
      id: '6650f0c2a1b2c3d4e5f60718',
      folder_path: 'Work/Projects',
      from: [{ name: 'Jane', address: 'jane@example.com' }],
      subject: 'Plan'
    }
  });
  t.is(payload.data.message_id, '6650f0c2a1b2c3d4e5f60718');
  t.is(payload.data.mailbox, 'Work/Projects');
  t.is(payload.data.alias_id, 'alias-1');
});

test('buildPayload > an explicit message_id still wins, and none is fine', (t) => {
  t.is(
    buildPayload('newMessage', {
      message_id: 'top-level',
      message: { id: 'nested', from: 'a@example.com', subject: 's' }
    }).data.message_id,
    'top-level'
  );
  // tmp storage deliveries (helpers/parse-payload.js) have no id yet
  t.is(
    buildPayload('newMessage', {
      mailbox: 'INBOX',
      message: { from: 'a@example.com', subject: 's' }
    }).data.message_id,
    ''
  );
});

//
// A push names the messages that changed, so a client woken by it can apply
// the change as from the WebSocket copy: before, a move carried no mailbox at
// all and no event carried its UIDs.  APNs and FCM carry the data in
// plaintext, so folder paths and flags stay out of it.
//
test('buildPayload > change events carry their mailbox ids and UIDs', (t) => {
  const moved = buildPayload('messagesMoved', {
    sourceMailbox: '60d5f484f1a2c8b1f8e4e1a0',
    sourcePath: 'INBOX',
    destinationMailbox: '60d5f484f1a2c8b1f8e4e1a2',
    destinationPath: 'Trash',
    sourceUid: [3, 4],
    destinationUid: [10, 11]
  });
  t.true(moved.silent);
  t.like(moved.data, {
    event: 'messagesMoved',
    source_mailbox: '60d5f484f1a2c8b1f8e4e1a0',
    destination_mailbox: '60d5f484f1a2c8b1f8e4e1a2',
    source_uid: '[3,4]',
    destination_uid: '[10,11]'
  });

  const flags = buildPayload('flagsUpdated', {
    mailbox: '60d5f484f1a2c8b1f8e4e1a0',
    path: 'Clients/Acme',
    action: 'set',
    flags: ['\\Seen', 'confidential'],
    uids: [1, 2]
  });
  t.like(flags.data, {
    mailbox: '60d5f484f1a2c8b1f8e4e1a0',
    uids: '[1,2]'
  });

  const expunged = buildPayload('messagesExpunged', {
    mailbox: '60d5f484f1a2c8b1f8e4e1a0',
    path: 'Trash',
    uids: [7],
    ids: ['60d5f484f1a2c8b1f8e4e1a7']
  });
  t.like(expunged.data, { uids: '[7]', ids: '["60d5f484f1a2c8b1f8e4e1a7"]' });

  // no folder names or labels, and nothing an event does not have
  for (const { data } of [moved, flags, expunged]) {
    t.false(JSON.stringify(data).includes('Acme'));
    t.false(JSON.stringify(data).includes('confidential'));
    t.false('path' in data);
    t.false('flags' in data);
  }

  t.false('uids' in moved.data);
});

test('buildPayload > a list is sent whole or not at all', (t) => {
  // too long for one FCM data value (255 characters)
  let { data } = buildPayload('messagesExpunged', {
    mailbox: '60d5f484f1a2c8b1f8e4e1a0',
    uids: Array.from({ length: 1000 }, (_, i) => i + 1),
    ids: ['60d5f484f1a2c8b1f8e4e1a7']
  });
  t.false('uids' in data);
  t.is(data.ids, '["60d5f484f1a2c8b1f8e4e1a7"]');

  // one item that is not valid leaves the whole list out
  ({ data } = buildPayload('messagesExpunged', {
    mailbox: '60d5f484f1a2c8b1f8e4e1a0',
    uids: [1, 2],
    ids: ['60d5f484f1a2c8b1f8e4e1a7', 'not an id']
  }));
  t.is(data.uids, '[1,2]');
  t.false('ids' in data);

  // the most that fits is sent
  const uids = Array.from({ length: 40 }, (_, i) => i + 1);
  ({ data } = buildPayload('messagesExpunged', { uids }));
  t.true(data.uids.length <= 255);
  t.deepEqual(JSON.parse(data.uids), uids);
});

test('APNs and FCM messages stay within 4096 bytes whatever the sender writes', async (t) => {
  const saved = { ...config.pushNotifications };
  t.teardown(() => Object.assign(config.pushNotifications, saved));
  Object.assign(config.pushNotifications, {
    fcmProjectId: 'push-test-123',
    fcmServiceAccountPath: '/etc/forwardemail/firebase-service-account.json',
    appleKeyPath: '/etc/forwardemail/apns.p8',
    appleKeyId: 'APNSKEYID1',
    appleTeamId: 'APNSTEAM01'
  });

  const control = String.fromCodePoint(1);
  // (half an emoji, which JSON writes as six bytes like a control character)
  const half = '\uD83D';
  const encoded = `=?utf-8?B?${Buffer.from(control.repeat(270)).toString(
    'base64'
  )}?=`;
  for (const text of [
    control.repeat(270),
    encoded,
    half.repeat(270),
    '\u6F22'.repeat(270),
    '"'.repeat(270)
  ]) {
    const payload = buildPayload('newMessage', {
      aliasId: 'a'.repeat(24),
      mailbox: 'INBOX',
      message: {
        id: 'b'.repeat(24),
        from: [{ name: text, address: 'sender@example.com' }],
        subject: text,
        snippet: text
      }
    });
    t.false(payload.title.includes(control));
    t.false(payload.data.subject.includes(control));

    let note;
    await deliverApns({ token: 'apns-device-token' }, payload, {
      getProvider: () => ({
        async send(value) {
          note = value;
          return { sent: [{}], failed: [] };
        }
      })
    });
    t.true(Buffer.byteLength(note.compile()) <= 4096);

    let body;
    await deliverFcm({ token: 'f'.repeat(163) }, payload, undefined, {
      async fetch(url, options) {
        body = options.body;
        return { statusCode: 200, body: { text: async () => '' } };
      },
      GoogleAuthClass: class {
        async getAccessToken() {
          return 'test-access-token';
        }
      }
    });
    t.true(Buffer.byteLength(body) <= 4096);
    t.is(JSON.parse(body).message.data.message_id, 'b'.repeat(24));
  }
});
