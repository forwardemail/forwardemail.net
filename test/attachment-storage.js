const { Buffer } = require('node:buffer');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const Database = require('better-sqlite3-multiple-ciphers');
const getStream = require('get-stream');
const mongoose = require('mongoose');
const sinon = require('sinon');
const test = require('ava');

// (the connections the models are made on)
// eslint-disable-next-line import/no-unassigned-import
require('#config/mongoose');

const Aliases = require('#models/aliases');
const AttachmentStorage = require('#helpers/attachment-storage');
const Attachments = require('#models/attachments');
const Mailboxes = require('#models/mailboxes');
const Threads = require('#models/threads');
const onAppend = require('#helpers/imap/on-append');
const storeNodeBodies = require('#helpers/store-node-bodies');
const { decoder, encoder } = require('#helpers/encoder-decoder');

class SQLite {}

function createNode(attachmentId, body, magic = 1) {
  return {
    attachmentId,
    body,
    contentType: 'application/octet-stream',
    lineCount: 1,
    magic,
    transferEncoding: 'base64'
  };
}

function getHash(algorithm, body) {
  return `${algorithm}:${crypto
    .createHash(algorithm)
    .update(body)
    .digest('hex')}`;
}

function createWspInstance(db) {
  return {
    wsp: {
      async request(payload) {
        const { stmt } = decoder.decode(encoder.encode(payload));
        const statement = db.prepare(stmt[0][1]);
        return stmt[1][0] === 'get'
          ? statement.get(stmt[1][1])
          : statement.all(stmt[1][1]);
      }
    }
  };
}

test.beforeEach((t) => {
  const db = new Database(':memory:');
  db.exec(Attachments.createStatement);
  db.exec(Attachments.mapping.hash.indexStatement);
  t.context.db = db;
  t.context.instance = new SQLite();
  t.context.session = {
    db,
    user: { password: 'test-password' }
  };
  t.context.storage = new AttachmentStorage();
});

test.afterEach.always((t) => {
  t.context.db.close();
});

test('atomically deduplicates concurrent identical attachment bodies', async (t) => {
  const body = Buffer.from('concurrent attachment body');
  const { instance, session, storage } = t.context;

  const attachments = await Promise.all([
    storage.create(instance, session, createNode('ATT00001', body)),
    storage.create(
      instance,
      session,
      createNode('ATT00002', new Uint8Array(body))
    ),
    storage.create(
      instance,
      session,
      createNode('ATT00003', { type: 'Buffer', data: [...body] })
    ),
    storage.create(
      instance,
      session,
      createNode(
        'ATT00004',
        body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
      )
    )
  ]);

  const hashes = new Set(attachments.map((attachment) => attachment.hash));
  t.deepEqual(hashes, new Set([getHash('sha256', body)]));

  const rows = t.context.db
    .prepare('SELECT hash, body, counter, magic FROM Attachments')
    .all();
  t.is(rows.length, 1);
  t.is(rows[0].hash, getHash('sha256', body));
  t.deepEqual(rows[0].body, body);
  t.is(rows[0].counter, attachments.length);
  t.is(rows[0].magic, attachments.length);
});

test('deduplicates concurrent attachments through the worker transport', async (t) => {
  const body = Buffer.from('worker transport attachment body');
  const { db, session, storage } = t.context;
  const instance = createWspInstance(db);
  session.db = Object.create(db, {
    readonly: { value: true }
  });

  const attachments = await Promise.all([
    storage.create(instance, session, createNode('ATT00001', body)),
    storage.create(instance, session, createNode('ATT00002', Buffer.from(body)))
  ]);

  t.deepEqual(
    new Set(attachments.map((attachment) => attachment.hash)),
    new Set([getHash('sha256', body)])
  );
  const row = db
    .prepare('SELECT counter, magic FROM Attachments WHERE hash = ?')
    .get(getHash('sha256', body));
  t.deepEqual(row, { counter: attachments.length, magic: attachments.length });
});

test('separates a different body occupying a SHA-256 key', async (t) => {
  const originalBody = Buffer.from('existing body');
  const collidingBody = Buffer.from('different body');
  const { db, instance, session, storage } = t.context;
  const original = await storage.create(
    instance,
    session,
    createNode('ATT00001', originalBody)
  );
  const collidingHash = getHash('sha256', collidingBody);

  db.prepare('UPDATE Attachments SET hash = ? WHERE hash = ?').run(
    collidingHash,
    original.hash
  );

  const attachment = await storage.create(
    instance,
    session,
    createNode('ATT00002', collidingBody)
  );
  t.is(attachment.hash, getHash('sha512', collidingBody));

  const rows = db
    .prepare('SELECT hash, body, counter, magic FROM Attachments ORDER BY hash')
    .all();
  t.is(rows.length, 2);
  t.deepEqual(
    new Set(rows.map((row) => row.hash)),
    new Set([collidingHash, getHash('sha512', collidingBody)])
  );
  t.true(rows.every((row) => row.counter === 1 && row.magic === 1));
});

test('retrieves attachment bodies and honors IMAP byte ranges', async (t) => {
  const body = Buffer.from('download this attachment exactly');
  const { instance, session, storage } = t.context;
  const created = await storage.create(
    instance,
    session,
    createNode('ATT00001', body)
  );

  const attachment = await storage.get({}, created.hash, instance, session);
  t.deepEqual(Buffer.from(attachment.body), body);
  t.is(attachment.length, body.length);

  const full = await getStream(
    storage.createReadStream(created.hash, attachment)
  );
  t.deepEqual(Buffer.from(full), body);

  const partial = await getStream(
    storage.createReadStream(created.hash, attachment, {
      startFrom: 9,
      maxLength: 4
    })
  );
  t.deepEqual(Buffer.from(partial), body.slice(9, 13));

  const empty = await getStream(
    storage.createReadStream(created.hash, attachment, {
      startFrom: body.length + 1,
      maxLength: 4
    })
  );
  t.deepEqual(Buffer.from(empty), Buffer.alloc(0));

  const missing = await t.throwsAsync(
    storage.get({}, 'sha256:missing', instance, session)
  );
  t.is(missing.code, 'FileNotFound');
});

//
// An attachment's content is whatever the sender put in it. One that starts
// with the "FEBR" marker of a compressed body and does not compress further
// is stored as-is, and must come back as sent: never read as a compressed
// body (and so never handed to the Brotli decoder).
//
function markedBody() {
  return Buffer.concat([
    Buffer.from('FEBR'),
    zlib.brotliCompressSync(crypto.randomBytes(4096))
  ]);
}

test('returns an attachment that starts with the compression marker as sent', async (t) => {
  const body = markedBody();
  const { db, instance, session, storage } = t.context;
  const created = await storage.create(
    instance,
    session,
    createNode('ATT00001', body)
  );

  // (stored as-is, since it did not compress)
  const row = db
    .prepare('SELECT body, size FROM Attachments WHERE hash = ?')
    .get(created.hash);
  t.deepEqual(Buffer.from(row.body), body);
  t.is(row.size, body.length);

  const attachment = await storage.get({}, created.hash, instance, session);
  t.deepEqual(Buffer.from(attachment.body), body);
  t.is(attachment.length, body.length);
});

test('returns an attachment that starts with the compression marker as sent through the worker transport', async (t) => {
  const body = markedBody();
  const { db, session, storage } = t.context;
  const instance = createWspInstance(db);
  session.db = Object.create(db, {
    readonly: { value: true }
  });

  const created = await storage.create(
    instance,
    session,
    createNode('ATT00001', body)
  );
  const attachment = await storage.get({}, created.hash, instance, session);
  t.deepEqual(Buffer.from(attachment.body), body);
});

test('still decompresses an attachment stored compressed', async (t) => {
  const body = Buffer.from('compressible attachment body '.repeat(200));
  const { db, instance, session, storage } = t.context;
  const created = await storage.create(
    instance,
    session,
    createNode('ATT00001', body)
  );

  const row = db
    .prepare('SELECT body FROM Attachments WHERE hash = ?')
    .get(created.hash);
  t.is(Buffer.from(row.body).subarray(0, 4).toString(), 'FEBR');
  t.true(row.body.length < body.length);

  const attachment = await storage.get({}, created.hash, instance, session);
  t.deepEqual(Buffer.from(attachment.body), body);
});

test('releases every duplicate attachment reference from a message', async (t) => {
  const body = Buffer.from('same attachment used twice');
  const { db, instance, session, storage } = t.context;
  const first = await storage.create(
    instance,
    session,
    createNode('ATT00001', body)
  );
  const second = await storage.create(
    instance,
    session,
    createNode('ATT00002', Buffer.from(body))
  );

  await storage.deleteMany(instance, session, [first.hash, second.hash], 1);
  t.is(db.prepare('SELECT count(*) AS count FROM Attachments').get().count, 0);
});

test('does not delete an attachment reused during cleanup', async (t) => {
  const body = Buffer.from('attachment reused during cleanup');
  const { db, instance, session, storage } = t.context;
  const attachment = await storage.create(
    instance,
    session,
    createNode('ATT00001', body)
  );

  db.exec(`
    CREATE TRIGGER retain_attachment_after_decrement
    AFTER UPDATE OF counter ON Attachments
    WHEN NEW.counter = 0 AND NEW.magic = 0
    BEGIN
      UPDATE Attachments SET counter = 1, magic = 1 WHERE _id = NEW._id;
    END
  `);

  await storage.deleteMany(instance, session, [attachment.hash], 1);
  const stored = db
    .prepare('SELECT counter, magic FROM Attachments WHERE hash = ?')
    .get(attachment.hash);
  t.deepEqual(stored, { counter: 1, magic: 1 });
});

test('reads legacy attachment rows without reusing their short hash', async (t) => {
  const body = Buffer.from('legacy attachment body');
  const { db, instance, session, storage } = t.context;
  const legacyHash = 'legacy-rev-hash';
  const now = new Date().toISOString();
  db.prepare(
    `
      INSERT INTO Attachments
        (_id, hash, attachmentId, magic, contentType, transferEncoding,
         lineCount, counter, counterUpdated, size, body)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
  ).run(
    '000000000000000000000001',
    legacyHash,
    'ATT00001',
    1,
    'application/octet-stream',
    'base64',
    1,
    1,
    now,
    body.length,
    body
  );

  const legacy = await storage.get({}, legacyHash, instance, session);
  t.deepEqual(Buffer.from(legacy.body), body);

  const created = await storage.create(
    instance,
    session,
    createNode('ATT00002', body)
  );
  t.is(created.hash, getHash('sha256', body));
  t.is(db.prepare('SELECT count(*) AS count FROM Attachments').get().count, 2);
});

test('rejects unsupported attachment body values before any insert', async (t) => {
  const { db, instance, session, storage } = t.context;
  const error = await t.throwsAsync(
    storage.create(instance, session, createNode('ATT00001', 'not binary'))
  );

  t.true(error.isCodeBug);
  t.is(
    error.message,
    'Attachment body must be a Buffer, an ArrayBuffer view, or a serialized Buffer'
  );
  t.is(db.prepare('SELECT count(*) AS count FROM Attachments').get().count, 0);
});

test('rejects an invalid attachment reference count before storage', async (t) => {
  const { db, instance, session, storage } = t.context;
  const error = await t.throwsAsync(
    storage.create(
      instance,
      session,
      createNode('ATT00001', Buffer.from('body'), Number.MAX_SAFE_INTEGER + 1)
    )
  );
  t.is(error.message, 'Invalid magic');
  t.is(db.prepare('SELECT count(*) AS count FROM Attachments').get().count, 0);
});

for (const [title, isSecondStored] of [
  ['while its UID is taken', true],
  ['while its second attachment is stored', false]
])
  test.serial(
    `an APPEND that fails ${title} releases its bodies`,
    async (t) => {
      const { db, instance, session, storage } = t.context;
      const id = new mongoose.Types.ObjectId();
      const sandbox = sinon.createSandbox();
      t.teardown(() => sandbox.restore());
      sandbox.stub(Aliases, 'isOverQuota').resolves({
        storageUsed: 0,
        isOverQuota: false,
        maxQuotaPerAlias: 1e9
      });
      sandbox.stub(Mailboxes, 'findOne').resolves({ _id: id, path: 'INBOX' });
      const update = sandbox.stub(Mailboxes, 'findByIdAndUpdate');
      const busy = new Error('database is locked');
      busy.code = 'SQLITE_BUSY';
      if (isSecondStored) update.rejects(busy);
      else update.resolves({ _id: id, path: 'INBOX' });
      sandbox.stub(Threads, 'getThreadId').resolves(id);

      const nodes = [
        createNode('ATT00001', Buffer.from('first'), 5),
        createNode('ATT00002', Buffer.from('second'), 5)
      ];
      // (a body that cannot be stored)
      if (!isSecondStored) nodes[1].body = null;
      let stored = 0;
      const create = storage.create.bind(storage);
      storage.create = async (...args) => {
        // (still being stored when the UID could not be taken)
        await new Promise((resolve) => {
          setTimeout(resolve, 50);
        });
        const attachment = await create(...args);
        stored++;
        return attachment;
      };

      const log = () => {};
      Object.assign(instance, {
        attachmentStorage: storage,
        client: {},
        logger: { debug: log, info: log, warn: log, error: log, fatal: log },
        async refreshSession() {},
        prepareMessage: async () => ({
          id,
          mimeTree: { parsedHeader: {} },
          size: 10,
          headers: []
        }),
        indexer: {
          getMaildata: () => ({ magic: 5, nodes, attachments: [] }),
          storeNodeBodies: storeNodeBodies.bind({ attachmentStorage: storage })
        }
      });
      Object.assign(session.user, {
        alias_id: id.toString(),
        domain_id: id.toString(),
        username: 'user@example.com',
        locale: 'en'
      });

      const err = await new Promise((resolve) => {
        onAppend.call(
          instance,
          'INBOX',
          [],
          new Date(),
          Buffer.from('Subject: test\r\n\r\ntest'),
          { ...session, retries: 0 },
          resolve
        );
      });
      t.truthy(err);
      t.is(stored, isSecondStored ? 2 : 1);
      t.is(db.prepare('SELECT COUNT(*) FROM Attachments').pluck().get(), 0);
    }
  );
