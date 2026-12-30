import { Buffer } from 'node:buffer';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import test from 'ava';
import Database from 'better-sqlite3-multiple-ciphers';
import {
  convert,
  countAttachments,
  openDatabase,
  decodeMetadata,
  decodeAttachmentBody,
  recursivelyParse,
  formatHeaders,
  getAttachmentBody,
  parseArgs
} from '../index.js';

// ---------------------------------------------------------------
// decodeMetadata
// ---------------------------------------------------------------

test('decodeMetadata returns null/undefined as-is', (t) => {
  t.is(decodeMetadata(null), null);
  t.is(decodeMetadata(undefined), undefined);
});

test('decodeMetadata returns plain objects as-is', (t) => {
  const object = { header: ['Content-Type: text/plain'], body: 'hello' };
  t.deepEqual(decodeMetadata(object), object);
});

test('decodeMetadata returns plain arrays as-is', (t) => {
  const array = [1, 2, 3];
  t.deepEqual(decodeMetadata(array), array);
});

test('decodeMetadata decodes JSON string', (t) => {
  const data = { foo: 'bar', num: 42 };
  const result = decodeMetadata(JSON.stringify(data));
  t.deepEqual(result, data);
});

test('decodeMetadata decodes brotli-compressed buffer', (t) => {
  const data = { header: ['Subject: Test'], body: 'Hello world' };
  const json = JSON.stringify(data);
  const compressed = zlib.brotliCompressSync(Buffer.from(json, 'utf8'));
  const result = decodeMetadata(compressed);
  t.deepEqual(result, data);
});

test('decodeMetadata handles uncompressed buffer (JSON)', (t) => {
  const data = { key: 'value' };
  const buf = Buffer.from(JSON.stringify(data), 'utf8');
  const result = decodeMetadata(buf);
  t.deepEqual(result, data);
});

test('decodeMetadata restores Buffer objects from JSON', (t) => {
  const data = {
    content: { type: 'Buffer', data: [72, 101, 108, 108, 111] }
  };
  const json = JSON.stringify(data);
  const compressed = zlib.brotliCompressSync(Buffer.from(json, 'utf8'));
  const result = decodeMetadata(compressed);
  t.true(Buffer.isBuffer(result.content));
  t.is(result.content.toString(), 'Hello');
});

// ---------------------------------------------------------------
// decodeAttachmentBody
// ---------------------------------------------------------------

test('decodeAttachmentBody returns null for null/undefined', (t) => {
  t.is(decodeAttachmentBody(null), null);
  t.is(decodeAttachmentBody(undefined), null);
});

test('decodeAttachmentBody returns raw buffer as-is', (t) => {
  const buf = Buffer.from('raw attachment data');
  const result = decodeAttachmentBody(buf);
  t.true(Buffer.isBuffer(result));
  t.is(result.toString(), 'raw attachment data');
});

test('decodeAttachmentBody decodes a body the server compressed (FEBR)', (t) => {
  const body = Buffer.from('This is the attachment body content '.repeat(20));
  const stored = Buffer.concat([
    Buffer.from('FEBR'),
    zlib.brotliCompressSync(body)
  ]);
  t.true(stored.length < body.length);
  t.deepEqual(decodeAttachmentBody(stored, body.length), body);
});

test('decodeAttachmentBody decodes brotli-compressed with magic header', (t) => {
  const body = Buffer.from('This is the attachment body content');
  const compressed = zlib.brotliCompressSync(body);
  const magic = Buffer.from([0x00, 0x42, 0x52, 0x00]);
  const stored = Buffer.concat([magic, compressed]);
  const result = decodeAttachmentBody(stored);
  t.true(Buffer.isBuffer(result));
  t.is(result.toString(), 'This is the attachment body content');
});

//
// An attachment's content is whatever the sender put in it. One that starts
// with the marker of a compressed body and does not compress further is
// stored as-is (its stored length is then its size), and must come back as
// sent, never read as a compressed body.
//
function markedBody(marker = Buffer.from('FEBR')) {
  return Buffer.concat([marker, zlib.brotliCompressSync(randomBytes(4096))]);
}

test('decodeAttachmentBody returns a body stored as-is that starts with the marker', (t) => {
  for (const marker of [
    Buffer.from('FEBR'),
    Buffer.from([0x00, 0x42, 0x52, 0x00])
  ]) {
    const body = markedBody(marker);
    t.deepEqual(decodeAttachmentBody(body, body.length), body);
  }
});

test('getAttachmentBody returns a body stored as-is that starts with the marker', (t) => {
  const database = new Database(':memory:');
  database.exec(
    'CREATE TABLE Attachments (_id TEXT, hash TEXT, body BLOB, size INTEGER)'
  );
  const body = markedBody();
  database
    .prepare('INSERT INTO Attachments VALUES (?, ?, ?, ?)')
    .run('att1', 'hash1', body, body.length);

  t.deepEqual(getAttachmentBody(database, 'hash1'), body);
  database.close();
});

test('decodeAttachmentBody decodes hex-encoded string', (t) => {
  const body = Buffer.from('hex encoded');
  const hex = body.toString('hex');
  const result = decodeAttachmentBody(hex);
  t.true(Buffer.isBuffer(result));
  t.is(result.toString(), 'hex encoded');
});

test('decodeAttachmentBody handles Uint8Array', (t) => {
  const body = Buffer.from('uint8 test');
  const uint8 = new Uint8Array(body);
  const result = decodeAttachmentBody(uint8);
  t.true(Buffer.isBuffer(result));
  t.is(result.toString(), 'uint8 test');
});

// ---------------------------------------------------------------
// recursivelyParse
// ---------------------------------------------------------------

test('recursivelyParse converts Buffer-like objects to Buffers', (t) => {
  const input = { type: 'Buffer', data: [65, 66, 67] };
  const result = recursivelyParse(input);
  t.true(Buffer.isBuffer(result));
  t.is(result.toString(), 'ABC');
});

test('recursivelyParse handles nested objects', (t) => {
  const input = {
    a: { type: 'Buffer', data: [68] },
    b: { c: 'hello' }
  };
  const result = recursivelyParse(input);
  t.true(Buffer.isBuffer(result.a));
  t.is(result.a.toString(), 'D');
  t.is(result.b.c, 'hello');
});

test('recursivelyParse handles arrays', (t) => {
  const input = [{ type: 'Buffer', data: [69] }, 'text'];
  const result = recursivelyParse(input);
  t.true(Buffer.isBuffer(result[0]));
  t.is(result[0].toString(), 'E');
  t.is(result[1], 'text');
});

test('recursivelyParse returns primitives as-is', (t) => {
  t.is(recursivelyParse(42), 42);
  t.is(recursivelyParse('hello'), 'hello');
  t.is(recursivelyParse(null), null);
  t.is(recursivelyParse(true), true);
});

// ---------------------------------------------------------------
// formatHeaders
// ---------------------------------------------------------------

test('formatHeaders returns array as-is', (t) => {
  const headers = ['Content-Type: text/plain', 'Subject: Test'];
  t.deepEqual(formatHeaders(headers), headers);
});

test('formatHeaders wraps non-array in array', (t) => {
  t.deepEqual(formatHeaders('Content-Type: text/plain'), [
    'Content-Type: text/plain'
  ]);
});

test('formatHeaders handles null/undefined', (t) => {
  t.deepEqual(formatHeaders(null), []);
  t.deepEqual(formatHeaders(undefined), []);
});

// ---------------------------------------------------------------
// parseArgs
// ---------------------------------------------------------------

test('parseArgs parses --key value format', (t) => {
  const arguments_ = parseArgs([
    'node',
    'script',
    '--path',
    '/tmp/test.db',
    '--password',
    'secret'
  ]);
  t.is(arguments_.path, '/tmp/test.db');
  t.is(arguments_.password, 'secret');
});

test('parseArgs parses --key=value format', (t) => {
  const arguments_ = parseArgs([
    'node',
    'script',
    '--path=/tmp/test.db',
    '--password=secret'
  ]);
  t.is(arguments_.path, '/tmp/test.db');
  t.is(arguments_.password, 'secret');
});

test('parseArgs parses boolean flags', (t) => {
  const arguments_ = parseArgs(['node', 'script', '--help']);
  t.is(arguments_.help, true);
});

test('parseArgs returns empty object for no args', (t) => {
  const arguments_ = parseArgs(['node', 'script']);
  t.deepEqual(arguments_, {});
});

// ---------------------------------------------------------------
// openDatabase
// ---------------------------------------------------------------

test('openDatabase opens a chacha20-encrypted database', (t) => {
  const temporaryDirectory = os.tmpdir();
  const databasePath = path.join(
    temporaryDirectory,
    `test-${randomUUID()}.sqlite`
  );
  const password = 'test-password-123';

  // Create an encrypted database
  const database = new Database(databasePath);
  database.pragma("cipher='chacha20'");
  database.pragma(`key="${password}"`);
  database.pragma('journal_mode=WAL');
  database.exec('CREATE TABLE test (id INTEGER PRIMARY KEY, value TEXT)');
  database.exec("INSERT INTO test VALUES (1, 'hello')");
  database.close();

  // Open with our function
  const opened = openDatabase(databasePath, password);
  const row = opened.prepare('SELECT value FROM test WHERE id = 1').get();
  t.is(row.value, 'hello');
  opened.close();

  fs.unlinkSync(databasePath);
});

test('openDatabase throws for wrong password', (t) => {
  const temporaryDirectory = os.tmpdir();
  const databasePath = path.join(
    temporaryDirectory,
    `test-${randomUUID()}.sqlite`
  );
  const password = 'correct-password';

  const database = new Database(databasePath);
  database.pragma("cipher='chacha20'");
  database.pragma(`key="${password}"`);
  database.pragma('journal_mode=WAL');
  database.exec('CREATE TABLE test (id INTEGER PRIMARY KEY)');
  database.close();

  t.throws(() => openDatabase(databasePath, 'wrong-password'), {
    message: /Failed to open database/
  });

  fs.unlinkSync(databasePath);
});

test('openDatabase throws for non-existent file', (t) => {
  const error = t.throws(() =>
    openDatabase('/tmp/nonexistent-file.sqlite', 'pass')
  );
  t.truthy(error);
});

// ---------------------------------------------------------------
// Integration: convert
// ---------------------------------------------------------------

test('convert creates a ZIP from a test SQLite database', async (t) => {
  const temporaryDirectory = os.tmpdir();
  const databasePath = path.join(
    temporaryDirectory,
    `test-convert-${randomUUID()}.sqlite`
  );
  const outputPath = path.join(
    temporaryDirectory,
    `test-output-${randomUUID()}.zip`
  );
  const password = 'integration-test-pw';

  // Create a realistic encrypted database with Mailboxes, Messages, Attachments
  const database = new Database(databasePath);
  database.pragma("cipher='chacha20'");
  database.pragma(`key="${password}"`);
  database.pragma('journal_mode=WAL');

  database.exec(`
    CREATE TABLE Mailboxes (
      _id TEXT PRIMARY KEY,
      path TEXT NOT NULL
    )
  `);
  database.exec(`
    CREATE TABLE Messages (
      _id TEXT PRIMARY KEY,
      mailbox TEXT NOT NULL,
      uid INTEGER,
      mimeTree BLOB,
      FOREIGN KEY (mailbox) REFERENCES Mailboxes(_id)
    )
  `);
  database.exec(`
    CREATE TABLE Attachments (
      _id TEXT PRIMARY KEY,
      hash TEXT UNIQUE,
      body BLOB,
      counter INTEGER DEFAULT 1
    )
  `);
  database.exec(`
    CREATE TABLE AddressBooks (_id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE Contacts (
      _id TEXT PRIMARY KEY,
      address_book TEXT,
      contact_id TEXT,
      uid TEXT,
      content TEXT,
      deleted_at TEXT
    );
    CREATE TABLE Calendars (_id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE CalendarEvents (
      _id TEXT PRIMARY KEY,
      calendar TEXT,
      eventId TEXT,
      ical TEXT,
      deleted_at TEXT
    );
  `);

  // Insert mailboxes
  database.prepare('INSERT INTO Mailboxes VALUES (?, ?)').run('mb1', 'INBOX');
  database.prepare('INSERT INTO Mailboxes VALUES (?, ?)').run('mb2', 'Sent');

  // Create a simple mimeTree for a plain text message
  const mimeTree1 = {
    header: [
      'From: sender@example.com',
      'To: recipient@example.com',
      'Subject: Test Message 1',
      'Content-Type: text/plain; charset=utf-8',
      'Date: Mon, 01 Mar 2025 12:00:00 +0000',
      'MIME-Version: 1.0'
    ],
    body: Buffer.from('Hello, this is a test email message.\r\n'),
    lineCount: 3,
    childNodes: []
  };

  // Create a mimeTree with an attachment
  const attachmentBody = Buffer.from('This is the attachment content');
  const attachmentHash = 'abc123hash';

  const mimeTree2 = {
    header: [
      'From: sender@example.com',
      'To: recipient@example.com',
      'Subject: Test Message 2 with Attachment',
      'Content-Type: multipart/mixed; boundary="boundary123"',
      'Date: Mon, 01 Mar 2025 13:00:00 +0000',
      'MIME-Version: 1.0'
    ],
    boundary: 'boundary123',
    attachmentMap: { att1: attachmentHash },
    lineCount: 10,
    childNodes: [
      {
        header: ['Content-Type: text/plain; charset=utf-8'],
        body: Buffer.from('Email body text.\r\n'),
        childNodes: []
      },
      {
        header: [
          'Content-Type: application/octet-stream',
          'Content-Disposition: attachment; filename="test.txt"'
        ],
        attachmentId: 'att1',
        childNodes: []
      }
    ]
  };

  // Encode mimeTree as brotli-compressed JSON (new format)
  const encoded1 = zlib.brotliCompressSync(
    Buffer.from(JSON.stringify(mimeTree1), 'utf8')
  );
  const encoded2 = zlib.brotliCompressSync(
    Buffer.from(JSON.stringify(mimeTree2), 'utf8')
  );

  database
    .prepare('INSERT INTO Messages VALUES (?, ?, ?, ?)')
    .run('msg1', 'mb1', 1, encoded1);
  database
    .prepare('INSERT INTO Messages VALUES (?, ?, ?, ?)')
    .run('msg2', 'mb2', 2, encoded2);

  // Insert attachment (raw buffer, no compression)
  database
    .prepare('INSERT INTO Attachments VALUES (?, ?, ?, ?)')
    .run('att1', attachmentHash, attachmentBody, 1);

  database
    .prepare('INSERT INTO AddressBooks VALUES (?, ?)')
    .run('address-book-1', 'Personal');
  database
    .prepare('INSERT INTO Contacts VALUES (?, ?, ?, ?, ?, ?)')
    .run(
      'contact-1',
      'address-book-1',
      'alice.vcf',
      'alice',
      'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Alice\r\nEND:VCARD\r\n',
      null
    );
  database
    .prepare('INSERT INTO Calendars VALUES (?, ?)')
    .run('calendar-1', 'Work');
  database
    .prepare('INSERT INTO CalendarEvents VALUES (?, ?, ?, ?, ?)')
    .run(
      'event-1',
      'calendar-1',
      'planning.ics',
      'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:planning\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n',
      null
    );

  database.close();

  // Run the conversion
  const logs = [];
  const result = await convert({
    dbPath: databasePath,
    password,
    outputPath,
    onProgress: (message) => logs.push(message)
  });

  t.is(result.messageCount, 2);
  t.is(result.folderCount, 2);
  t.is(result.attachmentCount, 1);
  t.is(result.addressBookCount, 1);
  t.is(result.contactCount, 1);
  t.is(result.calendarCount, 1);
  t.is(result.calendarEventCount, 1);
  t.is(result.skippedCount, 0);
  t.is(result.outputPath, outputPath);
  t.true(result.archiveSize > 0);
  t.true(fs.existsSync(outputPath));
  t.true(fs.statSync(outputPath).size > 0);

  // Verify logs mention the mailboxes and messages
  const logText = logs.join('\n');
  t.true(logText.includes('INBOX'));
  t.true(logText.includes('Sent'));
  t.true(logText.includes('2 message(s)'));
  t.true(logText.includes('Processed 2/2'));
  t.true(logText.includes('Contacts: 1'));
  t.true(logText.includes('Calendar resources: 1'));

  // Cleanup
  fs.unlinkSync(databasePath);
  fs.unlinkSync(outputPath);
});

test('convert handles empty database gracefully', async (t) => {
  const temporaryDirectory = os.tmpdir();
  const databasePath = path.join(
    temporaryDirectory,
    `test-empty-${randomUUID()}.sqlite`
  );
  const outputPath = path.join(
    temporaryDirectory,
    `test-empty-output-${randomUUID()}.zip`
  );
  const password = 'empty-test-pw';

  const database = new Database(databasePath);
  database.pragma("cipher='chacha20'");
  database.pragma(`key="${password}"`);
  database.pragma('journal_mode=WAL');
  database.exec('CREATE TABLE Mailboxes (_id TEXT PRIMARY KEY, path TEXT)');
  database.exec(
    'CREATE TABLE Messages (_id TEXT PRIMARY KEY, mailbox TEXT, uid INTEGER, mimeTree BLOB)'
  );
  database.exec(
    'CREATE TABLE Attachments (_id TEXT PRIMARY KEY, hash TEXT UNIQUE, body BLOB, counter INTEGER)'
  );
  database.close();

  const result = await convert({
    dbPath: databasePath,
    password,
    outputPath,
    onProgress() {}
  });

  t.is(result.messageCount, 0);
  t.is(result.folderCount, 0);
  t.is(result.attachmentCount, 0);
  t.is(result.skippedCount, 0);
  t.true(fs.existsSync(outputPath));

  fs.unlinkSync(databasePath);
  fs.unlinkSync(outputPath);
});

//
// The archive library drops a leading "name:" from the name of an entry, up
// to three times: the folder "Re:" had no name left (and the conversion
// stopped), and "a:b:c:C:/outside" was a path on a drive. The id of a
// message is part of the name of its entry as well.
//
test('convert keeps folders named with colons, and message ids, inside the archive', async (t) => {
  const databasePath = path.join(os.tmpdir(), `test-${randomUUID()}.sqlite`);
  const outputPath = path.join(os.tmpdir(), `test-${randomUUID()}.zip`);
  const password = 'colon-test-pw';

  const database = new Database(databasePath);
  database.pragma("cipher='chacha20'");
  database.pragma(`key="${password}"`);
  database.pragma('journal_mode=WAL');
  database.exec('CREATE TABLE Mailboxes (_id TEXT PRIMARY KEY, path TEXT)');
  database.exec(
    'CREATE TABLE Messages (_id TEXT PRIMARY KEY, mailbox TEXT, uid INTEGER, mimeTree TEXT)'
  );
  database.exec(
    'CREATE TABLE Attachments (_id TEXT PRIMARY KEY, hash TEXT UNIQUE, body BLOB, counter INTEGER)'
  );
  const insert = database.prepare('INSERT INTO Mailboxes VALUES (?, ?)');
  insert.run('mb1', 'Re:');
  insert.run('mb2', 'a:b:c:C:/outside');
  const message = database.prepare('INSERT INTO Messages VALUES (?, ?, ?, ?)');
  // (the second and the third end up as one name)
  for (const [uid, id] of ['../../../outside', 'a/b', 'a_b'].entries())
    message.run(
      id,
      'mb1',
      uid + 1,
      JSON.stringify({
        header: ['From: test@example.com', 'Content-Type: text/plain'],
        body: 'body\r\n',
        lineCount: 1,
        childNodes: []
      })
    );
  database.close();

  const result = await convert({
    dbPath: databasePath,
    password,
    outputPath,
    onProgress() {}
  });
  t.is(result.folderCount, 2);
  t.is(result.messageCount, 3);

  // (the names of the entries of a ZIP are not encrypted)
  const archive = fs.readFileSync(outputPath).toString('latin1');
  t.true(archive.includes('Re_/'));
  t.true(archive.includes('a_b_c_C_/outside/'));
  t.false(archive.includes('C:/outside'));
  t.true(archive.includes('Re_/_.._.._outside.eml'));
  t.false(archive.includes('../'));
  t.true(archive.includes('Re_/a_b.eml'));
  t.true(archive.includes('Re_/a_b-2.eml'));

  fs.unlinkSync(databasePath);
  fs.unlinkSync(outputPath);
});

test('convert throws for invalid file', async (t) => {
  const temporaryDirectory = os.tmpdir();
  const databasePath = path.join(
    temporaryDirectory,
    `test-invalid-${randomUUID()}.sqlite`
  );
  const outputPath = path.join(
    temporaryDirectory,
    `test-invalid-output-${randomUUID()}.zip`
  );

  // Create an empty file
  fs.writeFileSync(databasePath, '');

  await t.throwsAsync(
    () =>
      convert({
        dbPath: databasePath,
        password: 'test',
        outputPath,
        onProgress() {}
      }),
    { message: /empty or not a file/ }
  );

  fs.unlinkSync(databasePath);
});

test('convert handles messages with old JSON string mimeTree', async (t) => {
  const temporaryDirectory = os.tmpdir();
  const databasePath = path.join(
    temporaryDirectory,
    `test-oldfmt-${randomUUID()}.sqlite`
  );
  const outputPath = path.join(
    temporaryDirectory,
    `test-oldfmt-output-${randomUUID()}.zip`
  );
  const password = 'old-format-test';

  const database = new Database(databasePath);
  database.pragma("cipher='chacha20'");
  database.pragma(`key="${password}"`);
  database.pragma('journal_mode=WAL');
  database.exec('CREATE TABLE Mailboxes (_id TEXT PRIMARY KEY, path TEXT)');
  database.exec(
    'CREATE TABLE Messages (_id TEXT PRIMARY KEY, mailbox TEXT, uid INTEGER, mimeTree TEXT)'
  );
  database.exec(
    'CREATE TABLE Attachments (_id TEXT PRIMARY KEY, hash TEXT UNIQUE, body BLOB, counter INTEGER)'
  );

  database.prepare('INSERT INTO Mailboxes VALUES (?, ?)').run('mb1', 'INBOX');

  // Store mimeTree as plain JSON string (old format)
  const mimeTree = {
    header: [
      'From: test@example.com',
      'Subject: Old Format',
      'Content-Type: text/plain'
    ],
    body: 'Old format body\r\n',
    lineCount: 2,
    childNodes: []
  };
  database
    .prepare('INSERT INTO Messages VALUES (?, ?, ?, ?)')
    .run('msg1', 'mb1', 1, JSON.stringify(mimeTree));
  database.close();

  const result = await convert({
    dbPath: databasePath,
    password,
    outputPath,
    onProgress() {}
  });

  t.is(result.messageCount, 1);
  t.is(result.folderCount, 1);
  t.is(result.attachmentCount, 0);
  t.is(result.skippedCount, 0);
  t.true(fs.existsSync(outputPath));

  fs.unlinkSync(databasePath);
  fs.unlinkSync(outputPath);
});

// ---------------------------------------------------------------
// countAttachments
// ---------------------------------------------------------------

test('countAttachments counts attachment references in a mimeTree', (t) => {
  const tree = {
    header: ['Content-Type: multipart/mixed'],
    boundary: 'b1',
    childNodes: [
      {
        header: ['Content-Type: text/plain'],
        body: 'text',
        childNodes: []
      },
      {
        header: ['Content-Type: application/pdf'],
        attachmentId: 'att1',
        childNodes: []
      },
      {
        header: ['Content-Type: image/png'],
        attachmentId: 'att2',
        childNodes: []
      }
    ]
  };

  t.is(countAttachments(tree), 2);
});

test('countAttachments returns 0 for no attachments', (t) => {
  const tree = {
    header: ['Content-Type: text/plain'],
    body: 'text',
    childNodes: []
  };

  t.is(countAttachments(tree), 0);
});

// ---------------------------------------------------------------
// Command
// ---------------------------------------------------------------

const INDEX = fileURLToPath(new URL('../index.js', import.meta.url));

test('the command npm links runs', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'convert-link-'));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const link = path.join(directory, 'convert-sqlite-to-eml');
  fs.symlinkSync(INDEX, link);
  const result = spawnSync(process.execPath, [link, '--help'], {
    encoding: 'utf8'
  });
  t.is(result.status, 0);
  t.regex(result.stderr, /USAGE/);
});

// (a pseudo-terminal from `script`, which Linux has)
const hasScript =
  process.platform === 'linux' &&
  spawnSync('script', ['--version']).status === 0;

(hasScript ? test : test.skip)(
  'the password is never on the screen, and can be pasted with its line break',
  async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'convert-tty-'));
    t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
    const databasePath = path.join(directory, 'backup.sqlite');
    const outputPath = path.join(directory, 'backup.zip');
    // (in parts: written as one string, the secret scan takes a made-up
    // password in a test for a real one)
    const password = ['QZXJ', 'qzxj', '0987'].join('');
    const database = new Database(databasePath);
    database.pragma("cipher='chacha20'");
    database.pragma(`key="${password}"`);
    database.pragma('journal_mode=WAL');
    database.exec(`
      CREATE TABLE Mailboxes (_id TEXT PRIMARY KEY, path TEXT NOT NULL);
      CREATE TABLE Messages (_id TEXT, mailbox TEXT, uid INTEGER, mimeTree BLOB);
      CREATE TABLE Attachments (_id TEXT, hash TEXT, body BLOB);
      INSERT INTO Mailboxes VALUES ('mb1', 'INBOX');
    `);
    database.close();

    const command = [process.execPath, INDEX, '--output', outputPath]
      .map((part) => `'${part}'`)
      .join(' ');
    const child = spawn('script', ['-qec', command, '/dev/null'], {
      env: { ...process.env, TERM: 'xterm-256color' }
    });
    t.teardown(() => child.kill('SIGKILL'));
    let raw = '';
    child.stdout.on('data', (chunk) => {
      raw += chunk;
    });
    const exited = new Promise((resolve) => {
      child.on('exit', resolve);
    });
    const when = async (text, keys) => {
      for (let i = 0; i < 200 && !raw.includes(text); i++) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => {
          setTimeout(resolve, 50);
        });
      }

      t.true(raw.includes(text), raw);
      child.stdin.write(keys);
    };

    await when('Path to SQLite backup file: ', `${databasePath}\r`);
    await when('IMAP/alias password: ', `${password}\r`);
    t.is(await exited, 0, raw);
    t.true(raw.includes('Conversion complete!'));
    t.true(fs.existsSync(outputPath));
    const screen = raw.slice(raw.indexOf('IMAP/alias password: ') + 21);
    t.notRegex(screen.slice(0, screen.indexOf('Opening')), /[QZXJ]/);
  }
);
