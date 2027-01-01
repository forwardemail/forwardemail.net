/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const net = require('node:net');
const tls = require('node:tls');
const { Buffer } = require('node:buffer');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const x509 = require('@peculiar/x509');
const { Crypto } = require('@peculiar/webcrypto');

// <https://github.com/simonexmachina/factory-girl/issues/157>
// <https://github.com/thiagomini/factory-girl-ts/issues/34>
const BaseFactory = require('@zainundin/mongoose-factory').default;

const Redis = require('ioredis-mock');
const Web = require('@ladjs/web');
const falso = require('@ngneat/falso');
const ip = require('ip');
const mongoose = require('mongoose');
const ms = require('ms');
const pWaitFor = require('p-wait-for');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { listen } = require('async-listen');
const tsdav = require('tsdav');

const API = require('../api-server');

// eslint-disable-next-line import/no-unassigned-import
require('#config/mongoose');

const _ = require('#helpers/lodash');
const ApiWebSocketHandler = require('#helpers/api-websocket-handler');
const apiConfig = require('#config/api');
const config = require('#config');
const createWebSocketAsPromised = require('#helpers/create-websocket-as-promised');
const { decoder } = require('#helpers/encoder-decoder');
const logger = require('#helpers/logger');
const setupMongooseHelper = require('#helpers/setup-mongoose');
const { useRevocationClient } = require('#helpers/credential-revocation');
const webConfig = require('#config/web');

const { Users, Domains, Payments, Aliases } = require('#models');

const crypto = new Crypto();
x509.cryptoProvider.set(crypto);

//
// setup utilities
//

//
// mongodb-memory-server checks that a random port is free by listening on it
// (on "::"), then starts mongod on 127.0.0.1. On macOS the check passes when
// something already listens on 127.0.0.1 with that port (a local mongod on
// 27017, or another shard's in-memory mongod), and mongod then fails with
// 'Port "..." already in use'. Start again on another port when that happens.
//
async function createMongoMemoryServer(dbName, attempts = 5) {
  for (let attempt = 1; ; attempt++) {
    // a new server each time, so the next port is random again
    const mongod = new MongoMemoryServer({ instance: { dbName } });
    try {
      await mongod.start();
      return mongod;
    } catch (err) {
      // (start() already stopped the process, this removes its data directory)
      await mongod.cleanup({ doCleanup: true, force: true }).catch(() => {});
      if (attempt >= attempts || !/already in use/i.test(err?.message || ''))
        throw err;
      logger.debug(err);
    }
  }
}

exports.setupMongoose = async () => {
  await Promise.all(
    mongoose.connections.map(async (connection) => {
      const index = connection._connectionString.lastIndexOf('/');
      const dbName = connection._connectionString.slice(index + 1);
      const mongod = await createMongoMemoryServer(dbName);
      const uri = mongod.getUri();
      connection._connectionString = uri;
      connection.mongod = mongod;
    })
  );

  await setupMongooseHelper(logger);
};

exports.setupWebServer = async (t) => {
  // (or the Redis of the test's other servers, as in production)
  const client = t.context.webRedis || new Redis({ keyPrefix: randomUUID() });
  client.setMaxListeners(0);
  const web = new Web(
    {
      ..._.defaultsDeep(webConfig(client), t.context.webConfig || {}),
      redis: client
    },
    Users
  );
  t.context._web = web;
  // remove trailing slash from web URL
  t.context.webURL = await listen(web.server, { host: '127.0.0.1', port: 0 });
  t.context.webURL = t.context.webURL.toString().slice(0, -1);
  t.context.web = request.agent(web.server);
};

exports.setupApiServer = async (t) => {
  const keyPrefix = randomUUID();
  const client = new Redis({ keyPrefix });
  client.setMaxListeners(0);
  // ioredis-mock's TIME joins the wall-clock second with an unrelated
  // sub-second value, so it is not monotonic; answer like Redis does
  client.time = async () => {
    const now = Math.floor((performance.timeOrigin + performance.now()) * 1000);
    return [String(Math.floor(now / 1e6)), String(now % 1e6)];
  };

  t.context.client = client;

  const subscriber = new Redis({ keyPrefix });
  subscriber.setMaxListeners(0);
  t.context.subscriber = subscriber;

  const SQLite = require('../sqlite-server');
  const sqlite = new SQLite({ client, subscriber });
  await sqlite.listen(0);
  const { port: sqlitePort } = sqlite.server.address();
  t.context.sqlite = sqlite;
  const wsp = createWebSocketAsPromised({
    port: sqlitePort
  });
  t.context.wsp = wsp;
  const api = new API(
    {
      ...apiConfig,
      client,
      // TODO: pass subscriber?
      wsp,
      resolver: sqlite.resolver
    },
    Users
  );
  // remove trailing slash from API URL
  t.context.apiURL = await listen(api.server, { host: '127.0.0.1', port: 0 });
  t.context.apiURL = t.context.apiURL.toString().slice(0, -1);
  t.context.api = request.agent(api.server);
  t.context._api = api;
  t.context.resolver = sqlite.resolver;

  // credential changes saved by the models revoke through this client
  useRevocationClient(client);

  // Set up WebSocket handler on the API server
  const wsHandler = new ApiWebSocketHandler({
    server: api.server,
    instance: api,
    client,
    resolver: sqlite.resolver
  });
  t.context.wsHandler = wsHandler;
};

//
// Record the realtime notifications (WebSocket and push) published for an
// alias through this Redis client, in the order they were sent
//
exports.captureNotifications = (client, aliasId) => {
  const events = [];
  const { publishBuffer } = client;
  client.publishBuffer = function (channel, message, ...args) {
    if (channel === config.WS_REDIS_CHANNEL_NAME) {
      const decoded = decoder.unpack(message);
      if (decoded?.aliasId === String(aliasId)) events.push(decoded.payload);
    }

    return publishBuffer.call(this, channel, message, ...args);
  };

  return {
    events,
    of: (event) => events.filter((e) => e.event === event),
    stop() {
      client.publishBuffer = publishBuffer;
    }
  };
};

//
// The "[SPAM_SCANNER]" lines written to the console during a test (see
// `helpers/spam-scanner`), which are kept out of the test output; other lines
// are written as usual
//
// (not the stats lines, see `captureSpamScannerStats`)
exports.captureSpamScannerLog = (t) => {
  const lines = [];
  const { log } = console;
  console.log = (...args) => {
    if (
      typeof args[0] === 'string' &&
      args[0].startsWith('[SPAM_SCANNER]') &&
      !args[0].startsWith('[SPAM_SCANNER] stats ')
    )
      lines.push(args.join(' '));
    else log(...args);
  };

  t.teardown(() => {
    console.log = log;
  });
  return lines;
};

// the warnings and errors Spam Scanner writes to the console, as [message,
// fields, level] ("warn" with console.warn, "error" with console.error)
exports.captureSpamScannerWarnings = (t) => {
  const warnings = [];
  const original = { warn: console.warn, error: console.error };
  for (const level of ['warn', 'error'])
    console[level] = (...args) => {
      if (typeof args[0] === 'string' && args[0].startsWith('[SPAM_SCANNER] '))
        warnings.push([
          args[0].slice('[SPAM_SCANNER] '.length),
          typeof args[1] === 'string' ? JSON.parse(args[1]) : {},
          level
        ]);
      else original[level](...args);
    };

  t.teardown(() => {
    console.warn = original.warn;
    console.error = original.error;
  });
  return warnings;
};

// the "[SPAM_SCANNER] stats" lines written, as their fields
exports.captureSpamScannerStats = (t) => {
  const lines = [];
  const { log } = console;
  console.log = (...args) => {
    if (
      typeof args[0] === 'string' &&
      args[0].startsWith('[SPAM_SCANNER] stats ')
    )
      lines.push(JSON.parse(args[0].slice('[SPAM_SCANNER] stats '.length)));
    else log(...args);
  };

  t.teardown(() => {
    console.log = log;
  });
  return lines;
};

//
// The requests that lines were logged for during a test, each as the request
// logger (Cabin) described it for its line (for one test of a file at a time)
//
exports.captureRequestLog = (t) => {
  const requests = [];
  const original = {};
  for (const level of ['debug', 'info', 'warn', 'error']) {
    original[level] = logger[level];
    logger[level] = (...args) => {
      if (args[1]?.request) requests.push(args[1].request);
      return original[level](...args);
    };
  }

  t.teardown(() => Object.assign(logger, original));
  return requests;
};

//
// What a server says over a socket: `write` sends bytes, `until(re)` waits
// for the accumulated server output to match, `closed` resolves on
// disconnect.
//
function conversation(socket) {
  const connection = {
    socket,
    output: '',
    closed: new Promise((resolve) => {
      socket.once('close', resolve);
    }),
    write(data) {
      socket.write(data);
    },
    async until(re, timeout = ms('10s')) {
      try {
        await pWaitFor(() => re.test(connection.output), { timeout });
      } catch (err) {
        err.message += ` waiting for ${re} in ${JSON.stringify(
          connection.output.slice(-500)
        )}`;
        throw err;
      }
    }
  };
  socket.on('data', (chunk) => {
    connection.output += chunk.toString('binary');
  });
  socket.on('error', () => {});
  return connection;
}

// a raw connection to a mail server (`options` as `net.connect` takes them),
// once it has sent its greeting
exports.connectRaw = async (t, options, greeting) => {
  const connection = conversation(net.connect(options));
  t.teardown(() => connection.socket.destroy());
  await connection.until(greeting);
  return connection;
};

// the TLS session of such a connection after its STARTTLS (or STLS), or none
// when there is no handshake (over `socket`, when what the connection reads
// has to be told apart first)
exports.startTLS = async (connection, socket = connection.socket) => {
  const session = conversation(
    tls.connect({ socket, rejectUnauthorized: false })
  );
  const isSecure = await Promise.race([
    new Promise((resolve) => {
      session.socket.once('secureConnect', () => resolve(true));
    }),
    connection.closed.then(() => false),
    delay(ms('5s'), false)
  ]);
  return isSecure ? session : null;
};

exports.setupRedisClient = async (t) => {
  const keyPrefix = randomUUID();
  const client = new Redis({ keyPrefix });
  client.setMaxListeners(0);
  t.context.client = client;

  const subscriber = new Redis({ keyPrefix });
  subscriber.setMaxListeners(0);
  subscriber.channels.setMaxListeners(0);
  t.context.subscriber = subscriber;
};

exports.loginUser = async (t) => {
  const { web, user, password } = t.context;

  await web.post('/en/login').send({
    email: user.email,
    password
  });
};

//
// teardown utilities
//
exports.teardownMongoose = async () => {
  //
  // (forced: a connection closed normally can wait for good once a CalDAV or
  // CardDAV request has counted its bandwidth with a Lua script on
  // ioredis-mock, so the test worker never exits and the run times out)
  //
  await Promise.all(
    mongoose.connections.map((connection) => connection.close(true))
  );
  await Promise.all(
    mongoose.connections.map((connection) =>
      connection?.mongod?.stop === 'function' ? connection.mongod.stop() : ''
    )
  );
};

class UserFactory extends BaseFactory {
  constructor() {
    super(Users);
  }

  async definition() {
    //
    // (a random name and number alone come up twice now and then among the
    // users of one test file, and the second one is refused as registered
    // already, which failed whichever test made it)
    //
    return {
      email: `${randomUUID().slice(0, 8)}.${falso.randEmail({
        provider: 'example',
        suffic: 'com'
      })}`,
      password: falso.randPassword()
    };
  }
}

exports.UserFactory = UserFactory;

class DomainFactory extends BaseFactory {
  constructor() {
    super(Domains);
  }

  async definition() {
    return {
      // Never create a test domain from the public DNS namespace. MX tests
      // may forward to a factory-generated recipient and must not reach an
      // unrelated live host when a fixture lacks a local DNS override.
      // `example.com` is reserved for documentation and is accepted by the
      // application's domain denylist unlike reserved testing TLDs.
      name: `test-${randomUUID()}.example.com`
    };
  }
}

exports.DomainFactory = DomainFactory;

class PaymentFactory extends BaseFactory {
  constructor() {
    super(Payments);
  }

  async definition() {
    return {};
  }
}

exports.PaymentFactory = PaymentFactory;

class AliasFactory extends BaseFactory {
  constructor() {
    super(Aliases);
  }

  async definition() {
    return {
      // (a first name alone is given to two aliases of one domain now and
      //  then, and the second is refused as "Alias already exists")
      name: `${falso.randFirstName()}-${randomUUID().slice(0, 8)}`
    };
  }
}

exports.AliasFactory = AliasFactory;

exports.setupFactories = (t) => {
  t.context.userFactory = new UserFactory();
  t.context.domainFactory = new DomainFactory();
  t.context.paymentFactory = new PaymentFactory();
  t.context.aliasFactory = new AliasFactory();
};

exports.teardownApiServer = async (t) => {
  // close API WebSocket handler
  if (t.context.wsHandler) {
    try {
      await t.context.wsHandler.close();
    } catch (err) {
      logger.debug(err);
    }
  }

  // close websocket connection
  if (t.context.wsp) {
    try {
      await t.context.wsp.close();
    } catch (err) {
      logger.debug(err);
    }
  }

  // close sqlite server
  if (t.context.sqlite) {
    try {
      await t.context.sqlite.close();
    } catch (err) {
      logger.debug(err);
    }
  }

  // close API server
  if (t.context._api && t.context._api.server) {
    try {
      // (Node.js 18 waits for keep-alive and upgraded sockets to close)
      t.context._api.server.closeAllConnections();
      await new Promise((resolve, reject) => {
        t.context._api.server.close((err) => {
          if (err) return reject(err);
          resolve();
        });
      });
    } catch (err) {
      logger.debug(err);
    }
  }

  // disconnect redis clients
  if (t.context.client) {
    try {
      t.context.client.disconnect();
    } catch (err) {
      logger.debug(err);
    }
  }

  if (t.context.subscriber) {
    try {
      t.context.subscriber.disconnect();
    } catch (err) {
      logger.debug(err);
    }
  }
};

exports.teardownWebServer = async (t) => {
  // close web server
  if (t.context._web && t.context._web.server) {
    try {
      await new Promise((resolve, reject) => {
        t.context._web.server.close((err) => {
          if (err) return reject(err);
          resolve();
        });
      });
    } catch (err) {
      logger.debug(err);
    }
  }
};

async function generateSmtpKeys() {
  // 2. Generate RSA Key Pair
  const alg = {
    name: 'RSASSA-PKCS1-v1_5',
    hash: 'SHA-256',
    publicExponent: new Uint8Array([1, 0, 1]),
    modulusLength: 2048
  };
  const keys = await crypto.subtle.generateKey(alg, true, ['sign', 'verify']);

  // 3. Create the Self-Signed Certificate
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: '01',
    name: 'CN=localhost', // Match your SMTP server domain
    notBefore: new Date(),
    notAfter: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000), // 1 year
    signingAlgorithm: alg,
    keys,
    extensions: [
      new x509.BasicConstraintsExtension(false, true), // Not a CA
      new x509.KeyUsagesExtension(
        // eslint-disable-next-line no-bitwise
        x509.KeyUsageFlags.digitalSignature |
          x509.KeyUsageFlags.keyEncipherment,
        true
      )
    ]
  });

  // 4. Export to PEM strings for smtp-server
  const certPem = cert.toString('pem');

  // Exporting private key requires pkcs8 format
  const privateKeyBuffer = await crypto.subtle.exportKey(
    'pkcs8',
    keys.privateKey
  );
  const keyPem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(privateKeyBuffer)
    .toString('base64')
    .match(/.{1,64}/g)
    .join('\n')}\n-----END PRIVATE KEY-----`;

  return { key: keyPem, cert: certPem };
}

exports.generateSmtpKeys = generateSmtpKeys;

//
// tsdav's `createAccount` runs DAV account discovery as a chain of PROPFIND
// requests (service discovery, then the principal URL, then the home set) and
// does not retry any of them. When the full suite runs its shards in parallel,
// a single one of those requests can transiently fail under the load, and
// tsdav then throws `cannot find homeUrl` from a test's `beforeEach` (the
// failure only ever appears under that contention, never in isolation).
//
// Discovery is read-only and idempotent, so this wraps `createAccount` to
// retry it a few times with exponential backoff. Tests use this via
// `require('../utils').tsdav` in place of a direct `require('tsdav')`.
//
async function createAccountWithRetry(options, attempts = 6) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await tsdav.createAccount(options);
    } catch (err) {
      lastError = err;
      if (attempt === attempts) break;

      await delay(Math.min(2000, 200 * 2 ** (attempt - 1)));
    }
  }

  throw lastError;
}

exports.tsdav = { ...tsdav, createAccount: createAccountWithRetry };

// Another address of this machine, for a second mail server on the same port as
// one at `ip.address()` (macOS has 127.0.0.1 alone, not all of 127.0.0.0/8)
exports.OTHER_IP_ADDRESS =
  ip.address() === '127.0.0.1' ? '127.0.0.2' : '127.0.0.1';

// Rendered pages embed rev-hashed asset filenames (e.g.
// favicon-32x32-e8ecadcbfb.png) and their subresource-integrity hashes, both a
// product of the local `gulp build` that differ between build environments
// (image optimisers are not byte-identical across machines). Snapshotting them
// verbatim ties the snapshot to one exact build, so a fresh checkout fails the
// local-only (`if (!isCI)`) page snapshots with no source change. Neutralise
// those hashes before snapshotting so the snapshot captures page structure, not
// build noise.
exports.normalizeBuildHashes = (html) =>
  html
    .replace(
      /-[\da-f]{10}(\.(?:png|svg|jpe?g|ico|webp|css|js|woff2?|mp4|webm|vtt))/g,
      '-HASH$1'
    )
    .replace(/(integrity="sha\d{3}-)[^"]+"/g, '$1HASH"')
    // (the footer's copyright year, which failed every page snapshot on
    // the first of January)
    .replace(/(&copy; )\d{4}/g, '$1YEAR');
