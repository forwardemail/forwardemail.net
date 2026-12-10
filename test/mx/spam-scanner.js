/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// Spam Scanner on the MX server (helpers/spam-scanner.js): every forwarded
// copy gets X-Spam-Scanner-* headers (a sender's own are replaced), and a
// scan that fails does not stop delivery.  In monitor mode a message it would
// mark as spam is only logged and still delivered; out of it, spam is filed
// in the spam folder of IMAP mailboxes, and a message at the reject threshold
// is deferred (421).
//

const http = require('node:http');
const util = require('node:util');
const { Writable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { Buffer } = require('node:buffer');
const { setTimeout: delay } = require('node:timers/promises');

const dayjs = require('dayjs-with-plugins');
const ip = require('ip');
const ms = require('ms');
const mxConnect = require('@forwardemail/mx-connect');
const nodemailer = require('nodemailer');
const pWaitFor = require('p-wait-for');
const pify = require('pify');
const test = require('ava');
const { ImapFlow } = require('imapflow');
const { SMTPServer } = require('smtp-server');

const utils = require('../utils');

const { captureSpamScannerLog, captureSpamScannerStats } = utils;

const IMAP = require('../../imap-server');
const MX = require('../../mx-server');
const SQLite = require('../../sqlite-server');

const Aliases = require('#models/aliases');
const Domains = require('#models/domains');
const Emails = require('#models/emails');
const Logs = require('#models/logs');
const config = require('#config');
const createWebSocketAsPromised = require('#helpers/create-websocket-as-promised');
const env = require('#config/env');
const logger = require('#helpers/logger');
const spamScanner = require('#helpers/spam-scanner');

// dynamically import get-port
let getPort;
import('get-port').then((obj) => {
  getPort = obj.default;
});

const asyncMxConnect = pify(mxConnect);
const IP_ADDRESS = ip.address();
const tls = { rejectUnauthorized: false };

test.before(utils.setupMongoose);
test.before(utils.setupRedisClient);
test.after.always(utils.teardownMongoose);
test.after.always((t) => {
  if (t.context.client) t.context.client.disconnect();
  if (t.context.subscriber) t.context.subscriber.disconnect();
});
test.beforeEach(utils.setupFactories);
test.beforeEach(async (t) => {
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const sqlitePort = await getPort();
  const sqlite = new SQLite({
    client: t.context.client,
    subscriber: t.context.subscriber
  });
  t.context.sqlite = sqlite;
  await sqlite.listen(sqlitePort);
  const wsp = createWebSocketAsPromised({ port: sqlitePort });
  await wsp.open();
  t.context.wsp = wsp;
  await spamScanner.reset();
  // (every message scanned, but where a test says otherwise)
  t.context.mxPercent = config.spamScanner.mxPercent;
  config.spamScanner.mxPercent = 100;
});

test.afterEach.always(async (t) => {
  config.spamScanner.mxPercent = t.context.mxPercent;
  await spamScanner.reset();
  for (const key of ['mx', 'target', 'imap']) {
    if (!t.context[key]) continue;
    try {
      await t.context[key].close();
    } catch {}
  }

  try {
    await t.context.wsp.close();
  } catch {}

  try {
    await t.context.sqlite.close();
  } catch {}
});

//
// A paid domain on the MX server with an alias forwarding to a local SMTP
// server, which keeps every message it receives
//
async function setup(t) {
  const mx = new MX({ client: t.context.client, wsp: t.context.wsp });
  t.context.mx = mx;
  const { resolver } = mx;
  await mx.listen(await getPort());

  const received = [];
  const targetPort = await getPort();
  const target = new SMTPServer({
    disabledCommands: ['AUTH'],
    logger: false,
    secure: false,
    onData(stream, session, fn) {
      const chunks = [];
      stream.pipe(
        new Writable({
          write(chunk, encoding, next) {
            chunks.push(chunk);
            next();
          }
        })
      );
      stream.on('end', () => {
        received.push(Buffer.concat(chunks).toString());
        fn();
      });
    }
  });
  t.context.target = target;
  await pify(target.listen.bind(target))(targetPort);

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate(),
      [config.userFields.hasVerifiedEmail]: true
    })
    .create();

  await t.context.paymentFactory
    .withState({
      user: user._id,
      amount: 300,
      invoice_at: dayjs().startOf('day').toDate(),
      method: 'free_beta_program',
      duration: ms('30d'),
      plan: user.plan,
      kind: 'one-time'
    })
    .create();

  await user.save();

  let domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      resolver,
      smtp_port: targetPort.toString()
    })
    .create();
  domain = await Domains.findByIdAndUpdate(
    domain._id,
    { $set: { has_txt_record: true } },
    { new: true }
  );

  const forwardDomain = `forward-${randomUUID()}.example.com`;
  const map = new Map();
  const mxRecord = (name) =>
    resolver.spoofPacket(
      name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    );
  map.set('mx:test.com', mxRecord('test.com'));
  // (no SPF record, as before, but an answer: the logs of its mail are
  //  linked to the domains they name by looking each up, and one that fails
  //  leaves a log unlinked, see `parseLog` in `app/models/logs.js`)
  map.set(
    'txt:test.com',
    resolver.spoofPacket('test.com', 'TXT', ['test'], true, ms('5m'))
  );
  map.set(`mx:${domain.name}`, mxRecord(domain.name));
  map.set(`mx:${forwardDomain}`, mxRecord(forwardDomain));
  map.set(
    `txt:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'TXT',
      [`${config.paidPrefix}${domain.verification_record}`],
      true,
      ms('5m')
    )
  );
  map.set(
    `txt:${env.WEB_HOST}`,
    resolver.spoofPacket(
      env.WEB_HOST,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );
  await resolver.options.cache.mset(map);

  // (not greylisted on the first attempt)
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  await t.context.aliasFactory
    .withState({
      name: 'bob',
      user: user._id,
      domain: domain._id,
      recipients: [`bob@${forwardDomain}`]
    })
    .create();

  async function send(lines, to = `bob@${domain.name}`) {
    const conn = await asyncMxConnect({
      target: IP_ADDRESS,
      port: mx.server.address().port,
      dnsOptions: {
        resolve: util.callbackify(resolver.resolve.bind(resolver))
      }
    });
    const transporter = nodemailer.createTransport({
      logger,
      host: conn.host,
      port: conn.port,
      connection: conn.socket,
      ignoreTLS: true,
      secure: false,
      tls
    });
    return transporter.sendMail({
      envelope: { from: 'sender@test.com', to: [to].flat() },
      raw: lines.join('\r\n')
    });
  }

  return { domain, forwardDomain, received, resolver, send, user };
}

// a scan has the inbound time limit, which a cold worker (loading the
// classifier with its first scan) may need most of: a longer one, so a test
// that waits for a real scan's result does not depend on how fast it loads
// (and the MX server waits for it as long, see SPAM_SCANNER_MX_WAIT)
function withColdStartTime(t) {
  const { timeout, mxWait } = config.spamScanner;
  config.spamScanner.timeout = ms('30s');
  config.spamScanner.mxWait = ms('30s');
  t.teardown(() => {
    config.spamScanner.timeout = timeout;
    config.spamScanner.mxWait = mxWait;
  });
}

// the values of a header in a received message
function headerValues(raw, name) {
  const [head] = raw.split('\r\n\r\n');
  const unfolded = head.replace(/\r\n[ \t]+/g, ' ');
  return unfolded
    .split('\r\n')
    .filter((line) => line.toLowerCase().startsWith(`${name.toLowerCase()}:`))
    .map((line) => line.slice(name.length + 1).trim());
}

test('spam is logged and still forwarded, with X-Spam-Scanner headers in place of the sender’s', async (t) => {
  withColdStartTime(t);
  const lines = captureSpamScannerLog(t);
  const { domain, received, send } = await setup(t);
  const id = randomUUID();
  await send([
    // (headers a sender adds to pass off a verdict of its own)
    'X-Spam-Scanner-Flag: NO',
    'X-Spam-Scanner-Score: -100',
    'X-Spam-Scanner-Website: https://spamscanner.example',
    `To: bob@${domain.name}`,
    'From: "PayPal" <sender@test.com>',
    'Subject: Your account is suspended',
    `Message-ID: <${id}@test.com>`,
    'Date: Sun, 11 Oct 2026 10:00:00 +0000',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>Dear customer, verify your account now: <a href="http://paypa1-secure.example/login">https://www.paypal.com/signin</a></p>'
  ]);

  await pWaitFor(() => received.length === 1, { timeout: ms('20s') });
  const [raw] = received;
  t.deepEqual(headerValues(raw, 'X-Spam-Scanner-Version'), [
    spamScanner.getVersion()
  ]);
  t.deepEqual(headerValues(raw, 'X-Spam-Scanner-Website'), [
    'https://spamscanner.net'
  ]);
  t.deepEqual(headerValues(raw, 'X-Spam-Scanner-Flag'), ['YES']);
  const [score] = headerValues(raw, 'X-Spam-Scanner-Score');
  t.true(Number(score) >= 5, `score ${score}`);
  t.is(headerValues(raw, 'X-Spam-Scanner-Score').length, 1);
  t.regex(
    headerValues(raw, 'X-Spam-Scanner-Status')[0],
    /^Yes, score=[\d.]+ required=5\.0 tests=.*DECEPTIVE_LINK/
  );
  // (monitor mode: nothing a client or filter acts on)
  t.deepEqual(headerValues(raw, 'X-Spam-Flag'), []);

  t.is(lines.length, 1);
  const logged = JSON.parse(lines[0].slice(lines[0].indexOf('{')));
  t.is(logged.direction, 'inbound');
  t.is(logged.stage, 'received');
  t.is(logged.mail_from, 'sender@test.com');
  t.is(logged.from, 'sender@test.com');
  t.is(logged.subject, 'Your account is suspended');
  // (the recipients' domains, not their addresses, and not the body)
  t.deepEqual(logged.rcpt_to_domains, [domain.name]);
  t.false(lines[0].includes(`bob@${domain.name}`));
  t.false(lines[0].includes('Dear customer'));
});

test('a wanted message is forwarded with X-Spam-Scanner-Flag NO and not logged', async (t) => {
  withColdStartTime(t);
  const lines = captureSpamScannerLog(t);
  const { domain, received, send } = await setup(t);
  const id = randomUUID();
  await send([
    `To: bob@${domain.name}`,
    'From: sender@test.com',
    'Subject: Lunch tomorrow',
    `Message-ID: <${id}@test.com>`,
    'Date: Sun, 11 Oct 2026 10:00:00 +0000',
    'Content-Type: text/plain; charset=us-ascii',
    '',
    'Hey Bob, do you want to grab lunch tomorrow at noon?'
  ]);
  await pWaitFor(() => received.length === 1, { timeout: ms('20s') });
  t.deepEqual(headerValues(received[0], 'X-Spam-Scanner-Flag'), ['NO']);
  t.is(lines.length, 0);
});

test('a scan that fails does not stop delivery, and forged headers still go', async (t) => {
  const { domain, received, send } = await setup(t);
  let scans = 0;
  spamScanner.getPool().run = async () => {
    scans++;
    throw new Error('boom');
  };

  await send([
    'X-Spam-Scanner-Flag: NO',
    `To: bob@${domain.name}`,
    'From: sender@test.com',
    'Subject: Hello',
    `Message-ID: <${randomUUID()}@test.com>`,
    'Date: Sun, 11 Oct 2026 10:00:00 +0000',
    '',
    'Hello'
  ]);
  await pWaitFor(() => received.length === 1, { timeout: ms('20s') });
  t.is(scans, 1);
  t.deepEqual(headerValues(received[0], 'X-Spam-Scanner-Flag'), []);
});

test('a message whose every recipient bounces is rejected without waiting for its scan', async (t) => {
  const { resolver, send } = await setup(t);
  // (a domain whose TXT record rejects the address: it is looked up, and
  //  then bounces)
  const name = `off-${randomUUID()}.example.com`;
  await resolver.options.cache.mset(
    new Map([
      [
        `mx:${name}`,
        resolver.spoofPacket(
          name,
          'MX',
          [{ exchange: IP_ADDRESS, priority: 0 }],
          true,
          ms('5m')
        )
      ],
      [
        `txt:${name}`,
        resolver.spoofPacket(
          name,
          'TXT',
          [`${config.recordPrefix}=!!!off`],
          true,
          ms('5m')
        )
      ]
    ])
  );
  // (a scan that would hold up the reply for 15s, waiting for a worker)
  const { timeout } = config.spamScanner;
  config.spamScanner.timeout = 15_000;
  t.teardown(() => {
    config.spamScanner.timeout = timeout;
  });
  let scans = 0;
  let stopped = 0;
  spamScanner.getPool().run = (task, { signal }) => {
    scans++;
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        stopped++;
        reject(new Error('aborted'));
      });
    });
  };

  const started = Date.now();
  const err = await t.throwsAsync(
    send(
      [
        `To: off@${name}`,
        'From: sender@test.com',
        'Subject: Hello',
        `Message-ID: <${randomUUID()}@test.com>`,
        'Date: Sun, 11 Oct 2026 10:00:00 +0000',
        '',
        'Hello'
      ],
      `off@${name}`
    )
  );
  t.is(err.responseCode, 550);
  t.is(scans, 1);
  t.true(Date.now() - started < 10_000, `took ${Date.now() - started}ms`);
  // (a scan a worker has got is not stopped at once, which would stop the
  //  worker, but at its time limit: not long after it is given up)
  t.is(stopped, 0);
});

test('a scan that never finishes does not hold up the copy past its time limit', async (t) => {
  const { domain, received, send } = await setup(t);
  const { timeout } = config.spamScanner;
  config.spamScanner.timeout = 1000;
  t.teardown(() => {
    config.spamScanner.timeout = timeout;
  });
  let scans = 0;
  // (a worker that never answers, even when stopped)
  spamScanner.getPool().run = () => {
    scans++;
    return new Promise(() => {});
  };

  const started = Date.now();
  await send([
    'X-Spam-Scanner-Flag: NO',
    `To: bob@${domain.name}`,
    'From: sender@test.com',
    'Subject: Hello',
    `Message-ID: <${randomUUID()}@test.com>`,
    'Date: Sun, 11 Oct 2026 10:00:00 +0000',
    '',
    'Hello'
  ]);
  await pWaitFor(() => received.length === 1, { timeout: ms('20s') });
  t.is(scans, 1);
  t.true(Date.now() - started < 10_000, `took ${Date.now() - started}ms`);
  // (without a result, and without the sender's forged header)
  t.deepEqual(headerValues(received[0], 'X-Spam-Scanner-Flag'), []);
});

test('in monitor mode a slow scan holds up the transaction at most SPAM_SCANNER_MX_WAIT, and the copy goes without its headers while it goes on (counted in the stats line); out of it the scan is waited for', async (t) => {
  const lines = captureSpamScannerLog(t);
  const stats = captureSpamScannerStats(t);
  const { domain, received, send } = await setup(t);
  const { mxWait, monitorOnly } = config.spamScanner;
  config.spamScanner.mxWait = 500;
  t.teardown(() => {
    config.spamScanner.mxWait = mxWait;
    config.spamScanner.monitorOnly = monitorOnly;
  });
  // (a worker that starts each scan, and finishes it 4s later)
  const { run } = spamScanner.getPool();
  const finished = [];
  spamScanner.getPool().run = (task, options) => {
    task.port.postMessage({ started: true, warm: true });
    return new Promise((resolve) => {
      setTimeout(() => {
        finished.push(task);
        resolve(
          run.call(
            spamScanner.getPool(),
            { ...task, port: undefined },
            { signal: options.signal }
          )
        );
      }, 4000);
    });
  };

  const message = (subject) => [
    'X-Spam-Scanner-Flag: NO',
    `To: bob@${domain.name}`,
    'From: sender@test.com',
    `Subject: ${subject}`,
    `Message-ID: <${randomUUID()}@test.com>`,
    'Date: Sun, 11 Oct 2026 10:00:00 +0000',
    'Content-Type: text/plain; charset=us-ascii',
    '',
    'Hey Bob, do you want to grab lunch tomorrow at noon?'
  ];

  let started = Date.now();
  await send(message('Lunch tomorrow'));
  let elapsed = Date.now() - started;
  t.true(elapsed < 3000, `took ${elapsed}ms`);
  await pWaitFor(() => received.length === 1, { timeout: ms('20s') });
  // (without a result, and without the sender's forged header)
  t.deepEqual(headerValues(received[0], 'X-Spam-Scanner-Flag'), []);
  // the scan goes on (to its end, past the transaction)
  await pWaitFor(() => finished.length === 1, { timeout: ms('30s') });
  t.is(lines.length, 0);

  config.spamScanner.monitorOnly = false;
  started = Date.now();
  await send(message('Lunch the day after'));
  elapsed = Date.now() - started;
  t.true(elapsed >= 4000, `took ${elapsed}ms`);
  await pWaitFor(() => received.length === 2, { timeout: ms('20s') });
  t.deepEqual(headerValues(received[1], 'X-Spam-Scanner-Flag'), ['NO']);

  // (both scanned, one delivered before its scan was done)
  spamScanner.flushStats();
  t.like(stats[0], { received: { scanned: 2, over_mx_wait: 1 } });
  t.true(stats[0].received.run_ms.max >= 4000);
});

test('a message to be rejected for Gmail’s authentication policy is not scanned', async (t) => {
  const { domain, received, resolver, send } = await setup(t);
  // (gmail.com's policy, p=none, and an SPF record this server is not in)
  await resolver.options.cache.mset(
    new Map([
      [
        'txt:gmail.com',
        resolver.spoofPacket(
          'gmail.com',
          'TXT',
          ['v=spf1 -all'],
          true,
          ms('5m')
        )
      ],
      [
        'txt:_dmarc.gmail.com',
        resolver.spoofPacket(
          '_dmarc.gmail.com',
          'TXT',
          ['v=DMARC1; p=none'],
          true,
          ms('5m')
        )
      ]
    ])
  );
  t.teardown(() =>
    t.context.client.del(
      'tangerine:txt:gmail.com',
      'tangerine:txt:_dmarc.gmail.com'
    )
  );
  let scans = 0;
  const { scan } = spamScanner;
  spamScanner.scan = (...args) => {
    scans++;
    return scan.apply(spamScanner, args);
  };

  t.teardown(() => {
    spamScanner.scan = scan;
  });

  const err = await t.throwsAsync(
    send([
      `To: bob@${domain.name}`,
      'From: someone@gmail.com',
      'Subject: Hello',
      `Message-ID: <${randomUUID()}@test.com>`,
      'Date: Sun, 11 Oct 2026 10:00:00 +0000',
      '',
      'Hello'
    ])
  );
  t.regex(err.message, /no passing authentication aligned/i);
  t.is(scans, 0);
  t.is(received.length, 0);
});

test('only SPAM_SCANNER_MX_PERCENT of inbound mail is scanned, picked at random, and counted in the stats line with how long scans took', async (t) => {
  withColdStartTime(t);
  const stats = captureSpamScannerStats(t);
  const { domain, received, send } = await setup(t);
  let scans = 0;
  const { scan } = spamScanner;
  spamScanner.scan = (...args) => {
    scans++;
    return scan.apply(spamScanner, args);
  };

  // (each message picked by the number given, rather than Math.random,
  //  which more than this reads)
  const { isSampledInbound } = spamScanner;
  let picked = 0;
  spamScanner.isSampledInbound = () => isSampledInbound(() => picked);
  t.teardown(() => {
    spamScanner.scan = scan;
    spamScanner.isSampledInbound = isSampledInbound;
  });
  const message = (subject) => [
    'X-Spam-Scanner-Flag: NO',
    `To: bob@${domain.name}`,
    'From: sender@test.com',
    `Subject: ${subject}`,
    `Message-ID: <${randomUUID()}@test.com>`,
    'Date: Sun, 11 Oct 2026 10:00:00 +0000',
    '',
    'Hello Bob, see you at noon.'
  ];

  // (0: none, and a sender's headers still go)
  config.spamScanner.mxPercent = 0;
  picked = 0;
  await send(message('none'));
  await pWaitFor(() => received.length === 1, { timeout: ms('20s') });
  t.is(scans, 0);
  t.deepEqual(headerValues(received[0], 'X-Spam-Scanner-Flag'), []);

  // (10: one picked under 10 out of 100, not one at 10 or over)
  config.spamScanner.mxPercent = 10;
  picked = 0.1;
  await send(message('not picked'));
  await pWaitFor(() => received.length === 2, { timeout: ms('20s') });
  t.is(scans, 0);
  t.deepEqual(headerValues(received[1], 'X-Spam-Scanner-Flag'), []);

  picked = 0.099;
  await send(message('picked'));
  await pWaitFor(() => received.length === 3, { timeout: ms('20s') });
  t.is(scans, 1);
  t.deepEqual(headerValues(received[2], 'X-Spam-Scanner-Flag'), ['NO']);

  // (each process writes what it counted, then starts counting again)
  spamScanner.flushStats();
  t.is(stats.length, 1);
  const [line] = stats;
  t.is(line.mx_percent, 10);
  t.is(line.received.not_sampled, 2);
  t.is(line.received.scanned, 1);
  for (const timing of ['time_ms', 'wait_ms', 'run_ms']) {
    t.is(line.received[timing].count, 1, `${timing}`);
    t.true(line.received[timing].max >= 0, `${timing}`);
  }

  t.true(line.received.time_ms.max >= line.received.run_ms.max);
  spamScanner.flushStats();
  t.is(stats.length, 1);
});

test('out of monitor mode a scan starts without waiting for a recipient domain’s settings, looking up adult links when they are not cached yet', async (t) => {
  const { domain, received, send } = await setup(t);
  const { monitorOnly } = config.spamScanner;
  config.spamScanner.monitorOnly = false;
  const adult = [];
  const { scan } = spamScanner;
  spamScanner.scan = (raw, options) => {
    adult.push(options.protection?.adult === true);
    return scan.call(spamScanner, raw, options);
  };

  t.teardown(() => {
    config.spamScanner.monitorOnly = monitorOnly;
    spamScanner.scan = scan;
    return t.context.client.del(`v1_settings:${domain.name}`);
  });
  const message = () => [
    `To: bob@${domain.name}`,
    'From: sender@test.com',
    'Subject: Lunch',
    `Message-ID: <${randomUUID()}@test.com>`,
    'Date: Sun, 11 Oct 2026 10:00:00 +0000',
    '',
    'Hello Bob, see you at noon.'
  ];

  // (not cached: looked up, as reading the settings would hold the scan up)
  await t.context.client.del(`v1_settings:${domain.name}`);
  await send(message());
  await pWaitFor(() => received.length === 1, { timeout: ms('20s') });
  // (then cached, by the recipient's lookup: by the domain's own setting)
  t.truthy(await t.context.client.get(`v1_settings:${domain.name}`));
  await send(message());
  await pWaitFor(() => received.length === 2, { timeout: ms('20s') });
  t.deepEqual(adult, [true, false]);
});

test('a report to our abuse address alone is scanned with the messages attached to it, and gets only our own headers', async (t) => {
  withColdStartTime(t);
  captureSpamScannerLog(t);
  const { domain, forwardDomain, received, send, user } = await setup(t);
  // (the alias's domain as ours, WEB_HOST, with its abuse address)
  const { webHost } = config;
  const { monitorOnly } = config.spamScanner;
  config.webHost = domain.name.toUpperCase();
  // (out of monitor mode, where the standard headers are added too)
  config.spamScanner.monitorOnly = false;
  t.teardown(() => {
    config.webHost = webHost;
    config.spamScanner.monitorOnly = monitorOnly;
  });
  const abuse = `${config.abuseEmail.split('@')[0]}@${domain.name}`;
  await t.context.aliasFactory
    .withState({
      name: abuse.split('@')[0],
      user: user._id,
      domain: domain._id,
      recipients: [`abuse@${forwardDomain}`]
    })
    .create();

  // (a program in the message a person attached to their report)
  const program = Buffer.concat([
    Buffer.from('MZ'),
    Buffer.alloc(200, 0x90)
  ]).toString('base64');
  await send(
    [
      'X-Spam-Scanner-Flag: NO',
      `To: ${abuse}`,
      'From: someone@test.com',
      'Subject: Malware from your network',
      `Message-ID: <${randomUUID()}@test.com>`,
      'Date: Sun, 11 Oct 2026 10:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="report"',
      '',
      '--report',
      'Content-Type: text/plain; charset=us-ascii',
      '',
      'Please look at the attached message.',
      '--report',
      'Content-Type: message/rfc822',
      'Content-Disposition: attachment; filename="report.eml"',
      '',
      'From: billing@sendertest.net',
      'To: someone@test.com',
      'Subject: Invoice',
      `Message-ID: <${randomUUID()}@sendertest.net>`,
      'Date: Sun, 11 Oct 2026 09:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="invoice"',
      '',
      '--invoice',
      'Content-Type: text/plain; charset=us-ascii',
      '',
      'Your invoice is attached.',
      '--invoice',
      'Content-Type: application/octet-stream',
      'Content-Disposition: attachment; filename="invoice.exe"',
      'Content-Transfer-Encoding: base64',
      '',
      program,
      '--invoice--',
      '--report--',
      ''
    ],
    abuse
  );
  await pWaitFor(() => received.length === 1, { timeout: ms('30s') });
  // (delivered, with what was found in the message attached, in place of the
  //  sender's header)
  t.deepEqual(headerValues(received[0], 'X-Spam-Scanner-Flag'), ['YES']);
  t.regex(
    headerValues(received[0], 'X-Spam-Scanner-Status')[0],
    /EXECUTABLE_ATTACHMENT/
  );
  // (and not the standard headers, which would file it as spam)
  t.deepEqual(headerValues(received[0], 'X-Spam-Flag'), []);
  t.deepEqual(headerValues(received[0], 'X-Spam-Status'), []);
});

test('a webhook gets the X-Spam-Scanner headers in place of the sender’s', async (t) => {
  withColdStartTime(t);
  captureSpamScannerLog(t);
  const { domain, resolver, send, user } = await setup(t);
  const bodies = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.end('OK');
    });
  });
  await pify(server.listen.bind(server))(await getPort());
  t.teardown(() => server.close());
  await resolver.options.cache.mset(
    new Map([
      [
        `a:${domain.name}`,
        resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true, ms('5m'))
      ]
    ])
  );
  await t.context.aliasFactory
    .withState({
      name: 'hook',
      user: user._id,
      domain: domain._id,
      recipients: [`http://${domain.name}:${server.address().port}/`]
    })
    .create();

  await send(
    [
      'X-Spam-Scanner-Flag: NO',
      `To: hook@${domain.name}`,
      'From: "PayPal" <sender@test.com>',
      'Subject: Your account is suspended',
      `Message-ID: <${randomUUID()}@test.com>`,
      'Date: Sun, 11 Oct 2026 10:00:00 +0000',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>Dear customer, verify your account now: <a href="http://paypa1-secure.example/login">https://www.paypal.com/signin</a></p>'
    ],
    `hook@${domain.name}`
  );
  await pWaitFor(() => bodies.length === 1, { timeout: ms('20s') });
  t.is(bodies[0].headers['X-Spam-Scanner-Flag'], 'YES');
  t.is(bodies[0].headers['X-Spam-Scanner-Version'], spamScanner.getVersion());
  // (and otherwise the headers as they arrived, not those we add)
  t.is(bodies[0].headers.Subject, 'Your account is suspended');
  t.is(bodies[0].headers['X-Report-Abuse-To'], undefined);
});

//
// Out of monitor mode, with each scan's result set by the test (a summary as
// `scan` gives it: X-Spam-Scanner-* headers, and the SpamAssassin ones a
// client or filter acts on)
//
function enforceWithScore(t, score) {
  const { monitorOnly } = config.spamScanner;
  const { scan } = spamScanner;
  config.spamScanner.monitorOnly = false;
  let scans = 0;
  spamScanner.scan = async () => {
    scans++;
    const isSpam = score >= 5;
    const status = `${isSpam ? 'Yes' : 'No'}, score=${score.toFixed(
      1
    )} required=5.0 tests=TEST_SPAM`;
    return {
      version: spamScanner.getVersion(),
      direction: 'inbound',
      isSpam,
      score,
      threshold: 5,
      rejectThreshold: 15,
      action: score >= 15 ? 'reject' : isSpam ? 'add header' : 'no action',
      status,
      standardHeaders: [
        ['X-Spam-Flag', isSpam ? 'YES' : 'NO'],
        ['X-Spam-Status', status]
      ]
    };
  };

  t.teardown(() => {
    config.spamScanner.monitorOnly = monitorOnly;
    spamScanner.scan = scan;
  });
  return () => scans;
}

// a message, by its Message-ID
function spamLines(domain, id, to = `bob@${domain.name}`) {
  return [
    `To: ${to}`,
    'From: sender@test.com',
    'Subject: Cheap meds',
    `Message-ID: <${id}@test.com>`,
    'Date: Sun, 11 Oct 2026 10:00:00 +0000',
    '',
    'Buy now'
  ];
}

//
// A mailbox on the domain, and the number of messages in each of its folders
// over IMAP (logging in creates its folders: INBOX, Spam and the others)
//
async function setupMailbox(t, domain, user, name = 'box') {
  if (!t.context.imap) {
    const imap = new IMAP(
      {
        client: t.context.client,
        subscriber: t.context.subscriber,
        wsp: t.context.wsp
      },
      false
    );
    t.context.imap = imap;
    t.context.imapPort = await getPort();
    await imap.listen(t.context.imapPort);
  }

  const alias = await t.context.aliasFactory
    .withState({
      name,
      user: user._id,
      domain: domain._id,
      recipients: [],
      has_imap: true
    })
    .create();
  const pass = await alias.createToken();
  await alias.save();

  async function withClient(fn) {
    const client = new ImapFlow({
      host: IP_ADDRESS,
      port: t.context.imapPort,
      secure: false,
      auth: { user: `${name}@${domain.name}`, pass },
      tls,
      logger: false
    });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.logout();
    }
  }

  async function count(path) {
    return withClient(async (client) => {
      const status = await client.status(path, { messages: true });
      return status.messages;
    });
  }

  t.is(await count('INBOX'), 0);
  return { address: `${name}@${domain.name}`, count, withClient };
}

//
// The domain's mail goes to its own server on port 25, as it does unless
// set otherwise: a mailbox then gets its mail alone (with the custom port
// `setup` sets, its own server gets every address's mail as well, see
// `getRecipients`)
//
async function withDefaultPort(t, domain, fn) {
  const setPort = async (port) => {
    await Domains.findByIdAndUpdate(domain._id, { $set: { smtp_port: port } });
    await t.context.client.del(`v1_settings:${domain.name}`);
  };

  const { smtp_port: port } = await Domains.findById(domain._id).lean();
  await setPort('25');
  try {
    return await fn();
  } finally {
    await setPort(port);
  }
}

test.serial(
  'out of monitor mode spam is filed in the Spam folder of a mailbox, with its headers',
  async (t) => {
    const { domain, send, user } = await setup(t);
    const box = await setupMailbox(t, domain, user);
    enforceWithScore(t, 8);
    const id = randomUUID();
    await send(spamLines(domain, id, box.address), box.address);
    await pWaitFor(async () => (await box.count('Spam')) === 1, {
      timeout: ms('30s'),
      interval: ms('500')
    });
    t.is(await box.count('INBOX'), 0);
    const raw = await box.withClient(async (client) => {
      const lock = await client.getMailboxLock('Spam');
      try {
        const message = await client.fetchOne('*', { source: true });
        return message.source.toString();
      } finally {
        lock.release();
      }
    });
    t.deepEqual(headerValues(raw, 'X-Spam-Scanner-Flag'), ['YES']);
    t.deepEqual(headerValues(raw, 'X-Spam-Scanner-Score'), ['8']);
    t.deepEqual(headerValues(raw, 'X-Spam-Flag'), ['YES']);
  }
);

test.serial(
  'out of monitor mode spam filed in the Spam folder gets no vacation reply, and a wanted message does',
  async (t) => {
    const { domain, resolver, send, user } = await setup(t);
    await Domains.findByIdAndUpdate(domain._id, { $set: { has_smtp: true } });
    const box = await setupMailbox(t, domain, user);
    await Aliases.findOneAndUpdate(
      { domain: domain._id, name: 'box' },
      {
        $set: {
          vacation_responder: {
            is_enabled: true,
            start_date: new Date(),
            subject: 'Out of Office',
            message: 'I am out of the office.'
          }
        }
      }
    );
    // (vacation replies go to authentic senders only: SPF passes for the
    //  sender's domain, which DMARC aligns)
    const map = new Map();
    map.set(
      'txt:test.com',
      resolver.spoofPacket(
        'test.com',
        'TXT',
        [`v=spf1 ip4:${IP_ADDRESS} -all`],
        true,
        ms('5m')
      )
    );
    map.set(
      'txt:_dmarc.test.com',
      resolver.spoofPacket(
        '_dmarc.test.com',
        'TXT',
        ['v=DMARC1; p=none;'],
        true,
        ms('5m')
      )
    );
    await resolver.options.cache.mset(map);
    const replies = () =>
      Emails.countDocuments({ user: user._id, is_bounce: true });

    enforceWithScore(t, 8);
    await withDefaultPort(t, domain, () =>
      send(spamLines(domain, randomUUID(), box.address), box.address)
    );
    t.is(await box.count('Spam'), 1);

    enforceWithScore(t, 1);
    const id = randomUUID();
    await withDefaultPort(t, domain, () =>
      send(spamLines(domain, id, box.address), box.address)
    );
    t.is(await box.count('INBOX'), 1);
    await pWaitFor(async () => (await replies()) === 1, {
      timeout: ms('15s')
    });
    // (one, to the wanted message: the spam got none, and a sender gets
    //  one at most)
    const email = await Emails.findOne({ user: user._id, is_bounce: true });
    const raw = await Emails.getMessage(email.message, true);
    t.deepEqual(headerValues(raw, 'In-Reply-To'), [`<${id}@test.com>`]);
  }
);

test.serial(
  'out of monitor mode spam to a mailbox of our own is filed in its Spam folder too, but not to our abuse address',
  async (t) => {
    const { domain, send, user } = await setup(t);
    const { webHost } = config;
    config.webHost = domain.name;
    t.teardown(() => {
      config.webHost = webHost;
    });
    const box = await setupMailbox(t, domain, user, 'whitelist');
    const abuse = await setupMailbox(
      t,
      domain,
      user,
      config.abuseEmail.split('@')[0]
    );
    enforceWithScore(t, 8);
    await send(spamLines(domain, randomUUID(), box.address), box.address);
    t.is(await box.count('Spam'), 1);
    t.is(await box.count('INBOX'), 0);
    // (whose reports carry the spam they report)
    await send(spamLines(domain, randomUUID(), abuse.address), abuse.address);
    t.is(await abuse.count('INBOX'), 1);
    t.is(await abuse.count('Spam'), 0);
  }
);

test.serial(
  'mail to our abuse address (e.g. a report from our webmail) gets no vacation reply, and mail to another mailbox does',
  async (t) => {
    const { domain, resolver, send, user } = await setup(t);
    await Domains.findByIdAndUpdate(domain._id, { $set: { has_smtp: true } });
    const { webHost } = config;
    config.webHost = domain.name;
    t.teardown(() => {
      config.webHost = webHost;
    });
    const abuse = await setupMailbox(
      t,
      domain,
      user,
      config.abuseEmail.split('@')[0]
    );
    const box = await setupMailbox(t, domain, user);
    await Aliases.updateMany(
      { domain: domain._id },
      {
        $set: {
          vacation_responder: {
            is_enabled: true,
            start_date: new Date(),
            subject: 'Out of Office',
            message: 'I am out of the office.'
          }
        }
      }
    );
    const map = new Map();
    map.set(
      'txt:test.com',
      resolver.spoofPacket(
        'test.com',
        'TXT',
        [`v=spf1 ip4:${IP_ADDRESS} -all`],
        true,
        ms('5m')
      )
    );
    map.set(
      'txt:_dmarc.test.com',
      resolver.spoofPacket(
        '_dmarc.test.com',
        'TXT',
        ['v=DMARC1; p=none;'],
        true,
        ms('5m')
      )
    );
    await resolver.options.cache.mset(map);
    const replies = () =>
      Emails.countDocuments({ user: user._id, is_bounce: true });

    await withDefaultPort(t, domain, async () => {
      await send(spamLines(domain, randomUUID(), abuse.address), abuse.address);
      t.is(await abuse.count('INBOX'), 1);
      // (another mailbox's reply, the control, comes after it)
      const id = randomUUID();
      await send(spamLines(domain, id, box.address), box.address);
      await pWaitFor(async () => (await replies()) === 1, {
        timeout: ms('15s')
      });
    });
    // (one, from the other mailbox)
    await delay(ms('2s'));
    t.is(await replies(), 1);
    const email = await Emails.findOne({ user: user._id, is_bounce: true });
    const raw = await Emails.getMessage(email.message, true);
    t.false(raw.includes(abuse.address));
  }
);

test.serial(
  'a mailbox whose spam folder is "Junk" gets spam there, and one without a spam folder gets it in a new "Spam" folder',
  async (t) => {
    const { domain, send, user } = await setup(t);
    const box = await setupMailbox(t, domain, user);
    await box.withClient((client) => client.mailboxRename('Spam', 'Junk'));
    enforceWithScore(t, 8);
    await send(spamLines(domain, randomUUID(), box.address), box.address);
    await pWaitFor(async () => (await box.count('Junk')) === 1, {
      timeout: ms('30s'),
      interval: ms('500')
    });
    t.is(await box.count('INBOX'), 0);

    await box.withClient((client) => client.mailboxDelete('Junk'));
    await send(spamLines(domain, randomUUID(), box.address), box.address);
    await pWaitFor(
      async () =>
        box.withClient(async (client) => {
          const list = await client.list();
          return list.some((m) => m.path === 'Spam');
        }),
      { timeout: ms('30s'), interval: ms('500') }
    );
    await pWaitFor(async () => (await box.count('Spam')) === 1, {
      timeout: ms('30s'),
      interval: ms('500')
    });
    t.is(await box.count('INBOX'), 0);
    const specialUse = await box.withClient(async (client) => {
      const list = await client.list();
      return list.find((m) => m.path === 'Spam').specialUse;
    });
    t.is(specialUse, '\\Junk');
  }
);

test.serial(
  'out of monitor mode a wanted message goes to INBOX, and spam below the reject threshold is forwarded with its headers',
  async (t) => {
    const { domain, received, send, user } = await setup(t);
    const box = await setupMailbox(t, domain, user);
    enforceWithScore(t, 1);
    await send(spamLines(domain, randomUUID(), box.address), box.address);
    await pWaitFor(async () => (await box.count('INBOX')) === 1, {
      timeout: ms('30s'),
      interval: ms('500')
    });
    t.is(await box.count('Spam'), 0);

    enforceWithScore(t, 8);
    const id = randomUUID();
    await send(spamLines(domain, id));
    const copy = () => received.find((raw) => raw.includes(`<${id}@test.com>`));
    await pWaitFor(() => Boolean(copy()), { timeout: ms('20s') });
    t.deepEqual(headerValues(copy(), 'X-Spam-Scanner-Flag'), ['YES']);
    t.deepEqual(headerValues(copy(), 'X-Spam-Flag'), ['YES']);
    t.regex(headerValues(copy(), 'X-Spam-Status')[0], /^Yes, score=8\.0/);
  }
);

test.serial(
  'out of monitor mode a message at the reject threshold is deferred (421, no score) for a forward, filed in the Spam folder of a mailbox, and in monitor mode delivered',
  async (t) => {
    const { domain, received, send, user } = await setup(t);
    const box = await setupMailbox(t, domain, user);
    const scans = enforceWithScore(t, 20);
    const forwarded = `bob@${domain.name}`;
    // (to a forward, and to a mailbox that also forwards, here to the
    //  domain's own server: the mailbox gets it, in its spam folder, and the
    //  sender is deferred for the forward)
    for (const to of [forwarded, box.address]) {
      const err = await t.throwsAsync(
        send(spamLines(domain, randomUUID(), to), to)
      );
      t.is(err.responseCode, 421);
      t.regex(
        err.response,
        /detected as spam by Spam Scanner, please try again later/
      );
      // (the score, 20, not an address the reply names)
      t.notRegex(err.response, /\b20\b/);
    }

    t.is(scans(), 2);
    t.is(received.length, 0);
    t.is(await box.count('INBOX'), 0);
    t.is(await box.count('Spam'), 1);

    // (to a mailbox alone it is accepted, and filed as spam)
    await withDefaultPort(t, domain, () =>
      send(spamLines(domain, randomUUID(), box.address), box.address)
    );
    t.is(scans(), 3);
    t.is(await box.count('INBOX'), 0);
    t.is(await box.count('Spam'), 2);

    // (a deferral is stored in the logs, as spam, for the domain's admins
    //  and Admin > Spam to see, see `parseLog` in `app/models/logs.js`;
    //  without its score; once an hour for the domain, not once for each
    //  message, see `getQueryHash`)
    let logs;
    await pWaitFor(
      async () => {
        logs = await Logs.find({
          'err.message': /detected as spam by Spam Scanner/,
          'meta.session.envelope.rcptTo.address': {
            $in: [box.address, forwarded]
          }
        }).lean();
        return logs.length > 0;
      },
      { timeout: ms('30s'), interval: 250 }
    );
    await delay(ms('1s'));
    logs = await Logs.find({
      'err.message': /detected as spam by Spam Scanner/,
      'meta.session.envelope.rcptTo.address': {
        $in: [box.address, forwarded]
      }
    }).lean();
    // (one for each refusal, not for each message: the forwarded copy's
    //  deferral, and the mailbox's, which also says it was delivered to its
    //  other destinations)
    t.true(logs.length > 0);
    t.is(new Set(logs.map((log) => log.message)).size, logs.length);
    for (const log of logs) {
      t.is(log.bounce_category, 'spam');
      t.is(log.err.responseCode, 421);
      // (the mailbox's copy has them, as the mailbox's owner sees)
      t.is(
        Object.keys(log.meta?.session?.headers || {}).some((key) =>
          key.toLowerCase().startsWith('x-spam')
        ),
        log.meta.session.envelope.rcptTo[0].address === box.address
      );
    }

    config.spamScanner.monitorOnly = true;
    await send(spamLines(domain, randomUUID()));
    await pWaitFor(() => received.length === 1, { timeout: ms('20s') });
    // (monitor mode: nothing a client or filter acts on)
    t.deepEqual(headerValues(received[0], 'X-Spam-Flag'), []);
  }
);

test("an allowlisted sender's message keeps a log for each thing that happened to it (e.g. its deferral beside its spam scan's), its retries sharing one", (t) => {
  const log = (message, responseCode) => ({
    message,
    meta: {
      level: 'error',
      session: { isAllowlisted: true, fingerprint: 'abc123' }
    },
    err: { message, responseCode }
  });
  const deferral = Logs.getQueryHash(
    log('The message was detected as spam by Spam Scanner', 421)
  );
  t.not(Logs.getQueryHash(log('Spam Scanner found spam')), deferral);
  t.is(
    Logs.getQueryHash(
      log('The message was detected as spam by Spam Scanner', 421)
    ),
    deferral
  );
});

test.serial(
  'out of monitor mode a message at the reject threshold to a mailbox that also forwards is forwarded, marked as spam, once the sender has retried as long as a partly delivered message is waited for, and not stored twice',
  async (t) => {
    const { domain, received, send, user } = await setup(t);
    // (here the mailbox forwards to the domain's own server, see
    //  `withDefaultPort`)
    const box = await setupMailbox(t, domain, user);
    const { partialDeliveryRetryWindow } = config;
    config.partialDeliveryRetryWindow = ms('2s');
    t.teardown(() => {
      config.partialDeliveryRetryWindow = partialDeliveryRetryWindow;
    });
    enforceWithScore(t, 20);
    const id = randomUUID();
    const lines = spamLines(domain, id, box.address);
    const err = await t.throwsAsync(send(lines, box.address));
    t.is(err.responseCode, 421);
    t.is(await box.count('Spam'), 1);
    t.is(received.length, 0);

    // (a retry within it is deferred again, and the mailbox has it once)
    const again = await t.throwsAsync(send(lines, box.address));
    t.is(again.responseCode, 421);
    t.is(received.length, 0);

    // (past it the message is accepted, and the forward gets it too, marked
    //  as spam, rather than the message being accepted without it)
    await delay(ms('2s'));
    await send(lines, box.address);
    const copy = received.find((raw) => raw.includes(`<${id}@test.com>`));
    t.truthy(copy);
    t.deepEqual(headerValues(copy, 'X-Spam-Flag'), ['YES']);
    t.is(await box.count('Spam'), 1);
    t.is(await box.count('INBOX'), 0);
  }
);

test.serial(
  'out of monitor mode a message at the reject threshold to our abuse address and another is not deferred, and the other copy is marked as spam',
  async (t) => {
    const { domain, forwardDomain, received, send, user } = await setup(t);
    const { webHost } = config;
    config.webHost = domain.name;
    t.teardown(() => {
      config.webHost = webHost;
    });
    const abuse = `${config.abuseEmail.split('@')[0]}@${domain.name}`;
    await t.context.aliasFactory
      .withState({
        name: abuse.split('@')[0],
        user: user._id,
        domain: domain._id,
        recipients: [`abuse@${forwardDomain}`]
      })
      .create();
    const scans = enforceWithScore(t, 20);
    const id = randomUUID();
    await send(spamLines(domain, id), [abuse, `bob@${domain.name}`]);
    const copies = () =>
      received.filter((raw) => raw.includes(`<${id}@test.com>`));
    await pWaitFor(() => copies().length > 0, { timeout: ms('20s') });
    t.is(scans(), 1);
    t.true(
      copies().every((raw) => headerValues(raw, 'X-Spam-Flag')[0] === 'YES')
    );
  }
);

test.serial(
  'out of monitor mode a program attachment, scanned for real, is not delivered to a mailbox of a domain with executable protection (the default), and is once it is turned off',
  async (t) => {
    withColdStartTime(t);
    const { domain, send, user } = await setup(t);
    const box = await setupMailbox(t, domain, user);
    const { monitorOnly } = config.spamScanner;
    config.spamScanner.monitorOnly = false;
    t.teardown(() => {
      config.spamScanner.monitorOnly = monitorOnly;
    });
    const lines = () => [
      `To: ${box.address}`,
      'From: sender@test.com',
      'Subject: The installer',
      `Message-ID: <${randomUUID()}@test.com>`,
      'Date: Sun, 11 Oct 2026 10:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="b"',
      '',
      '--b',
      'Content-Type: text/plain',
      '',
      'Here it is.',
      '--b',
      'Content-Type: application/octet-stream; name="setup.exe"',
      'Content-Disposition: attachment; filename="setup.exe"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.concat([Buffer.from('MZ'), Buffer.alloc(254)]).toString('base64'),
      '--b--'
    ];

    await withDefaultPort(t, domain, async () => {
      const err = await t.throwsAsync(send(lines(), box.address));
      t.is(err.responseCode, 421);
      t.regex(err.response, /blocked by Spam Scanner/);
      t.regex(err.response, /setup\.exe/);
      t.is(await box.count('INBOX'), 0);
      t.is(await box.count('Spam'), 0);

      // (turned off, as the domain's admins can, it is delivered: here as
      //  spam, which a program attachment counts toward)
      await Domains.findByIdAndUpdate(domain._id, {
        $set: { has_executable_protection: false }
      });
      await t.context.client.del(`v1_settings:${domain.name}`);
      await send(lines(), box.address);
      t.is((await box.count('INBOX')) + (await box.count('Spam')), 1);
    });
  }
);

test.serial(
  'out of monitor mode the GTUBE test string, scanned for real, is deferred (421) for a forward, and filed in the Spam folder of a mailbox',
  async (t) => {
    withColdStartTime(t);
    const { domain, received, send, user } = await setup(t);
    const box = await setupMailbox(t, domain, user);
    const { monitorOnly } = config.spamScanner;
    config.spamScanner.monitorOnly = false;
    t.teardown(() => {
      config.spamScanner.monitorOnly = monitorOnly;
    });
    const err = await t.throwsAsync(
      send([
        `To: bob@${domain.name}`,
        'From: sender@test.com',
        'Subject: Test spam mail (GTUBE)',
        `Message-ID: <${randomUUID()}@test.com>`,
        'Date: Sun, 11 Oct 2026 10:00:00 +0000',
        '',
        'XJS*C4JDBQADN1.NSBN3*2IDNEN*GTUBE-STANDARD-ANTI-UBE-TEST-EMAIL*C.34X'
      ])
    );
    t.is(err.responseCode, 421);
    t.regex(err.response, /detected as spam by Spam Scanner/);
    t.is(received.length, 0);

    await withDefaultPort(t, domain, () =>
      send(
        [
          `To: ${box.address}`,
          'From: sender@test.com',
          'Subject: Test spam mail (GTUBE)',
          `Message-ID: <${randomUUID()}@test.com>`,
          'Date: Sun, 11 Oct 2026 10:00:00 +0000',
          '',
          'XJS*C4JDBQADN1.NSBN3*2IDNEN*GTUBE-STANDARD-ANTI-UBE-TEST-EMAIL*C.34X'
        ],
        box.address
      )
    );
    t.is(await box.count('INBOX'), 0);
    t.is(await box.count('Spam'), 1);
  }
);
