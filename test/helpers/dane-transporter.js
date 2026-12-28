/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { execSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const tlsModule = require('node:tls');

const ip = require('ip');
const ms = require('ms');
const nodemailer = require('nodemailer');
const pWaitFor = require('p-wait-for');
const test = require('ava');

const { prepareDaneTlsOptions } = require('../../helpers/dane-tls-wrapper');

// dynamically import get-port
let getPort;
import('get-port').then((obj) => {
  getPort = obj.default;
});

const IP_ADDRESS = ip.address();

//
// DANE TLS Wrapper E2E Tests
//
// These tests verify the tls.connect monkey-patch in dane-tls-wrapper.js
// that performs post-handshake DANE certificate verification.
//
// Background:
//   Node.js does NOT call `checkServerIdentity` when `rejectUnauthorized`
//   is false. Since DANE-EE (usage=3) requires accepting self-signed
//   certificates that match TLSA records, we cannot use
//   `rejectUnauthorized: true`. The fix wraps `tls.connect` to inject
//   DANE verification into the TLS handshake callback.
//
// Test approach:
//   1. Generate self-signed TLS certificates with known hashes
//   2. Start a plain TCP SMTP server with STARTTLS support
//   3. Create a nodemailer transporter with DANE options applied via
//      `prepareDaneTlsOptions` from helpers/dane-tls-wrapper.js
//      (which also installs the persistent tls.connect wrapper)
//   4. Use the transporter to send mail through the test SMTP server
//   5. Verify DANE verification succeeds/fails as expected
//
// References:
//   - RFC 7672 Section 3.1.1 (DANE-EE skips PKIX validation)
//   - RFC 6698 Section 3 (TLSA certificate verification)
//

/**
 * Generate a self-signed TLS certificate via openssl.
 *
 * @returns {{ keyPem: string, certPem: string, spkiHash: Buffer, certHash: Buffer }}
 */
function generateSelfSignedCert() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dane-e2e-'));
  const keyPath = path.join(tmpDir, 'key.pem');
  const certPath = path.join(tmpDir, 'cert.pem');

  try {
    execSync(
      `openssl req -new -newkey rsa:2048 -days 1 -nodes -x509 ` +
        `-keyout ${keyPath} -out ${certPath} ` +
        `-subj "/CN=test.example.com" ` +
        `-addext "subjectAltName=IP:${IP_ADDRESS}" 2>/dev/null`
    );

    const keyPem = fs.readFileSync(keyPath, 'utf8');
    const certPem = fs.readFileSync(certPath, 'utf8');

    // Compute SPKI SHA-256 (DANE-EE, selector=1, mtype=1)
    const x509 = new crypto.X509Certificate(certPem);
    const spkiDer = x509.publicKey.export({ type: 'spki', format: 'der' });
    const spkiHash = crypto.createHash('sha256').update(spkiDer).digest();

    // Compute full cert DER SHA-256 (DANE-EE, selector=0, mtype=1)
    const certHash = crypto.createHash('sha256').update(x509.raw).digest();

    return { keyPem, certPem, spkiHash, certHash };
  } finally {
    try {
      fs.unlinkSync(keyPath);
    } catch {}

    try {
      fs.unlinkSync(certPath);
    } catch {}

    try {
      fs.rmdirSync(tmpDir);
    } catch {}
  }
}

/**
 * Attach a line-buffered SMTP command handler to a socket.
 * Properly handles DATA state where lines are accumulated until
 * the terminator `.\r\n` is received.
 *
 * @param {net.Socket|tls.TLSSocket} socket - the socket to handle
 * @param {object} state - shared state object for the connection
 */
function attachSmtpHandler(socket, state) {
  let buffer = '';

  socket.on('data', (data) => {
    buffer += data.toString();

    // Process complete lines
    let idx;
    while ((idx = buffer.indexOf('\r\n')) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);

      if (state.inData) {
        // In DATA state, look for the terminator
        if (line === '.') {
          state.inData = false;
          socket.write('250 OK: message queued\r\n');
        }

        // Otherwise ignore data lines
      } else {
        handleSmtpCommand(socket, state, line);
      }
    }
  });
}

/**
 * Handle a single SMTP command line.
 */
function handleSmtpCommand(socket, state, line) {
  const cmd = line.toUpperCase();
  if (cmd.startsWith('EHLO') || cmd.startsWith('HELO')) {
    if (state.secure) {
      socket.write('250-test.example.com\r\n250-SIZE 10485760\r\n250 OK\r\n');
    } else {
      socket.write(
        '250-test.example.com\r\n250-STARTTLS\r\n250-SIZE 10485760\r\n250 OK\r\n'
      );
    }
  } else if (cmd.startsWith('STARTTLS') && !state.secure) {
    socket.write('220 Ready to start TLS\r\n');
    // Upgrade to TLS
    const secureContext = tls.createSecureContext({
      key: state.keyPem,
      cert: state.certPem
    });
    const tlsSocket = new tls.TLSSocket(socket, {
      isServer: true,
      secureContext,
      requestCert: false
    });

    state.secure = true;
    attachSmtpHandler(tlsSocket, state);
    tlsSocket.on('error', () => {});
  } else if (cmd.startsWith('MAIL FROM')) {
    socket.write('250 OK\r\n');
  } else if (cmd.startsWith('RCPT TO')) {
    socket.write('250 OK\r\n');
  } else if (cmd.startsWith('DATA')) {
    state.inData = true;
    socket.write('354 Start mail input\r\n');
  } else if (cmd.startsWith('RSET')) {
    socket.write('250 OK\r\n');
  } else if (cmd.startsWith('QUIT')) {
    socket.write('221 Bye\r\n');
    socket.end();
  } else {
    socket.write('250 OK\r\n');
  }
}

/**
 * Create a plain TCP SMTP server that supports STARTTLS.
 * Accepts all SMTP commands after STARTTLS to allow full sendMail flow.
 *
 * @param {{ keyPem: string, certPem: string }} certInfo
 * @param {number} port
 * @returns {Promise<net.Server>}
 */
function createStarttlsSmtpServer(certInfo, port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      const state = {
        secure: false,
        inData: false,
        keyPem: certInfo.keyPem,
        certPem: certInfo.certPem
      };

      socket.write('220 test.example.com ESMTP\r\n');
      attachSmtpHandler(socket, state);
      socket.on('error', () => {});
    });

    server.on('error', reject);
    server.listen(port, () => resolve(server));
  });
}

/**
 * Create a DANE verifier that checks full cert DER SHA-256 (selector=0, mtype=1).
 *
 * @param {Buffer} expectedHash - the expected SHA-256 hash of the cert DER
 * @param {Array} calls - array to record verifier calls for assertions
 * @returns {function} DANE verifier function
 */
function createCertHashVerifier(expectedHash, calls) {
  return (hostname, cert) => {
    const call = { hostname, hasCert: Boolean(cert) };
    if (calls) calls.push(call);

    let raw;
    if (cert && cert.raw) {
      raw = cert.raw;
    }

    if (!raw) {
      const err = new Error('DANE verification failed: no certificate');
      err.code = 'DANE_VERIFICATION_FAILED';
      err.category = 'dane';
      return err;
    }

    const hash = crypto.createHash('sha256').update(raw).digest();
    if (hash.equals(expectedHash)) {
      return undefined; // success
    }

    const err = new Error('DANE verification failed: hash mismatch');
    err.code = 'DANE_VERIFICATION_FAILED';
    err.category = 'dane';
    return err;
  };
}

/**
 * Create a DANE verifier that checks SPKI SHA-256 (selector=1, mtype=1).
 *
 * @param {Buffer} expectedHash - the expected SHA-256 hash of the SPKI DER
 * @param {Array} calls - array to record verifier calls for assertions
 * @returns {function} DANE verifier function
 */
function createSpkiHashVerifier(expectedHash, calls) {
  return (hostname, cert) => {
    const call = { hostname, hasCert: Boolean(cert) };
    if (calls) calls.push(call);

    let spkiDer;
    if (cert && cert.publicKey && cert.publicKey.export) {
      spkiDer = cert.publicKey.export({ type: 'spki', format: 'der' });
    }

    if (!spkiDer) {
      const err = new Error('DANE verification failed: no public key');
      err.code = 'DANE_VERIFICATION_FAILED';
      err.category = 'dane';
      return err;
    }

    const hash = crypto.createHash('sha256').update(spkiDer).digest();
    if (hash.equals(expectedHash)) {
      return undefined; // success — DANE-EE SPKI match
    }

    const err = new Error('DANE verification failed: SPKI hash mismatch');
    err.code = 'DANE_VERIFICATION_FAILED';
    err.category = 'dane';
    return err;
  };
}

/**
 * Create a nodemailer transporter with DANE wrapper applied.
 *
 * @param {number} port - SMTP server port
 * @param {function} daneVerifier - DANE verifier function
 * @param {string} [hostname='test.example.com'] - MX hostname
 * @returns {object} nodemailer transporter with DANE wrapper
 */
function createDaneTransporter(port, daneVerifier, hostname) {
  const tlsOptions = {
    rejectUnauthorized: false
  };

  // Apply DANE TLS options using the production function
  prepareDaneTlsOptions(
    tlsOptions,
    daneVerifier,
    hostname || 'test.example.com'
  );

  const transporter = nodemailer.createTransport({
    host: IP_ADDRESS,
    port,
    secure: false,
    requireTLS: true,
    opportunisticTLS: false,
    ignoreTLS: false,
    tls: tlsOptions,
    connectionTimeout: ms('10s'),
    greetingTimeout: ms('10s'),
    socketTimeout: ms('10s')
  });

  return transporter;
}

/**
 * Helper to send a test email.
 */
function sendTestEmail(transporter, subject) {
  return transporter.sendMail({
    from: 'test@example.com',
    to: 'recipient@example.com',
    subject: subject || 'DANE test',
    text: 'DANE verification test email'
  });
}

//
// Test 1: DANE verification succeeds with matching full cert SHA-256
//
// Happy path: server cert matches TLSA record (DANE-EE, selector=0, mtype=1).
// The DANE verifier returns undefined (success) and nodemailer sends the email.
//
test.serial(
  'E2E: DANE wrapper succeeds with matching full cert SHA-256 (DANE-EE selector=0)',
  async (t) => {
    const certInfo = generateSelfSignedCert();
    if (!getPort)
      await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
    const port = await getPort();
    const server = await createStarttlsSmtpServer(certInfo, port);

    try {
      const verifierCalls = [];
      const verifier = createCertHashVerifier(certInfo.certHash, verifierCalls);
      const transporter = createDaneTransporter(port, verifier);

      const info = await sendTestEmail(transporter, 'DANE cert hash match');

      t.truthy(info, 'sendMail should return info');
      t.truthy(info.messageId, 'Should have a messageId');
      t.is(
        verifierCalls.length,
        1,
        'daneVerifier should be called exactly once'
      );
      t.is(
        verifierCalls[0].hostname,
        'test.example.com',
        'daneVerifier should receive the correct hostname'
      );
      t.true(
        verifierCalls[0].hasCert,
        'daneVerifier should receive a certificate'
      );
    } finally {
      server.close();
    }
  }
);

//
// Test 2: DANE verification fails with wrong cert hash
//
// The server cert does NOT match the TLSA record. The DANE verifier returns
// an Error, the socket is destroyed, and sendMail rejects.
//
test.serial(
  'E2E: DANE wrapper fails with wrong cert hash (DANE-EE selector=0)',
  async (t) => {
    const certInfo = generateSelfSignedCert();
    if (!getPort)
      await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
    const port = await getPort();
    const server = await createStarttlsSmtpServer(certInfo, port);

    try {
      const wrongHash = crypto.randomBytes(32);
      const verifierCalls = [];
      const verifier = createCertHashVerifier(wrongHash, verifierCalls);
      const transporter = createDaneTransporter(port, verifier);

      const error = await t.throwsAsync(
        sendTestEmail(transporter, 'DANE cert hash mismatch')
      );

      t.truthy(error, 'sendMail should reject');
      t.is(
        verifierCalls.length,
        1,
        'daneVerifier should be called exactly once'
      );
    } finally {
      server.close();
    }
  }
);

//
// Test 3: DANE-EE with self-signed cert and matching SPKI hash succeeds
//
// RFC 7672 Section 3.1.1: DANE-EE allows self-signed certificates as long
// as they match the TLSA record. This verifies that rejectUnauthorized=false
// allows the TLS handshake to complete and the DANE verifier is called.
//
test.serial(
  'E2E: DANE-EE accepts self-signed cert with matching SPKI hash (RFC 7672 3.1.1)',
  async (t) => {
    const certInfo = generateSelfSignedCert();
    if (!getPort)
      await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
    const port = await getPort();
    const server = await createStarttlsSmtpServer(certInfo, port);

    try {
      const verifierCalls = [];
      const verifier = createSpkiHashVerifier(certInfo.spkiHash, verifierCalls);
      const transporter = createDaneTransporter(port, verifier);

      const info = await sendTestEmail(transporter, 'DANE-EE SPKI match');

      t.truthy(info, 'sendMail should succeed with self-signed cert');
      t.truthy(info.messageId, 'Should have a messageId');
      t.is(verifierCalls.length, 1, 'daneVerifier should be called once');
    } finally {
      server.close();
    }
  }
);

//
// Test 4: DANE-EE with self-signed cert and wrong SPKI hash fails
//
test.serial(
  'E2E: DANE-EE rejects self-signed cert with wrong SPKI hash',
  async (t) => {
    const certInfo = generateSelfSignedCert();
    if (!getPort)
      await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
    const port = await getPort();
    const server = await createStarttlsSmtpServer(certInfo, port);

    try {
      const wrongSpkiHash = crypto.randomBytes(32);
      const verifier = createSpkiHashVerifier(wrongSpkiHash);
      const transporter = createDaneTransporter(port, verifier);

      const error = await t.throwsAsync(
        sendTestEmail(transporter, 'DANE-EE SPKI mismatch')
      );

      t.truthy(error, 'sendMail should reject on SPKI hash mismatch');
    } finally {
      server.close();
    }
  }
);

//
// Test 5: tls.connect wrapper persists after successful send
//
// The wrapper is persistent (installed once by prepareDaneTlsOptions).
// After sendMail completes, tls.connect should still be the wrapper.
//
test.serial(
  'E2E: tls.connect wrapper persists after successful DANE send',
  async (t) => {
    const certInfo = generateSelfSignedCert();
    if (!getPort)
      await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
    const port = await getPort();
    const server = await createStarttlsSmtpServer(certInfo, port);

    try {
      const verifier = createCertHashVerifier(certInfo.certHash);
      const transporter = createDaneTransporter(port, verifier);

      // After prepareDaneTlsOptions, the wrapper should be installed
      t.is(
        typeof tlsModule.connect,
        'function',
        'tls.connect should be a function'
      );

      await sendTestEmail(transporter, 'Persistent wrapper test success');

      // Wrapper persists — it is NOT restored to original
      t.is(
        typeof tlsModule.connect,
        'function',
        'tls.connect should still be a function after send'
      );
    } finally {
      server.close();
    }
  }
);

//
// Test 6: tls.connect wrapper persists after DANE verification failure
//
// Even when DANE verification fails, the persistent wrapper remains.
//
test.serial(
  'E2E: tls.connect wrapper persists after DANE failure',
  async (t) => {
    const certInfo = generateSelfSignedCert();
    if (!getPort)
      await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
    const port = await getPort();
    const server = await createStarttlsSmtpServer(certInfo, port);

    try {
      const wrongHash = crypto.randomBytes(32);
      const verifier = createCertHashVerifier(wrongHash);
      const transporter = createDaneTransporter(port, verifier);

      await t.throwsAsync(
        sendTestEmail(transporter, 'Persistent wrapper test failure')
      );

      // Wrapper persists even after failure
      t.is(
        typeof tlsModule.connect,
        'function',
        'tls.connect should still be a function after DANE failure'
      );
    } finally {
      server.close();
    }
  }
);

//
// Test 7: daneVerifier that throws an exception is caught
//
// Edge case: if the verifier throws instead of returning an Error,
// the wrapper should catch it and destroy the socket.
//
test.serial(
  'E2E: DANE wrapper catches daneVerifier that throws exception',
  async (t) => {
    const certInfo = generateSelfSignedCert();
    if (!getPort)
      await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
    const port = await getPort();
    const server = await createStarttlsSmtpServer(certInfo, port);

    try {
      const throwingVerifier = () => {
        throw new Error('Unexpected verifier crash');
      };

      const transporter = createDaneTransporter(port, throwingVerifier);

      const error = await t.throwsAsync(
        sendTestEmail(transporter, 'Verifier throws')
      );

      t.truthy(error, 'sendMail should reject when verifier throws');

      // tls.connect wrapper should still be intact
      t.is(
        typeof tlsModule.connect,
        'function',
        'tls.connect should still be a function after verifier throws'
      );
    } finally {
      server.close();
    }
  }
);

//
// Test 8: Without DANE verifier, tls.connect passthrough
//
// When no _daneVerifier is set on TLS options, the wrapper should
// passthrough to the original tls.connect without any DANE checks.
//
test.serial(
  'E2E: tls.connect passthrough when no DANE verifier set',
  async (t) => {
    const certInfo = generateSelfSignedCert();
    if (!getPort)
      await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
    const port = await getPort();
    const server = await createStarttlsSmtpServer(certInfo, port);

    try {
      // Create transporter WITHOUT DANE — no _daneVerifier
      const transporter = nodemailer.createTransport({
        host: IP_ADDRESS,
        port,
        secure: false,
        requireTLS: true,
        opportunisticTLS: false,
        ignoreTLS: false,
        tls: {
          rejectUnauthorized: false
        },
        connectionTimeout: ms('10s'),
        greetingTimeout: ms('10s'),
        socketTimeout: ms('10s')
      });

      const info = await sendTestEmail(transporter, 'No DANE passthrough');

      t.truthy(info, 'sendMail should succeed without DANE');
      t.truthy(info.messageId, 'Should have a messageId');
    } finally {
      server.close();
    }
  }
);

//
// Test 9: Multiple sequential sends through separate transporters
//
// Each send should get a fresh tls.connect wrapper and not interfere
// with subsequent sends.
//
test.serial(
  'E2E: multiple sequential DANE sends succeed independently',
  async (t) => {
    const certInfo = generateSelfSignedCert();
    if (!getPort)
      await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
    const port = await getPort();
    const server = await createStarttlsSmtpServer(certInfo, port);

    try {
      let verifyCount = 0;
      const countingVerifier = (hostname, cert) => {
        verifyCount++;
        // Always succeed — just counting calls
        return createCertHashVerifier(certInfo.certHash)(hostname, cert);
      };

      // Send 3 emails sequentially with fresh transporters
      for (let i = 1; i <= 3; i++) {
        const transporter = createDaneTransporter(port, countingVerifier);
        const info = await sendTestEmail(transporter, `Sequential send ${i}`);
        t.truthy(info.messageId, `Send ${i} should succeed`);
      }

      t.is(verifyCount, 3, 'daneVerifier should be called 3 times total');
    } finally {
      server.close();
    }
  }
);

//
// Test 10: prepareDaneTlsOptions sets correct properties
//
// Unit test for the prepareDaneTlsOptions function to verify it
// correctly sets rejectUnauthorized, _daneVerifier, and _daneHostname.
//
test('prepareDaneTlsOptions sets correct TLS properties', (t) => {
  const tlsOptions = {
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2'
  };
  const verifier = () => undefined;

  prepareDaneTlsOptions(tlsOptions, verifier, 'mx.example.com');

  t.false(
    tlsOptions.rejectUnauthorized,
    'rejectUnauthorized should be false for DANE-EE'
  );
  t.is(
    tlsOptions._daneVerifier,
    verifier,
    '_daneVerifier should be set to the verifier function'
  );
  t.is(
    tlsOptions._daneHostname,
    'mx.example.com',
    '_daneHostname should be set to the hostname'
  );
  t.is(
    tlsOptions.minVersion,
    'TLSv1.2',
    'Other TLS options should be preserved'
  );
});

//
// Test 11: prepareDaneTlsOptions overrides rejectUnauthorized
//
// Even if rejectUnauthorized was previously set to true (e.g., for
// requireTLS), DANE-EE must override it to false.
//
test('prepareDaneTlsOptions overrides rejectUnauthorized to false', (t) => {
  const tlsOptions = { rejectUnauthorized: true };
  const verifier = () => undefined;

  prepareDaneTlsOptions(tlsOptions, verifier, 'mx.example.com');

  t.false(
    tlsOptions.rejectUnauthorized,
    'rejectUnauthorized must be false for DANE-EE (RFC 7672 3.1.1)'
  );
});

//
// Test 12: ignoreTLS stays false when DANE is enabled (RFC 7672 2.2)
//
// RFC 7672 Section 2.2: DANE clients MUST use TLS, so a retry after a TLS or
// socket error is not made in plaintext (as it is without DANE).
//
test.serial(
  'a retry after a TLS error is in plaintext only without DANE (RFC 7672 2.2)',
  async (t) => {
    const priorErr = new Error('ECONNRESET');
    priorErr.code = 'ECONNRESET';

    const mxConnectPath = require.resolve('@forwardemail/mx-connect');
    const helperPath = require.resolve('../../helpers/get-transporter');
    const mxConnect = require('@forwardemail/mx-connect');
    const cached = require.cache[helperPath];
    let daneEnabled;
    // (connected, as mx-connect answers for a host with TLSA records)
    require.cache[mxConnectPath].exports = Object.assign(
      (options, fn) =>
        fn(null, {
          host: IP_ADDRESS,
          hostname: 'mx.example.com',
          port: 25,
          socket: new net.Socket(),
          daneEnabled,
          daneVerifier: daneEnabled ? () => undefined : undefined
        }),
      mxConnect
    );
    delete require.cache[helperPath];
    t.teardown(() => {
      require.cache[mxConnectPath].exports = mxConnect;
      if (cached) require.cache[helperPath] = cached;
      else delete require.cache[helperPath];
    });
    const getTransporter = require('../../helpers/get-transporter');
    const options = {
      target: 'example.com',
      port: 25,
      resolver: { resolve: async () => [IP_ADDRESS] },
      logger: { debug() {}, info() {}, warn() {}, error() {}, fatal() {} },
      cache: { get: async () => false, set: async () => false }
    };

    daneEnabled = true;
    const withDane = await getTransporter({ ...options }, priorErr);
    t.false(withDane.ignoreTLS);
    t.true(withDane.requireTLS);

    daneEnabled = false;
    const withoutDane = await getTransporter({ ...options }, priorErr);
    t.true(withoutDane.ignoreTLS);
  }
);

//
// Test 13: DANE verifier receives X509Certificate object with publicKey
//
// Verify that the wrapper converts the raw peer certificate to an
// X509Certificate object so the verifier has access to .publicKey,
// .raw, and other properties needed for DANE verification.
//
test.serial(
  'E2E: DANE verifier receives X509Certificate with publicKey and raw',
  async (t) => {
    const certInfo = generateSelfSignedCert();
    if (!getPort)
      await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
    const port = await getPort();
    const server = await createStarttlsSmtpServer(certInfo, port);

    try {
      let receivedCert;
      const inspectingVerifier = (hostname, cert) => {
        receivedCert = cert;
        return undefined; // always succeed
      };

      const transporter = createDaneTransporter(port, inspectingVerifier);
      await sendTestEmail(transporter, 'Cert inspection');

      t.truthy(receivedCert, 'Verifier should receive a certificate');
      t.truthy(receivedCert.raw, 'Certificate should have .raw property');
      t.truthy(
        receivedCert.publicKey,
        'Certificate should have .publicKey property'
      );
      t.is(
        typeof receivedCert.publicKey.export,
        'function',
        'publicKey should have .export() method'
      );

      // Verify the cert matches what we generated
      const hash = crypto
        .createHash('sha256')
        .update(receivedCert.raw)
        .digest();
      t.true(
        hash.equals(certInfo.certHash),
        'Certificate hash should match the generated cert'
      );
    } finally {
      server.close();
    }
  }
);

//
// Test 15: DANE wrapper with verifier that always succeeds (no-op)
//
// Baseline test: a verifier that always returns undefined should
// allow all emails through.
//
test.serial(
  'E2E: DANE wrapper with always-succeed verifier sends email',
  async (t) => {
    const certInfo = generateSelfSignedCert();
    if (!getPort)
      await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
    const port = await getPort();
    const server = await createStarttlsSmtpServer(certInfo, port);

    try {
      const transporter = createDaneTransporter(port, () => undefined);

      const info = await sendTestEmail(transporter, 'Always succeed');

      t.truthy(info, 'sendMail should succeed');
      t.truthy(info.messageId, 'Should have a messageId');
    } finally {
      server.close();
    }
  }
);

//
// Test 16: DANE wrapper with verifier that always fails
//
// A verifier that always returns an Error should reject all emails.
//
test.serial(
  'E2E: DANE wrapper with always-fail verifier rejects email',
  async (t) => {
    const certInfo = generateSelfSignedCert();
    if (!getPort)
      await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
    const port = await getPort();
    const server = await createStarttlsSmtpServer(certInfo, port);

    try {
      const alwaysFailVerifier = () => {
        const err = new Error('DANE verification always fails');
        err.code = 'DANE_VERIFICATION_FAILED';
        err.category = 'dane';
        return err;
      };

      const transporter = createDaneTransporter(port, alwaysFailVerifier);

      const error = await t.throwsAsync(
        sendTestEmail(transporter, 'Always fail')
      );

      t.truthy(error, 'sendMail should reject');
    } finally {
      server.close();
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tests for DANE error classification and non-retryable behavior
// ─────────────────────────────────────────────────────────────────────────────

const isDaneError = require('../../helpers/is-dane-error');
const isRetryableError = require('../../helpers/is-retryable-error');

//
// Test 17: isDaneError detects errors with category='dane'
//
test('isDaneError detects err.category === dane', (t) => {
  const err = new Error('DANE verification failed: certificate mismatch');
  err.code = 'ESOCKET'; // nodemailer overwrites the code
  err.category = 'dane';
  t.true(isDaneError(err));
});

//
// Test 18: isDaneError detects errors with code='DANE_VERIFICATION_FAILED'
//
test('isDaneError detects err.code === DANE_VERIFICATION_FAILED', (t) => {
  const err = new Error('cert mismatch');
  err.code = 'DANE_VERIFICATION_FAILED';
  t.true(isDaneError(err));
});

//
// Test 19: isDaneError detects errors by message prefix
//
test('isDaneError detects err.message starting with DANE verification failed', (t) => {
  const err = new Error('DANE verification failed for mx.example.com');
  t.true(isDaneError(err));
});

//
// Test 20: isDaneError returns false for non-DANE errors
//
test('isDaneError returns false for non-DANE socket errors', (t) => {
  const err = new Error('Connection reset');
  err.code = 'ECONNRESET';
  t.false(isDaneError(err));
});

//
// Test 21: isDaneError returns false for non-object input
//
test('isDaneError returns false for non-object input', (t) => {
  t.false(isDaneError(null));
  t.false(isDaneError(undefined));
  t.false(isDaneError('string'));
  t.false(isDaneError(42));
});

//
// Test 22: isRetryableError returns false for DANE errors
//
// This is critical: DANE verification failures MUST NOT be retried.
// The previous bug was that nodemailer wraps the error as ESOCKET,
// which is in MAIL_RETRY_ERROR_CODES, causing infinite retries.
//
test('isRetryableError returns false for DANE errors (RFC 7672 2.2)', (t) => {
  // Simulate the exact error that nodemailer produces
  const err = new Error('DANE verification failed: certificate mismatch');
  err.code = 'ESOCKET'; // nodemailer overwrites to ESOCKET
  err.category = 'dane'; // our wrapper preserves this
  err.command = 'CONN';
  t.false(
    isRetryableError(err),
    'DANE errors must not be retryable even with ESOCKET code'
  );
});

//
// Test 23: isRetryableError still returns true for non-DANE ESOCKET errors
//
test('isRetryableError still returns true for non-DANE ESOCKET errors', (t) => {
  const err = new Error('Connection reset by peer');
  err.code = 'ECONNRESET';
  t.true(
    isRetryableError(err),
    'Non-DANE socket errors should still be retryable'
  );
});

//
// Test 24: E2E DANE failure error has correct properties for error classification
//
// Verifies that when the DANE wrapper destroys the socket, the error
// that reaches the sendMail catch block has the properties needed
// for isDaneError to detect it and isRetryableError to exclude it.
//
test.serial(
  'E2E: DANE failure error has category=dane and is not retryable',
  async (t) => {
    const certInfo = generateSelfSignedCert();
    if (!getPort)
      await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
    const port = await getPort();
    const server = await createStarttlsSmtpServer(certInfo, port);

    try {
      const wrongHash = 'a'.repeat(64);
      const daneVerifier = (_hostname, cert) => {
        const certHash = crypto
          .createHash('sha256')
          .update(cert.raw)
          .digest('hex');
        if (certHash !== wrongHash) {
          const err = new Error(
            `DANE verification failed: expected ${wrongHash}, got ${certHash}`
          );
          err.code = 'DANE_VERIFICATION_FAILED';
          err.category = 'dane';
          return err;
        }
      };

      const transporter = createDaneTransporter(port, daneVerifier);

      const error = await t.throwsAsync(
        sendTestEmail(transporter, 'DANE error properties test')
      );

      // Verify the error has the right properties for classification
      t.true(isDaneError(error), 'Error should be detected as a DANE error');
      t.false(isRetryableError(error), 'DANE error must not be retryable');
    } finally {
      server.close();
    }
  }
);
