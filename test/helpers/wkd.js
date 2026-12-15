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
const WKDClient = require('@openpgp/wkd-client');
const encryptMessage = require('../../helpers/encrypt-message');
const isMessageEncrypted = require('../../helpers/is-message-encrypted');
const WKD = require('#helpers/wkd');

//
// Helper: perform a raw WKD lookup (without caching layer)
// to test real-world WKD endpoints directly
//
// A lookup that could not connect is tried again: these are other people's
// servers, and one slow connection from CI is not what is tested here
const CONNECT_ERRORS = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN'
]);

async function rawWKDLookup(email, attempts = 3) {
  const wkd = new WKDClient();
  for (let attempt = 1; ; attempt++) {
    try {
      // (the key of this address, as `helpers/wkd.js` keeps it: kernel.org
      // answers with it and the keys of everyone who certified it)
      const binaryKey = await WKD.pickKey(await wkd.lookup({ email }), email);
      return readKey({ binaryKey });
    } catch (err) {
      if (attempt >= attempts || !CONNECT_ERRORS.has(err.cause?.code))
        throw err;
      await new Promise((resolve) => {
        setTimeout(resolve, 2000 * attempt);
      });
    }
  }
}

//
// Helper: look up a key on a server that is not ours (kernel.org, Proton)
//
// When the server still cannot be reached after the retries, the test is
// passed over (no key returned): our code is not what failed
//
async function thirdPartyWKDLookup(t, email) {
  try {
    return await rawWKDLookup(email);
  } catch (err) {
    if (!CONNECT_ERRORS.has(err.cause?.code)) throw err;
    t.log(`could not connect to the WKD server for ${email}, passed over`);
    t.pass();
  }
}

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

// ─── WKD lookup: forwardemail.net ────────────────────────────────────

test.serial(
  'WKD lookup for support@forwardemail.net returns a valid key',
  async (t) => {
    const key = await rawWKDLookup('support@forwardemail.net');
    t.truthy(key, 'should return a key');
    t.truthy(key.getKeyID(), 'key should have a key ID');
    const userIDs = key.getUserIDs();
    t.true(userIDs.length > 0, 'key should have at least one user ID');
    t.true(
      userIDs.some((uid) => uid.includes('forwardemail.net')),
      'user ID should reference forwardemail.net'
    );
  }
);

test.serial(
  'WKD key for support@forwardemail.net has encryption capability',
  async (t) => {
    const key = await rawWKDLookup('support@forwardemail.net');
    const encKey = await key.getEncryptionKey();
    t.truthy(encKey, 'should have an encryption-capable subkey');
  }
);

// ─── WKD lookup: kernel.org ──────────────────────────────────────────

test.serial(
  'WKD lookup for torvalds@kernel.org returns a valid key',
  async (t) => {
    const key = await thirdPartyWKDLookup(t, 'torvalds@kernel.org');
    if (!key) return;
    t.truthy(key, 'should return a key');
    const userIDs = key.getUserIDs();
    t.true(userIDs.length > 0, 'key should have at least one user ID');
    t.true(
      userIDs.some(
        (uid) =>
          uid.includes('torvalds@kernel.org') ||
          uid.includes('torvalds@linux-foundation.org')
      ),
      'user ID should reference torvalds'
    );
  }
);

test.serial(
  'WKD key for torvalds@kernel.org has encryption capability',
  async (t) => {
    const key = await thirdPartyWKDLookup(t, 'torvalds@kernel.org');
    if (!key) return;
    const encKey = await key.getEncryptionKey();
    t.truthy(encKey, 'should have an encryption-capable subkey');
  }
);

test.serial(
  'WKD lookup for gregkh@kernel.org returns a valid key',
  async (t) => {
    const key = await thirdPartyWKDLookup(t, 'gregkh@kernel.org');
    if (!key) return;
    t.truthy(key, 'should return a key');
    const userIDs = key.getUserIDs();
    t.true(
      userIDs.some((uid) => uid.includes('gregkh@kernel.org')),
      'user ID should reference gregkh'
    );
  }
);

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
async function localWKD(t, body) {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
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

// ─── WKD lookup: protonmail.com ──────────────────────────────────────

test.serial(
  'WKD lookup for info@protonmail.com returns a valid key',
  async (t) => {
    const key = await thirdPartyWKDLookup(t, 'info@protonmail.com');
    if (!key) return;
    t.truthy(key, 'should return a key');
    const encKey = await key.getEncryptionKey();
    t.truthy(encKey, 'protonmail key should have encryption capability');
  }
);

// ─── WKD lookup: domains with no WKD ────────────────────────────────

test.serial('WKD lookup for test@example.com throws (no WKD)', async (t) => {
  await t.throwsAsync(() => rawWKDLookup('test@example.com'), {
    message: /not found|failed|enotfound|econnrefused|fetch failed/i
  });
});

test.serial('WKD lookup for user@gmail.com throws (no WKD)', async (t) => {
  await t.throwsAsync(() => rawWKDLookup('user@gmail.com'), {
    message: /not found|failed|enotfound|econnrefused|fetch failed/i
  });
});

test.serial(
  'WKD lookup for nonexistent@nonexistent-domain-xyz123.example throws',
  async (t) => {
    await t.throwsAsync(
      () => rawWKDLookup('nonexistent@nonexistent-domain-xyz123.example'),
      { message: /not found|failed|enotfound|econnrefused|fetch failed/i }
    );
  }
);

// ─── Simulated send-email.js flow ────────────────────────────────────
// These tests simulate the patched logic in helpers/send-email.js
// where after WKD lookup, we validate encryption capability

test('simulated flow: encryption-capable key proceeds to encrypt', async (t) => {
  const key = await generateEncryptionKey('encrypt@test.example');

  // Simulate the patched logic
  let publicKey = key;
  try {
    await publicKey.getEncryptionKey();
  } catch {
    publicKey = undefined;
  }

  t.truthy(publicKey, 'publicKey should remain set for encryption-capable key');
});

test('simulated flow: sign-only key is skipped (publicKey set to undefined)', async (t) => {
  const key = await generateSignOnlyKey('signonly@test.example');

  // Simulate the patched logic
  let publicKey = key;
  try {
    await publicKey.getEncryptionKey();
  } catch {
    publicKey = undefined;
  }

  t.is(publicKey, undefined, 'publicKey should be undefined for sign-only key');
});

test('simulated flow: real WKD key from forwardemail.net passes validation', async (t) => {
  const key = await rawWKDLookup('support@forwardemail.net');

  // Simulate the patched logic
  let publicKey = key;
  try {
    await publicKey.getEncryptionKey();
  } catch {
    publicKey = undefined;
  }

  t.truthy(
    publicKey,
    'forwardemail.net WKD key should pass encryption capability check'
  );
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

// ─── Per-alias WKD opt-out (has_wkd_disabled) ────────────────────────
// These tests exercise the actual getPGPResults code path from
// helpers/send-email.js by performing real WKD lookups and verifying
// that encryption is applied or skipped based on hasWkdDisabled.

//
// Helper: replicate the exact getPGPResults WKD + encryption logic
// from helpers/send-email.js so we can test it in isolation without
// needing a full Mongoose/MX server setup.
//
async function getPGPResultsForTest({
  envelope,
  raw,
  publicKey,
  hasWkdDisabled
}) {
  let pgp = false;
  // This replicates the exact conditional from helpers/send-email.js:
  // if (!publicKey && !hasWkdDisabled) { /* WKD lookup */ }
  if (!publicKey && !hasWkdDisabled) {
    const wkd = new WKDClient();
    const binaryKey = await wkd.lookup({ email: envelope.to });
    publicKey = await readKey({ binaryKey });
    // validate encryption capability (same as send-email.js)
    try {
      await publicKey.getEncryptionKey();
    } catch {
      publicKey = undefined;
    }
  }

  if (publicKey) {
    const encryptedRaw = await encryptMessage(publicKey, raw, false);
    pgp = true;
    return { finalRaw: encryptedRaw, pgp };
  }

  return { finalRaw: raw, pgp };
}

test.serial(
  'WKD opt-out: hasWkdDisabled=false encrypts message via real WKD lookup',
  async (t) => {
    // Use support@forwardemail.net which has a real WKD key
    const raw = Buffer.from(
      'From: sender@example.com\r\n' +
        'To: support@forwardemail.net\r\n' +
        'Subject: WKD opt-out test\r\n' +
        'Content-Type: text/plain\r\n' +
        '\r\n' +
        'This message should be PGP encrypted via WKD.\r\n'
    );
    const result = await getPGPResultsForTest({
      envelope: { to: 'support@forwardemail.net' },
      raw,
      publicKey: undefined,
      hasWkdDisabled: false
    });
    t.true(result.pgp, 'message should be PGP encrypted when WKD is enabled');
    t.true(
      isMessageEncrypted(result.finalRaw),
      'encrypted output should be detected as encrypted by isMessageEncrypted'
    );
    t.false(
      isMessageEncrypted(raw),
      'original raw message should not be encrypted'
    );
  }
);

test.serial(
  'WKD opt-out: hasWkdDisabled=true skips WKD lookup and does NOT encrypt',
  async (t) => {
    // Same recipient that has WKD, but opt-out is enabled
    const raw = Buffer.from(
      'From: sender@example.com\r\n' +
        'To: support@forwardemail.net\r\n' +
        'Subject: WKD opt-out test\r\n' +
        'Content-Type: text/plain\r\n' +
        '\r\n' +
        'This message should NOT be PGP encrypted.\r\n'
    );
    const result = await getPGPResultsForTest({
      envelope: { to: 'support@forwardemail.net' },
      raw,
      publicKey: undefined,
      hasWkdDisabled: true
    });
    t.false(
      result.pgp,
      'message should NOT be PGP encrypted when WKD is disabled'
    );
    t.false(
      isMessageEncrypted(result.finalRaw),
      'output should not be encrypted when WKD opt-out is enabled'
    );
    // verify the raw message is returned unchanged
    t.deepEqual(
      result.finalRaw,
      raw,
      'raw message should be returned unmodified'
    );
  }
);

test.serial(
  'WKD opt-out: hasWkdDisabled=true with explicit publicKey still encrypts',
  async (t) => {
    // When a publicKey is explicitly provided (from alias.public_key),
    // hasWkdDisabled should have no effect — encryption proceeds.
    const { publicKey } = await generateKey({
      type: 'ecc',
      curve: 'curve25519',
      userIDs: [{ name: 'Test', email: 'test@example.com' }],
      format: 'object'
    });
    const raw = Buffer.from(
      'From: sender@example.com\r\n' +
        'To: test@example.com\r\n' +
        'Subject: explicit key test\r\n' +
        'Content-Type: text/plain\r\n' +
        '\r\n' +
        'This message should be encrypted with the explicit key.\r\n'
    );
    const result = await getPGPResultsForTest({
      envelope: { to: 'test@example.com' },
      raw,
      publicKey,
      hasWkdDisabled: true
    });
    t.true(
      result.pgp,
      'message should be PGP encrypted when explicit publicKey is provided'
    );
    t.true(
      isMessageEncrypted(result.finalRaw),
      'output should be detected as encrypted'
    );
  }
);

test.serial(
  'WKD opt-out: hasWkdDisabled=undefined (default) performs WKD lookup and encrypts',
  async (t) => {
    // undefined hasWkdDisabled should behave the same as false (WKD enabled)
    const raw = Buffer.from(
      'From: sender@example.com\r\n' +
        'To: support@forwardemail.net\r\n' +
        'Subject: WKD default test\r\n' +
        'Content-Type: text/plain\r\n' +
        '\r\n' +
        'This message should be PGP encrypted (default behavior).\r\n'
    );
    const result = await getPGPResultsForTest({
      envelope: { to: 'support@forwardemail.net' },
      raw,
      publicKey: undefined,
      hasWkdDisabled: undefined
    });
    t.true(
      result.pgp,
      'message should be PGP encrypted when hasWkdDisabled is undefined'
    );
    t.true(
      isMessageEncrypted(result.finalRaw),
      'encrypted output should be detected as encrypted'
    );
  }
);

test.serial(
  'WKD opt-out: hasWkdDisabled=true for domain without WKD returns unencrypted',
  async (t) => {
    // For a domain that has no WKD (gmail.com), with opt-out enabled,
    // the message should not be encrypted and no error should be thrown.
    const raw = Buffer.from(
      'From: sender@example.com\r\n' +
        'To: user@gmail.com\r\n' +
        'Subject: no WKD test\r\n' +
        'Content-Type: text/plain\r\n' +
        '\r\n' +
        'This message has no WKD key available.\r\n'
    );
    const result = await getPGPResultsForTest({
      envelope: { to: 'user@gmail.com' },
      raw,
      publicKey: undefined,
      hasWkdDisabled: true
    });
    t.false(result.pgp, 'message should not be encrypted');
    t.deepEqual(
      result.finalRaw,
      raw,
      'raw message should be returned unmodified'
    );
  }
);
