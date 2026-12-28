/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const http = require('node:http');
const { Buffer } = require('node:buffer');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const test = require('ava');
const Redis = require('ioredis-mock');
const {
  readKey,
  readMessage,
  decrypt,
  generateKey,
  PacketList
} = require('openpgp');
const encryptMessage = require('../../helpers/encrypt-message');
const isMessageEncrypted = require('../../helpers/is-message-encrypted');
const WKD = require('#helpers/wkd');

//
// Helper: generate a sign-only PGP key (no encryption subkey)
//
async function generateSignOnlyKey(email) {
  const { publicKey } = await generateKey({
    type: 'ecc',
    curve: 'ed25519',
    userIDs: [{ name: 'Sign Only Test', email }],
    format: 'object',
    subkeys: []
  });
  return publicKey;
}

//
// Helper: generate a standard PGP key with encryption subkey
//
async function generateEncryptionKey(email) {
  const { publicKey } = await generateKey({
    type: 'ecc',
    curve: 'curve25519',
    userIDs: [{ name: 'Encryption Test', email }],
    format: 'object'
  });
  return publicKey;
}

// ─── Encryption capability validation tests ─────────────────────────

test('sign-only key: getEncryptionKey() throws', async (t) => {
  const key = await generateSignOnlyKey('signonly@test.example');
  const err = await t.throwsAsync(() => key.getEncryptionKey());
  t.true(
    err.message.includes('Could not find valid encryption key packet'),
    'should indicate no encryption key found'
  );
});

test('sign-only key: getSigningKey() succeeds', async (t) => {
  const key = await generateSignOnlyKey('signonly@test.example');
  const sigKey = await key.getSigningKey();
  t.truthy(sigKey, 'signing key should be found');
  t.truthy(sigKey.getKeyID(), 'signing key should have a key ID');
});

test('encryption-capable key: getEncryptionKey() succeeds', async (t) => {
  const key = await generateEncryptionKey('encrypt@test.example');
  const encKey = await key.getEncryptionKey();
  t.truthy(encKey, 'encryption key should be found');
  t.truthy(encKey.getKeyID(), 'encryption key should have a key ID');
});

test('encryption-capable key: getSigningKey() succeeds', async (t) => {
  const key = await generateEncryptionKey('encrypt@test.example');
  const sigKey = await key.getSigningKey();
  t.truthy(sigKey, 'signing key should be found');
});

test('sign-only key has zero subkeys', async (t) => {
  const key = await generateSignOnlyKey('signonly@test.example');
  t.is(key.subkeys.length, 0, 'sign-only key should have no subkeys');
});

test('encryption-capable key has at least one subkey', async (t) => {
  const key = await generateEncryptionKey('encrypt@test.example');
  t.true(
    key.subkeys.length > 0,
    'encryption-capable key should have at least one subkey'
  );
});

// ─── WKD answer of more than one key ─────────────────────────────────
// A server of our own answers as kernel.org does, and the lookup, the cache
// and the encryption are those of `helpers/send-email.js`

async function generateKeyPair(email, options = {}) {
  return generateKey({
    type: 'ecc',
    curve: 'curve25519',
    userIDs: [{ name: 'Bundle Test', email }],
    format: 'object',
    ...options
  });
}

// keys one after another, as one WKD answer
function bundle(...publicKeys) {
  const packets = new PacketList();
  for (const publicKey of publicKeys) packets.push(...publicKey.toPacketList());
  return packets.write();
}

// `helpers/wkd.js` with its requests sent to a local server
async function localWKD(t, body, status = 200) {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    res.writeHead(status, { 'content-type': 'application/octet-stream' });
    res.end(Buffer.from(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.teardown(() => server.close());

  const wkd = new WKD(
    {
      async lookup() {
        return { address: '127.0.0.1', family: 4 };
      }
    },
    new Redis({ keyPrefix: randomUUID() })
  );
  const { _fetch } = wkd;
  wkd._fetch = (url) =>
    _fetch(`http://127.0.0.1:${server.address().port}${new URL(url).pathname}`);
  return { wkd, hits: () => hits };
}

async function canRead(raw, privateKey) {
  const [armoredMessage] = raw
    .toString()
    .match(/-----BEGIN PGP MESSAGE-----[\s\S]+-----END PGP MESSAGE-----/);
  try {
    const { data } = await decrypt({
      message: await readMessage({ armoredMessage }),
      decryptionKeys: privateKey
    });
    return data;
  } catch {
    return false;
  }
}

test('a WKD answer of several keys: the mail is encrypted to the key of the address, which can read it', async (t) => {
  const email = 'linus@bundle.example';
  const other = await generateKeyPair('palmer@bundle.example');
  const another = await generateKeyPair('greg@bundle.example');
  const recipient = await generateKeyPair(email);
  const { wkd, hits } = await localWKD(
    t,
    bundle(other.publicKey, another.publicKey, recipient.publicKey)
  );

  // (as in `helpers/send-email.js`)
  const binaryKey = await wkd.lookup({ email });
  const publicKey = await readKey({ binaryKey });
  t.is(publicKey.getFingerprint(), recipient.publicKey.getFingerprint());

  const raw = await encryptMessage(
    publicKey,
    Buffer.from(
      `From: sender@example.com\r\nTo: ${email}\r\nSubject: test\r\nContent-Type: text/plain\r\n\r\nfor the recipient only\r\n`
    ),
    false
  );
  t.true(isMessageEncrypted(raw));
  t.regex(await canRead(raw, recipient.privateKey), /for the recipient only/);
  t.false(await canRead(raw, other.privateKey));

  // the cache holds that one key, and the server is not asked again
  const asked = hits();
  const cached = await readKey({ binaryKey: await wkd.lookup({ email }) });
  t.is(cached.getFingerprint(), recipient.publicKey.getFingerprint());
  t.is(hits(), asked);
});

test('a WKD answer of several keys: the address is matched whatever its case', async (t) => {
  const other = await generateKeyPair('palmer@bundle.example');
  const recipient = await generateKeyPair('Linus@Bundle.example');
  const { wkd } = await localWKD(
    t,
    bundle(other.publicKey, recipient.publicKey)
  );
  const publicKey = await readKey({
    binaryKey: await wkd.lookup({ email: 'linus@bundle.example' })
  });
  t.is(publicKey.getFingerprint(), recipient.publicKey.getFingerprint());
});

test('a WKD answer of several keys: of two keys of the address, the one that can encrypt is used', async (t) => {
  const email = 'linus@bundle.example';
  const signOnly = await generateSignOnlyKey(email);
  const other = await generateKeyPair('palmer@bundle.example');
  const recipient = await generateKeyPair(email);
  const { wkd } = await localWKD(
    t,
    bundle(signOnly, other.publicKey, recipient.publicKey)
  );
  const publicKey = await readKey({ binaryKey: await wkd.lookup({ email }) });
  t.is(publicKey.getFingerprint(), recipient.publicKey.getFingerprint());
});

test('a WKD answer of several keys: a longer address that ends the same is not the address', async (t) => {
  const email = 'linus@bundle.example';
  const other = await generateKeyPair('notlinus@bundle.example');
  const another = await generateKeyPair('linus@bundle.example.org');
  const recipient = await generateKeyPair(email);
  const { wkd } = await localWKD(
    t,
    bundle(other.publicKey, another.publicKey, recipient.publicKey)
  );
  const publicKey = await readKey({ binaryKey: await wkd.lookup({ email }) });
  t.is(publicKey.getFingerprint(), recipient.publicKey.getFingerprint());
});

test('a WKD answer of several keys: a user ID that is the address and a comment is the address', async (t) => {
  const email = 'linus@bundle.example';
  const other = await generateKeyPair('palmer@bundle.example');
  const recipient = await generateKeyPair(email, {
    userIDs: [{ name: `${email} (work)` }]
  });
  t.deepEqual(recipient.publicKey.getUserIDs(), [`${email} (work)`]);
  const { wkd } = await localWKD(
    t,
    bundle(other.publicKey, recipient.publicKey)
  );
  const publicKey = await readKey({ binaryKey: await wkd.lookup({ email }) });
  t.is(publicKey.getFingerprint(), recipient.publicKey.getFingerprint());
});

test('a WKD answer of several keys: none for the address is used as before', async (t) => {
  const other = await generateKeyPair('palmer@bundle.example');
  const another = await generateKeyPair('greg@bundle.example');
  const body = bundle(other.publicKey, another.publicKey);
  const { wkd } = await localWKD(t, body);
  const binaryKey = await wkd.lookup({ email: 'linus@bundle.example' });
  t.deepEqual(Buffer.from(binaryKey), Buffer.from(body));
});

test('a WKD answer of one key is used as before, whatever its user ID', async (t) => {
  const recipient = await generateKeyPair('other-name@bundle.example');
  const body = recipient.publicKey.write();
  const { wkd } = await localWKD(t, body);
  const binaryKey = await wkd.lookup({ email: 'linus@bundle.example' });
  t.deepEqual(Buffer.from(binaryKey), Buffer.from(body));
});

test('a WKD answer that is a key with what looks like a tag among its bytes is a key', async (t) => {
  // (1 key in 60 has one by chance; here by its user ID, every time)
  const email = 'linus@bundle.example';
  const recipient = await generateKeyPair(email, {
    userIDs: [{ name: 'Page <p> Test', email }]
  });
  const { wkd } = await localWKD(t, recipient.publicKey.write());
  const publicKey = await readKey({ binaryKey: await wkd.lookup({ email }) });
  t.is(publicKey.getFingerprint(), recipient.publicKey.getFingerprint());
});

test('a WKD answer that is a page of HTML is no key', async (t) => {
  const { wkd } = await localWKD(
    t,
    '<!doctype html><html><body><p>Not found</p></body></html>'
  );
  await t.throwsAsync(wkd.lookup({ email: 'linus@bundle.example' }), {
    message: 'Invalid WKD lookup HTML result'
  });
});

test('a WKD server that does not have the key fails the lookup', async (t) => {
  const { wkd } = await localWKD(t, 'Not found', 404);
  await t.throwsAsync(wkd.lookup({ email: 'linus@bundle.example' }), {
    message: /not found|404/i
  });
});

// ─── Edge cases ──────────────────────────────────────────────────────

test('readKey from binary then getEncryptionKey on sign-only key', async (t) => {
  // Generate sign-only key, export to binary, re-import, then check
  const { publicKey } = await generateKey({
    type: 'ecc',
    curve: 'ed25519',
    userIDs: [{ name: 'Binary Test', email: 'binary@test.example' }],
    format: 'object',
    subkeys: []
  });

  const binaryKey = publicKey.write();
  const reimported = await readKey({ binaryKey });

  await t.throwsAsync(() => reimported.getEncryptionKey(), {
    message: /Could not find valid encryption key packet/
  });
});

test('readKey from binary then getEncryptionKey on encryption-capable key', async (t) => {
  // Generate encryption-capable key, export to binary, re-import, then check
  const { publicKey } = await generateKey({
    type: 'ecc',
    curve: 'curve25519',
    userIDs: [{ name: 'Binary Test', email: 'binary@test.example' }],
    format: 'object'
  });

  const binaryKey = publicKey.write();
  const reimported = await readKey({ binaryKey });

  const encKey = await reimported.getEncryptionKey();
  t.truthy(encKey, 'reimported key should have encryption capability');
});
