/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

// the emails sent are captured once sent (the module is wrapped before
// anything binds to it)
const sentEmails = [];
const emailModulePath = require.resolve('#helpers/email');
const emailHelper = require(emailModulePath);
require.cache[emailModulePath].exports = async (data) => {
  const result = await emailHelper(data);
  sentEmails.push(data);
  return result;
};

const crypto = require('node:crypto');

const { randomUUID } = crypto;
const net = require('node:net');
const util = require('node:util');
const { Buffer } = require('node:buffer');
const { Writable } = require('node:stream');

const { setTimeout: delay } = require('node:timers/promises');
const Koa = require('koa');
const bodyParser = require('koa-bodyparser');
const dayjs = require('dayjs-with-plugins');
const falso = require('@ngneat/falso');
const ip = require('ip');
const ms = require('ms');
const mxConnect = require('@forwardemail/mx-connect');
const nodemailer = require('nodemailer');
const openpgp = require('openpgp');
const pWaitFor = require('p-wait-for');
const revHash = require('rev-hash');
const pify = require('pify');
const safeStringify = require('fast-safe-stringify');
const test = require('ava');
const { SMTPServer } = require('smtp-server');
const { SRS } = require('sender-rewriting-scheme');

const { ImapFlow } = require('imapflow');
const utils = require('../utils');

const MX = require('../../mx-server');
const SQLite = require('../../sqlite-server');
const IMAP = require('../../imap-server');

const Emails = require('#models/emails');
const SieveScripts = require('#models/sieve-scripts');
const config = require('#config');
const _ = require('#helpers/lodash');
const createWebSocketAsPromised = require('#helpers/create-websocket-as-promised');
const env = require('#config/env');
const checkSRS = require('#helpers/check-srs');
const getGreylistKey = require('#helpers/get-greylist-key');
const isExpiredOrNewlyCreated = require('#helpers/is-expired-or-newly-created');
const logger = require('#helpers/logger');
const { getSmtpDayKey } = require('#helpers/get-smtp-day');
const parseRootDomain = require('#helpers/parse-root-domain');
const processEmail = require('#helpers/process-email');

// dynamically import get-port
let getPort;
import('get-port').then((obj) => {
  getPort = obj.default;
});

const asyncMxConnect = pify(mxConnect);
const IP_ADDRESS = ip.address();
const tls = { rejectUnauthorized: false };
const srs = new SRS(config.srs);

//
// DKIM-sign a sender's mail (returns nodemailer's `dkim` option, and adds the
// public key to the spoofed DNS records in `map`)
//
function useDkim(resolver, map, domainName, keySelector = 'test') {
  const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  map.set(
    `txt:${keySelector}._domainkey.${domainName}`,
    resolver.spoofPacket(
      `${keySelector}._domainkey.${domainName}`,
      'TXT',
      [
        `v=DKIM1; k=rsa; p=${keys.publicKey
          .export({ type: 'spki', format: 'der' })
          .toString('base64')}`
      ],
      true
    )
  );
  return {
    domainName,
    keySelector,
    privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' })
  };
}

test.before(utils.setupMongoose);
test.before(utils.setupRedisClient);

//
// No test here looks a domain up over the network.  The free plan tests name
// their domain with a random word under a real extension (`error.la`), which
// can be a registered domain: a lookup of a new one held its mail back with a
// 421 while Cloudflare could not be asked about it, so the test passed or
// failed by the word drawn.  (The tests of that check give it its answers
// through the `whois:` cache.)
//
test.before(() => {
  isExpiredOrNewlyCreated.whois = async () => ({ found: false, ts: {} });
});
test.after.always(utils.teardownMongoose);
test.after.always((t) => {
  if (t.context.client) t.context.client.disconnect();
  if (t.context.subscriber) t.context.subscriber.disconnect();
});
test.beforeEach(utils.setupFactories);
// setup API server so we can configure MX with it
// (similar to `utils.setupApiServer`)
test.beforeEach(async (t) => {
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const sqlitePort = await getPort();
  const sqlite = new SQLite({
    client: t.context.client,
    subscriber: t.context.subscriber
  });
  t.context.sqlite = sqlite;
  await sqlite.listen(sqlitePort);
  const wsp = createWebSocketAsPromised({
    port: sqlitePort
  });
  await wsp.open();
  t.context.wsp = wsp;
});

test.afterEach.always(async (t) => {
  // close websocket connection
  if (t.context.wsp) {
    try {
      await t.context.wsp.close();
    } catch {
      // ignore
    }
  }

  // close sqlite server
  if (t.context.sqlite) {
    try {
      await t.context.sqlite.close();
    } catch {
      // ignore
    }
  }
});
test('imap/forward/webhook', async (t) => {
  const smtp = new MX({
    client: t.context.client,
    wsp: t.context.wsp
  });
  const { resolver } = smtp;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  await smtp.listen(port);

  const serverPort = await getPort();
  const server = new SMTPServer({
    disabledCommands: ['AUTH'],
    onRcptTo(address, session, fn) {
      fn();
    },
    onConnect(session, fn) {
      fn();
    },
    onData(stream, session, fn) {
      const chunks = [];
      const writer = new Writable({
        write(chunk, encoding, fn) {
          chunks.push(chunk);
          fn();
        }
      });
      stream.pipe(writer);
      stream.on('end', () => {
        // TODO: assertions
        // const buffer = Buffer.concat(chunks);
        // console.log(buffer.toString());
        fn();
      });
    },
    logger: false,
    secure: false
  });
  // start test smtp server
  await pify(server.listen.bind(server))(serverPort);

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_smtp: true,
      resolver,
      smtp_port: serverPort.toString()
    })
    .create();

  // spoof webhook server
  const webhookPort = await getPort();
  const app = new Koa();
  app.use(bodyParser());
  app.use((ctx) => {
    ctx.body = 'OK';
    // TODO: assertions
    // console.log('ctx.request.body');
    // console.log('ctx.request.body.raw');
  });
  app.listen(webhookPort);

  const { publicKey } = await openpgp.generateKey({
    type: 'ecc', // Type of the key, defaults to ECC
    curve: 'curve25519', // ECC curve name, defaults to curve25519
    userIDs: [{ name: '', email: `test@${domain.name}` }], // you can pass multiple user IDs
    passphrase: 'super long and hard to guess secret', // protects the private key
    format: 'armored' // output key format, defaults to 'armored' (other options: 'binary' or 'object')
  });

  await t.context.aliasFactory
    .withState({
      name: 'test',
      has_imap: true,
      has_pgp: true,
      public_key: publicKey,
      user: user._id,
      domain: domain._id,
      recipients: [IP_ADDRESS, `http://${domain.name}:${webhookPort}`],
      vacation_responder: {
        is_enabled: true,
        start_date: new Date(),
        subject: 'Vacation Responder Test Subject #1',
        message: 'Vacation Responder Test Message #1'
      }
    })
    .create();

  await t.context.aliasFactory
    .withState({
      name: 'foobar',
      has_imap: true,
      user: user._id,
      domain: domain._id
    })
    .create();

  await t.context.aliasFactory
    .withState({
      name: 'foobarforward',
      user: user._id,
      domain: domain._id,
      recipients: [`foobar@${domain.name}`]
    })
    .create();

  await t.context.aliasFactory
    .withState({
      name: 'foo',
      user: user._id,
      domain: domain._id,
      recipients: ['foo@beep.com'], // we spoof this MX server
      vacation_responder: {
        is_enabled: true,
        start_date: new Date(),
        subject: 'Vacation Responder Test Subject #2',
        message: 'Vacation Responder Test Message #2'
      }
    })
    .create();

  // spoof dns records
  const map = new Map();

  // spoof domain name for webhook
  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true, ms('5m'))
  );

  // spoof test@test.com mx records
  map.set(
    'mx:test.com',
    resolver.spoofPacket(
      'test.com',
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true
    )
  );

  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );

  map.set(
    'mx:beep.com',
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: '', priority: 0 }],
      true
    )
  );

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

  // dkim
  map.set(
    `txt:${domain.dkim_key_selector}._domainkey.${domain.name}`,
    resolver.spoofPacket(
      `${domain.dkim_key_selector}._domainkey.${domain.name}`,
      'TXT',
      [`v=DKIM1; k=rsa; p=${domain.dkim_public_key.toString('base64')};`],
      true
    )
  );

  // spf
  map.set(
    `txt:${env.WEB_HOST}`,
    resolver.spoofPacket(
      `${env.WEB_HOST}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  // cname
  map.set(
    `cname:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'CNAME',
      [env.WEB_HOST],
      true
    )
  );

  // cname -> txt
  map.set(
    `txt:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  // dmarc
  map.set(
    `txt:_dmarc.${domain.name}`,
    resolver.spoofPacket(
      `_dmarc.${domain.name}`,
      'TXT',
      [
        // TODO: consume dmarc reports and parse dmarc-$domain
        `v=DMARC1; p=reject; pct=100; rua=mailto:dmarc-${domain.id}@forwardemail.net;`
      ],
      true
    )
  );

  // spoof the user's email MX records since we set up a catch-all to them
  map.set(
    `mx:${user.email.split('@')[1]}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );

  // the sender is authentic (vacation responders only reply to authentic
  // senders)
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

  // store spoofed dns cache
  await resolver.options.cache.mset(map);

  // set our local IP to allowlist so message does not get greylisted
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  {
    const mx = await asyncMxConnect({
      target: IP_ADDRESS,
      port: smtp.server.address().port,
      dnsOptions: {
        // <https://github.com/zone-eu/mx-connect/pull/4>
        resolve: util.callbackify(resolver.resolve.bind(resolver))
      }
    });
    const transporter = nodemailer.createTransport({
      logger,
      debug: true,
      host: mx.host,
      port: mx.port,
      connection: mx.socket,
      ignoreTLS: true,
      secure: false,
      tls
    });

    await t.notThrowsAsync(
      transporter.sendMail({
        envelope: {
          from: 'test@test.com',
          to: [
            `test@${domain.name}`,
            `foobarforward@${domain.name}`,
            //
            // NOTE: this is purposely formatted incorrectly
            //       to test when mail servers send to lowercase version of MAIL FROM
            //       (we have logic that accounts for this, see `#helpers/check-srs`)
            srs.forward(`test@${domain.name}`, env.WEB_HOST).toLowerCase()
          ]
        },
        raw: `
To: test@${domain.name}
From: test@test.com
Subject: test
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

Test`.trim()
      })
    );
  }

  {
    const mx = await asyncMxConnect({
      target: IP_ADDRESS,
      port: smtp.server.address().port,
      dnsOptions: {
        // <https://github.com/zone-eu/mx-connect/pull/4>
        resolve: util.callbackify(resolver.resolve.bind(resolver))
      }
    });
    const transporter = nodemailer.createTransport({
      logger,
      debug: true,
      host: mx.host,
      port: mx.port,
      connection: mx.socket,
      ignoreTLS: true,
      secure: false,
      tls
    });
    const err = await t.throwsAsync(
      transporter.sendMail({
        envelope: {
          from: 'test@test.com',
          to: `foo@${domain.name}`
        },
        raw: `
To: foo@${domain.name}
From: test@test.com
Subject: test
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

Test`.trim()
      })
    );

    // the sender is not told where the alias forwards to
    t.false(err.message.includes('beep.com'));
    t.is(
      err.message,
      `Message failed: 421 4.4.2 Delivery to foo@${domain.name} failed temporarily, please try again later`
    );
    t.is(err.responseCode, 421);
  }

  await smtp.close();

  await pWaitFor(
    async () => {
      const exists = await Emails.exists({
        user: user._id,
        is_bounce: true
      });
      return Boolean(exists?._id);
    },
    { timeout: ms('30s') }
  );

  let email = await Emails.findOne({
    user: user._id,
    is_bounce: true
  });

  const dummyPort = await getPort();
  const dummyServer = new SMTPServer({
    disabledCommands: ['AUTH'],
    onMailFrom(address, session, fn) {
      // this should be MAIL FROM <> (blank/empty)
      t.is(address.address, '');
      if (address.address !== '')
        return fn(new Error('MAIL FROM must be blank'));
      fn();
    },
    onRcptTo(address, session, fn) {
      fn();
    },
    onConnect(session, fn) {
      fn();
    },
    onData(stream, session, fn) {
      const chunks = [];
      const writer = new Writable({
        write(chunk, encoding, fn) {
          chunks.push(chunk);
          fn();
        }
      });
      stream.pipe(writer);
      stream.on('end', () => {
        // TODO: assertions
        // const buffer = Buffer.concat(chunks);
        // console.log(buffer.toString());
        fn();
      });
    },
    logger: false,
    secure: false
  });

  // start test smtp server
  await pify(dummyServer.listen.bind(dummyServer))(dummyPort);

  await processEmail({
    email,
    port: dummyPort,
    resolver,
    client: t.context.client
  });

  email = await Emails.findById(email._id);

  t.is(email.status, 'sent');
  t.deepEqual(email.accepted, ['test@test.com']);
});

test('forwards mail with an SRS1 MAIL FROM signed by another forwarder', async (t) => {
  const smtp = new MX({
    client: t.context.client,
    wsp: t.context.wsp
  });
  const { resolver } = smtp;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  await smtp.listen(port);

  // capture the MAIL FROM of the forwarded message
  const mailFroms = [];
  const serverPort = await getPort();
  const server = new SMTPServer({
    disabledCommands: ['AUTH'],
    onMailFrom(address, session, fn) {
      mailFroms.push(address.address);
      fn();
    },
    onData(stream, session, fn) {
      stream.resume();
      stream.on('end', () => fn());
    },
    logger: false,
    secure: false
  });
  await pify(server.listen.bind(server))(serverPort);

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      resolver,
      smtp_port: serverPort.toString()
    })
    .create();

  await t.context.aliasFactory
    .withState({
      name: 'team',
      user: user._id,
      domain: domain._id,
      recipients: [IP_ADDRESS]
    })
    .create();

  const map = new Map();

  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );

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

  // the forwarder (e.g. IONOS) is authorized to send for its SRS domain
  map.set(
    'txt:srs2.kundenserver.de',
    resolver.spoofPacket(
      'srs2.kundenserver.de',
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

  // set our local IP to allowlist so message does not get greylisted
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  const mx = await asyncMxConnect({
    target: IP_ADDRESS,
    port: smtp.server.address().port,
    dnsOptions: {
      resolve: util.callbackify(resolver.resolve.bind(resolver))
    }
  });
  const transporter = nodemailer.createTransport({
    logger,
    debug: true,
    host: mx.host,
    port: mx.port,
    connection: mx.socket,
    ignoreTLS: true,
    secure: false,
    tls
  });

  // IONOS signs SRS1 addresses with a hash that is not 4 hex characters
  const info = await transporter.sendMail({
    envelope: {
      from: 'SRS1=vL/M=fe-bounces.test.com==95b6=IV=test.com=alan@srs2.kundenserver.de',
      to: `team@${domain.name}`
    },
    raw: `
To: team@${domain.name}
From: alan@test.com
Subject: test
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

Test`.trim()
  });

  t.deepEqual(info.accepted, [`team@${domain.name}`]);
  t.is(mailFroms.length, 1);
  t.true(
    mailFroms[0].endsWith(
      `=fe-bounces.test.com==95b6=IV=test.com=alan@${env.WEB_HOST}`
    )
  );

  // bounces to our SRS1 address go back to the first forwarder's SRS0 address
  // (including when the sender lowercases it)
  for (const address of [mailFroms[0], mailFroms[0].toLowerCase()]) {
    t.is(
      checkSRS(address, true, true),
      'SRS0=95b6=IV=test.com=alan@fe-bounces.test.com'
    );
  }

  await smtp.close();
  await pify(server.close.bind(server))();
});

//
// TODO: this needs tested against MX integration
//
test('isExpiredOrNewlyCreated', async (t) => {
  const rootDomain = `test-${randomUUID()}.example.com`;

  //
  // NOTE: we basically test by spoofing the DNS whois cache
  //

  //
  // 1) if response.found = false then no errors (may be WHOIS block on our server)
  //
  await t.context.client.set(
    `whois:${rootDomain}`,
    safeStringify({
      found: false,
      ts: {
        expires: new Date(),
        created: new Date()
      }
    }),
    'PX',
    ms('1d')
  );

  {
    const obj = await isExpiredOrNewlyCreated(rootDomain, t.context.client);
    t.is(obj.err, undefined);
    t.is(obj.response.found, false);
  }

  //
  // 2) if response.status of "pending delete" then assume expired
  //
  await t.context.client.set(
    `whois:${rootDomain}`,
    safeStringify({
      found: true,
      status: ['pending delete'],
      ts: {
        expires: new Date(),
        created: new Date()
      }
    }),
    'PX',
    ms('1d')
  );

  {
    const obj = await isExpiredOrNewlyCreated(rootDomain, t.context.client);
    t.is(
      obj.err.message,
      `The domain ${rootDomain} was detected as a pending state domain via WHOIS/RDAP lookup: its registrar shows it pending deletion, an update, or a transfer, so who will have it next is not known. Due to major registrars such as GoDaddy, Namecheap, and Hostgator previously blocking us due to abuse, we unfortunately have to enforce strict abuse prevention controls to block suspicious activity. Without this abuse prevention, our service would be blocked entirely from these registrars. Please upgrade to a paid plan at ${config.urls.web} to use our service with this domain. Learn why: ${config.urls.web}/faq#why-do-newly-registered-or-recently-expired-domains-require-a-paid-plan`
    );
    t.is(obj.err.responseCode, 421);
    t.is(obj.response.found, true);
    t.deepEqual(obj.response.status, ['pending delete']);
  }

  //
  // 3) if response.ts.expired within now to 90d ago then assume expired
  //
  {
    const expires = dayjs().subtract(30, 'day').toDate();
    await t.context.client.set(
      `whois:${rootDomain}`,
      safeStringify({
        found: true,
        ts: {
          expires,
          created: new Date()
        }
      }),
      'PX',
      ms('1d')
    );
    const obj = await isExpiredOrNewlyCreated(rootDomain, t.context.client);
    t.is(
      obj.err.message,
      `The domain ${rootDomain} was detected as a recently expired domain via WHOIS/RDAP lookup; please renew it with its registrar. An expired domain can be registered again by someone else, and whoever has a domain receives the mail sent to its earlier owner's addresses (such as password resets). Due to major registrars such as GoDaddy, Namecheap, and Hostgator previously blocking us due to abuse, we unfortunately have to enforce strict abuse prevention controls to block suspicious activity. Without this abuse prevention, our service would be blocked entirely from these registrars. Please upgrade to a paid plan at ${config.urls.web} to use our service with this domain. Learn why: ${config.urls.web}/faq#why-do-newly-registered-or-recently-expired-domains-require-a-paid-plan`
    );
    t.is(obj.err.responseCode, 421);
    t.is(obj.response.found, true);
    t.deepEqual(obj.response.ts.expires, expires);
  }

  //
  // 4) if response.ts.created within now to 90d ago then assume expired
  //
  {
    const expires = dayjs().add(1, 'year').toDate();
    const created = dayjs().subtract(30, 'day').toDate();
    await t.context.client.set(
      `whois:${rootDomain}`,
      safeStringify({
        found: true,
        ts: {
          expires,
          created
        }
      }),
      'PX',
      ms('1d')
    );
    const obj = await isExpiredOrNewlyCreated(rootDomain, t.context.client);
    t.is(
      obj.err.message,
      `The domain ${rootDomain} was detected as a newly created or transferred domain via WHOIS/RDAP lookup. Due to major registrars such as GoDaddy, Namecheap, and Hostgator previously blocking us due to abuse, we unfortunately have to enforce strict abuse prevention controls to block suspicious activity. Without this abuse prevention, our service would be blocked entirely from these registrars. Please upgrade to a paid plan at ${config.urls.web} to use our service with this domain. Learn why: ${config.urls.web}/faq#why-do-newly-registered-or-recently-expired-domains-require-a-paid-plan`
    );
    t.is(obj.err.responseCode, 421);
    t.is(obj.response.found, true);
    t.deepEqual(obj.response.ts.expires, expires);
    t.deepEqual(obj.response.ts.created, created);
  }
});

test('a free-plan domain registered within 90 days can receive mail when it is a new name', async (t) => {
  const http = require('node:http');
  const getPreviousDomainUse = require('#helpers/get-previous-domain-use');
  const {
    createDomainCheckResolvers
  } = require('#helpers/create-family-resolver');

  const smtp = new MX({
    client: t.context.client,
    wsp: t.context.wsp
  });
  const { resolver } = smtp;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  await smtp.listen(port);

  // (where the mail is forwarded)
  const received = [];
  const serverPort = await getPort();
  const server = new SMTPServer({
    disabledCommands: ['AUTH'],
    onData(stream, session, fn) {
      stream.resume();
      stream.on('end', () => {
        received.push(session.envelope.rcptTo.map((rcpt) => rcpt.address));
        fn();
      });
    },
    logger: false,
    secure: false
  });
  await pify(server.listen.bind(server))(serverPort);

  // (the web archive's capture index: a capture, none, or an error)
  const archive = new Map();
  const asked = [];
  const cdx = http.createServer((req, res) => {
    const { searchParams } = new URL(req.url, 'http://localhost');
    asked.push(searchParams.get('url'));
    const answer = archive.get(searchParams.get('url'));
    if (answer === 'error') {
      res.writeHead(503);
      res.end('Service Unavailable');
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer ? [['timestamp'], [answer]] : []));
  });
  await pify(cdx.listen.bind(cdx))(await getPort(), '127.0.0.1');
  const { CDX_URL } = getPreviousDomainUse;
  getPreviousDomainUse.CDX_URL = `http://127.0.0.1:${cdx.address().port}/cdx`;

  const cloudflare = createDomainCheckResolvers(t.context.client, logger);
  const { newDomainNoticeEndsAt } = config;
  const created = dayjs().subtract(30, 'day').toDate();

  // (a domain registered 30 days ago, forwarding to our test server, that
  //  Cloudflare does not block; `options.transferred` is a registrar
  //  transfer, `options.record` what it forwards to, `options.created` when
  //  it was registered instead)
  async function addDomain(name, options = {}) {
    const map = new Map();
    map.set(
      `a:${name}`,
      resolver.spoofPacket(name, 'A', [IP_ADDRESS], true, ms('5m'))
    );
    map.set(
      `mx:${name}`,
      resolver.spoofPacket(
        name,
        'MX',
        [{ exchange: IP_ADDRESS, priority: 0 }],
        true
      )
    );
    map.set(
      `txt:${name}`,
      resolver.spoofPacket(
        name,
        'TXT',
        [
          `forward-email-port=${serverPort.toString()}`,
          `forward-email=${options.record || `test@${IP_ADDRESS}`}`
        ],
        true,
        ms('5m')
      )
    );
    await resolver.options.cache.mset(map);
    for (const filtered of [
      cloudflare.familyResolver,
      cloudflare.securityResolver
    ]) {
      await filtered.options.cache.mset(
        new Map([
          [
            `a:${name}`,
            filtered.spoofPacket(name, 'A', [IP_ADDRESS], true, ms('5m'))
          ]
        ])
      );
    }

    await t.context.client.set(
      `whois:${name}`,
      safeStringify({
        found: true,
        status: ['client transfer prohibited'],
        registrar: { id: 1, name: 'Example Registrar, Inc.' },
        ts: {
          created: options.created || created,
          updated: options.created || created,
          expires: dayjs().add(1, 'year').toDate(),
          ...(options.transferred ? { transferred: options.transferred } : {})
        }
      }),
      'PX',
      ms('1d')
    );
  }

  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  async function send(name) {
    const mx = await asyncMxConnect({
      target: IP_ADDRESS,
      port: smtp.server.address().port,
      dnsOptions: {
        resolve: util.callbackify(resolver.resolve.bind(resolver))
      }
    });
    const transporter = nodemailer.createTransport({
      logger,
      host: mx.host,
      port: mx.port,
      connection: mx.socket,
      ignoreTLS: true,
      secure: false,
      tls
    });
    return transporter.sendMail({
      envelope: { from: 'test@test.com', to: `hello@${name}` },
      raw: `
To: hello@${name}
From: test@test.com
Subject: test new domain
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

Hello.
`.trim()
    });
  }

  try {
    //
    // (as on December 1, 2026: new domains on .id, .jp and .ws need a paid
    //  plan, see `config.newDomainNoticeEndsAt`)
    //
    config.newDomainNoticeEndsAt = dayjs().subtract(1, 'day').toDate();

    // (a new name: no capture before it was registered)
    const fresh = `new-${randomUUID().slice(0, 8)}.com`;
    await addDomain(fresh);
    await send(fresh);
    await pWaitFor(() => received.length === 1, { timeout: ms('10s') });
    t.deepEqual(received[0], [`test@${IP_ADDRESS}`]);
    t.true(asked.includes(fresh));
    // (no address is queued for the one-time free plan email unless a limit
    //  is set, see jobs/free-plan-intro.js)
    t.is(await t.context.client.scard(config.freePlanIntroQueue), 0);

    // (.online is an extension the free plan takes: a domain on it that was
    //  registered more than 90 days ago gets mail, as on any other)
    const older = `older-${randomUUID().slice(0, 8)}.online`;
    await addDomain(older, { created: dayjs().subtract(1, 'year').toDate() });
    await send(older);
    await pWaitFor(() => received.length === 2, { timeout: ms('10s') });
    t.deepEqual(received[1], [`test@${IP_ADDRESS}`]);
    t.false(asked.includes(older));

    //
    // (the emails sent to the address its records forward to about a domain,
    //  once sent: why its mail is refused, or will be)
    //
    const toldAbout = (name) =>
      sentEmails.filter(
        (data) =>
          data.message.to === `test@${IP_ADDRESS}` &&
          data.message.subject.includes(name)
      );
    const isTold = (name) => toldAbout(name).length > 0;

    //
    // (before then, a new domain on .id, .jp or .ws gets mail, and the
    //  addresses it forwards to, here by "hello:address", are told once why
    //  it will not)
    //
    config.newDomainNoticeEndsAt = dayjs().add(30, 'day').toDate();
    const soon = `soon-${randomUUID().slice(0, 8)}.id`;
    await addDomain(soon, { record: `hello:test@${IP_ADDRESS}` });
    await send(soon);
    await pWaitFor(() => received.length === 3, { timeout: ms('10s') });
    t.deepEqual(received[2], [`test@${IP_ADDRESS}`]);
    await pWaitFor(() => isTold(soon), { timeout: ms('10s') });
    t.regex(toldAbout(soon)[0].locals.message, /will be refused/);
    config.newDomainNoticeEndsAt = dayjs().subtract(1, 'day').toDate();

    // (a name transferred from another registrar: someone had it before)
    const moved = `moved-${randomUUID().slice(0, 8)}.com`;
    await addDomain(moved, {
      transferred: dayjs().subtract(5, 'day').toDate()
    });
    const transferErr = await t.throwsAsync(send(moved));
    t.is(transferErr.responseCode, 421);
    t.regex(transferErr.message, /it was transferred from another registrar/);
    t.false(asked.includes(moved));
    // (the recipient is told why, once a month: the next case clears that)
    await pWaitFor(() => isTold(moved), { timeout: ms('10s') });
    t.regex(
      toldAbout(moved)[0].locals.message,
      /it was transferred from another registrar/
    );
    const noticeKey = `abuse_prevention:test@${IP_ADDRESS}`;
    await t.context.client.del(noticeKey);

    // (when the archive cannot be asked, its mail is not held, and the
    //  recipient is not told)
    const unknown = `unknown-${randomUUID().slice(0, 8)}.com`;
    archive.set(unknown, 'error');
    await addDomain(unknown);
    config.freePlanIntroLimit = 10;
    await send(unknown);
    await pWaitFor(() => received.length === 4, { timeout: ms('10s') });
    t.deepEqual(received[3], [`test@${IP_ADDRESS}`]);
    // (with a limit set, the address its records forward to is queued for
    //  the one-time email, with the domain it gets mail for)
    await pWaitFor(
      async () =>
        (await t.context.client.sismember(
          config.freePlanIntroQueue,
          `${unknown} test@${IP_ADDRESS}`
        )) === 1,
      { timeout: ms('10s') }
    );
    config.freePlanIntroLimit = 0;
    t.true(asked.includes(unknown));
    t.false(isTold(unknown));

    // (when Cloudflare cannot be asked: its mail is held for now, and the
    //  recipient is told why)
    const unchecked = `unchecked-${randomUUID().slice(0, 8)}.com`;
    await addDomain(unchecked);
    await t.context.client.set(
      `new_domain_dns_error:${unchecked}`,
      '1',
      'PX',
      ms('5m')
    );
    const uncheckedErr = await t.throwsAsync(send(unchecked));
    t.is(uncheckedErr.responseCode, 421);
    t.regex(uncheckedErr.message, /could not be checked for it right now/);
    await pWaitFor(() => isTold(unchecked), { timeout: ms('10s') });
    t.regex(
      toldAbout(unchecked)[0].locals.message,
      /This is a temporary error/
    );

    // (a name in use before: the recipient is told why, also right after
    //  being told of a check that could not finish)
    const reused = `old-${randomUUID().slice(0, 8)}.com`;
    archive.set(reused, '20190314000000');
    await addDomain(reused);
    const err = await t.throwsAsync(send(reused));
    t.is(err.responseCode, 421);
    t.regex(err.message, /it was in use before then/);
    await pWaitFor(() => isTold(reused), { timeout: ms('10s') });
    t.regex(toldAbout(reused)[0].locals.message, /it was in use before then/);

    //
    // (also when its record forwards a name, "hello:address": its mail is
    //  not let through either, and the address is told why, but not one on
    //  the domain itself, nor an odd entry or a webhook with a password)
    //
    await t.context.client.del(noticeKey);
    const named = `named-${randomUUID().slice(0, 8)}.com`;
    archive.set(named, '20190314000000');
    await addDomain(named, {
      record: [
        `admin:admin@${named}`,
        'odd:x@example.net@example.org',
        'hook:https://user:pass@hook.example.com',
        `hello:test@${IP_ADDRESS}`
      ].join(',')
    });
    const namedErr = await t.throwsAsync(send(named));
    t.is(namedErr.responseCode, 421);
    t.regex(namedErr.message, /it was in use before then/);
    await pWaitFor(() => isTold(named), { timeout: ms('10s') });
    t.deepEqual(
      sentEmails
        .filter((data) => data.message.subject.includes(named))
        .map((data) => data.message.to),
      [`test@${IP_ADDRESS}`]
    );

    // (a domain's addresses are told once a month: its records cannot be
    //  changed to have other addresses told)
    await t.context.client.del(noticeKey);
    const againErr = await t.throwsAsync(send(named));
    t.regex(againErr.message, /it was in use before then/);
    await delay(1000);
    t.is(await t.context.client.get(noticeKey), null);
    t.is(toldAbout(named).length, 1);

    // (an extension the free plan never takes, however old the domain: its
    //  mail is refused, and the address it forwards to is told why)
    await t.context.client.del(noticeKey);
    const top = `top-${randomUUID().slice(0, 8)}.top`;
    await addDomain(top, { created: dayjs().subtract(1, 'year').toDate() });
    const topErr = await t.throwsAsync(send(top));
    t.is(topErr.responseCode, 550);
    t.regex(topErr.message, /requires an upgrade to Enhanced Protection/);
    await pWaitFor(() => isTold(top), { timeout: ms('10s') });
    // (of the domain, not of the address the sender picked)
    t.true(
      toldAbout(top)[0].locals.message.startsWith(
        `${top} requires an upgrade to Enhanced Protection`
      )
    );

    // (a domain whose address was told of another domain this month is told
    //  once it can be)
    const later = `later-${randomUUID().slice(0, 8)}.com`;
    archive.set(later, '20190314000000');
    await addDomain(later);
    await t.throwsAsync(send(later));
    await delay(1000);
    t.false(isTold(later));
    await t.context.client.del(noticeKey);
    await t.throwsAsync(send(later));
    await pWaitFor(() => isTold(later), { timeout: ms('10s') });
    t.is(received.length, 4);
  } finally {
    config.newDomainNoticeEndsAt = newDomainNoticeEndsAt;
    config.freePlanIntroLimit = 0;
    getPreviousDomainUse.CDX_URL = CDX_URL;
    await new Promise((resolve) => {
      cdx.close(resolve);
    });
    await server.close();
    await smtp.close();
  }
});

// TODO: checkBounceForSpam logic

//
// backscatter
// - empty MAIL FROM and not backscatter works
// - empty MAIL FROM and on backscatter does not work (`backscatter:$val` key in redis)
//

//
// denylisted
// - value not on denylist works
// - value that is denylisted does not work (`denylist:$val` key in redis)
// - it should error /The $str $val is denylisted by/
//

//
// fingerprint expired
// - get the message fingerprint (same value used for `session.fingerprint`)
// - set the time to 5 days ago
// - it should error /This message has been retried/
//

//
// greylisted
// - can be greylisted by message fingerprint
// - can be greylisted by non-allowlisted domain
// - allowlisted domains are not greylisted
// - it should error /Message was greylisted/
//

//
// is authenticated message
// - spf failure but dkim passing -> OK
// - spf passing but dkim failure -> OK
// - spf hardfail dkim none -> error /has failed SPF validation/
// - dmarc failure -> error /has failed DMARC validation/
//

//
// is arbitrary
// - subject contains "recorded you" /Blocked phrase/
// - paypal scam subject contains "reminder" and From contains "paypal" /ongoing PayPal invoice spam/
// - body contains "bitcoin" and "hacked" /Blocked crypto scam/
// - From is postmaster@outlook.com and subject starts with "Undeliverable: " /onmicrosoft/
// ... and several more (see `#helpers/is-arbitrary` codebase)
//

// silent ban

// spam scanner EICAR test

// adds the following headers
// - X-Report-Abuse-To
// - X-Report-Abuse
// - X-Complaints-To
// - X-Forward-Email-Version
// - X-Forward-Email-Sender

// friendly-from rewrite if necessary

test('catch-all should not receive emails to inactive normal alias with 550 error', async (t) => {
  const smtp = new MX({
    client: t.context.client,
    wsp: t.context.wsp
  });
  const { resolver } = smtp;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  await smtp.listen(port);

  const receivedEmails = [];
  let smtpError = null;

  const serverPort = await getPort();
  const server = new SMTPServer({
    disabledCommands: ['AUTH'],
    onRcptTo(address, session, fn) {
      fn();
    },
    onConnect(session, fn) {
      fn();
    },
    onData(stream, session, fn) {
      const chunks = [];
      const writer = new Writable({
        write(chunk, encoding, fn) {
          chunks.push(chunk);
          fn();
        }
      });
      stream.pipe(writer);
      stream.on('end', () => {
        const buffer = Buffer.concat(chunks);
        receivedEmails.push({
          to: session.envelope.rcptTo,
          from: session.envelope.mailFrom,
          data: buffer.toString()
        });
        fn();
      });
    },
    logger: false,
    secure: false
  });

  // start test smtp server
  await pify(server.listen.bind(server))(serverPort);

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_smtp: true,
      resolver,
      smtp_port: serverPort.toString()
    })
    .create();

  // Create catch-all alias (active)
  await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      name: '*',
      recipients: [`test@${IP_ADDRESS}`],
      is_enabled: true
    })
    .create();

  // Create inactive normal alias with 550 error code
  await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      name: 'inactive',
      recipients: [`inactive@${IP_ADDRESS}`],
      is_enabled: false,
      error_code_if_disabled: 550
    })
    .create();

  // spoof dns records
  const map = new Map();

  // spoof domain A record
  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true)
  );

  // spoof domain MX record
  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );

  // spoof domain TXT record for verification
  map.set(
    `txt:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'TXT',
      [`${config.paidPrefix}${domain.verification_record}`],
      true
    )
  );

  // store spoofed dns cache
  await resolver.options.cache.mset(map);

  // set our local IP to allowlist so message does not get greylisted
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  // Create MX connection and transporter
  const mx = await asyncMxConnect({
    target: IP_ADDRESS,
    port: smtp.server.address().port,
    dnsOptions: {
      // <https://github.com/zone-eu/mx-connect/pull/4>
      resolve: util.callbackify(resolver.resolve.bind(resolver))
    }
  });
  const transporter = nodemailer.createTransport({
    logger,
    debug: true,
    host: mx.host,
    port: mx.port,
    connection: mx.socket,
    ignoreTLS: true,
    secure: false,
    tls
  });

  // Try to send email to inactive@domain.name
  try {
    await transporter.sendMail({
      envelope: {
        from: 'test@test.com',
        to: `inactive@${domain.name}`
      },
      raw: `
To: inactive@${domain.name}
From: test@test.com
Subject: test inactive alias
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

This should get 550 error, not be caught by catch-all
`
    });
    t.fail('Should have thrown 550 error');
  } catch (err) {
    smtpError = err;
  }

  // Should get 550 error and no emails should be received by catch-all
  t.truthy(smtpError);
  t.is(smtpError.responseCode, 550);
  t.is(
    receivedEmails.length,
    0,
    'Catch-all should not receive emails for inactive aliases with 550 error'
  );

  await server.close();
  await smtp.close();
});

test('free plan catch-all should not receive emails to inactive regex alias with 250 error', async (t) => {
  const smtp = new MX({
    client: t.context.client,
    wsp: t.context.wsp
  });
  const { resolver } = smtp;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  await smtp.listen(port);

  const receivedEmails = [];
  let smtpError = null;

  const serverPort = await getPort();
  const server = new SMTPServer({
    disabledCommands: ['AUTH'],
    onRcptTo(address, session, fn) {
      fn();
    },
    onConnect(session, fn) {
      fn();
    },
    onData(stream, session, fn) {
      const chunks = [];
      const writer = new Writable({
        write(chunk, encoding, fn) {
          chunks.push(chunk);
          fn();
        }
      });
      stream.pipe(writer);
      stream.on('end', () => {
        const buffer = Buffer.concat(chunks);
        receivedEmails.push({
          to: session.envelope.rcptTo,
          from: session.envelope.mailFrom,
          data: buffer.toString()
        });
        fn();
      });
    },
    logger: false,
    secure: false
  });

  // start test smtp server
  await pify(server.listen.bind(server))(serverPort);

  const user = await t.context.userFactory
    .withState({
      plan: 'free'
    })
    .create();

  const domain = await t.context.domainFactory
    .withState({
      // NOTE: free plan must be of a specific list of goodDomains
      // <https://github.com/ngneat/falso/blob/96a9c101ffbcc150e698a3f56e8cc18f734020b5/packages/falso/src/lib/domain-name.ts#L22>
      name: `${falso.randWord()}.${_.sample(config.goodDomains)}`,
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      resolver
    })
    .create();

  // spoof dns records
  const map = new Map();

  // spoof domain A record
  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true, ms('5m'))
  );

  // spoof domain MX record
  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true
    )
  );

  // spoof domain TXT record for verification
  map.set(
    `txt:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'TXT',
      [
        // Set custom port
        `forward-email-port=${serverPort.toString()}`,
        // Create catch-all alias (active)
        `forward-email=test@${IP_ADDRESS}`,
        // Create inactive regex alias with 250 error code (quiet reject)
        `forward-email=!/^(spam|bogus)$/:spam@${IP_ADDRESS}`
      ],
      true,
      ms('5m')
    )
  );

  // store spoofed dns cache
  await resolver.options.cache.mset(map);

  // set our local IP to allowlist so message does not get greylisted
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  // Create MX connection and transporter
  const mx = await asyncMxConnect({
    target: IP_ADDRESS,
    port: smtp.server.address().port,
    dnsOptions: {
      // <https://github.com/zone-eu/mx-connect/pull/4>
      resolve: util.callbackify(resolver.resolve.bind(resolver))
    }
  });
  const transporter = nodemailer.createTransport({
    logger,
    debug: true,
    host: mx.host,
    port: mx.port,
    connection: mx.socket,
    ignoreTLS: true,
    secure: false,
    tls
  });

  // Try to send email to spam@domain.name (matches regex but alias is inactive)
  try {
    await transporter.sendMail({
      envelope: {
        from: 'test@test.com',
        to: `spam@${domain.name}`
      },
      raw: `
To: spam@${domain.name}
From: test@test.com
Subject: test inactive regex alias
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

This should get 250 quiet reject, not be caught by catch-all
`
    });
    // 250 is a success code, so this should not throw
  } catch (err) {
    smtpError = err;
  }

  // Should get 250 (quiet reject) and no emails should be received by catch-all
  t.falsy(smtpError, 'Should not throw error for 250 quiet reject');
  t.is(
    receivedEmails.length,
    0,
    'Catch-all should not receive emails for inactive regex aliases with 250 error'
  );

  await server.close();
  await smtp.close();
});

test('paid plan catch-all should not receive emails to inactive regex alias with 250 error', async (t) => {
  const smtp = new MX({
    client: t.context.client,
    wsp: t.context.wsp
  });
  const { resolver } = smtp;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  await smtp.listen(port);

  const receivedEmails = [];
  let smtpError = null;

  const serverPort = await getPort();
  const server = new SMTPServer({
    disabledCommands: ['AUTH'],
    onRcptTo(address, session, fn) {
      fn();
    },
    onConnect(session, fn) {
      fn();
    },
    onData(stream, session, fn) {
      const chunks = [];
      const writer = new Writable({
        write(chunk, encoding, fn) {
          chunks.push(chunk);
          fn();
        }
      });
      stream.pipe(writer);
      stream.on('end', () => {
        const buffer = Buffer.concat(chunks);
        receivedEmails.push({
          to: session.envelope.rcptTo,
          from: session.envelope.mailFrom,
          data: buffer.toString()
        });
        fn();
      });
    },
    logger: false,
    secure: false
  });

  // start test smtp server
  await pify(server.listen.bind(server))(serverPort);

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_smtp: true,
      resolver,
      smtp_port: serverPort.toString()
    })
    .create();

  // Create catch-all alias (active)
  await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      name: '*',
      recipients: [`test@${IP_ADDRESS}`],
      is_enabled: true
    })
    .create();

  // Create inactive regex alias with 250 error code (quiet reject)
  await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      name: '/^(spam|bogus)$/',
      recipients: [`spam@${IP_ADDRESS}`],
      is_enabled: false,
      error_code_if_disabled: 250
    })
    .create();

  // spoof dns records
  const map = new Map();

  // spoof domain A record
  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true)
  );

  // spoof domain MX record
  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );

  // spoof domain TXT record for verification
  map.set(
    `txt:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'TXT',
      [`${config.paidPrefix}${domain.verification_record}`],
      true
    )
  );

  // store spoofed dns cache
  await resolver.options.cache.mset(map);

  // set our local IP to allowlist so message does not get greylisted
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  // Create MX connection and transporter
  const mx = await asyncMxConnect({
    target: IP_ADDRESS,
    port: smtp.server.address().port,
    dnsOptions: {
      // <https://github.com/zone-eu/mx-connect/pull/4>
      resolve: util.callbackify(resolver.resolve.bind(resolver))
    }
  });
  const transporter = nodemailer.createTransport({
    logger,
    debug: true,
    host: mx.host,
    port: mx.port,
    connection: mx.socket,
    ignoreTLS: true,
    secure: false,
    tls
  });

  // Try to send email to spam@domain.name (matches regex but alias is inactive)
  try {
    await transporter.sendMail({
      envelope: {
        from: 'test@test.com',
        to: `spam@${domain.name}`
      },
      raw: `
To: spam@${domain.name}
From: test@test.com
Subject: test inactive regex alias
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

This should get 250 quiet reject, not be caught by catch-all
`
    });
    // 250 is a success code, so this should not throw
  } catch (err) {
    smtpError = err;
  }

  // Should get 250 (quiet reject) and no emails should be received by catch-all
  t.falsy(smtpError, 'Should not throw error for 250 quiet reject');
  t.is(
    receivedEmails.length,
    0,
    'Catch-all should not receive emails for inactive regex aliases with 250 error'
  );

  await server.close();
  await smtp.close();
});

test('domain denylist takes precedence over unauthenticated Gmail rejection', async (t) => {
  const smtp = new MX({
    client: t.context.client,
    wsp: t.context.wsp
  });
  const { resolver } = smtp;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  await smtp.listen(port);

  const receivedEmails = [];
  let smtpError = null;

  const serverPort = await getPort();
  const server = new SMTPServer({
    disabledCommands: ['AUTH'],
    onRcptTo(address, session, fn) {
      fn();
    },
    onConnect(session, fn) {
      fn();
    },
    onData(stream, session, fn) {
      const chunks = [];
      const writer = new Writable({
        write(chunk, encoding, fn) {
          chunks.push(chunk);
          fn();
        }
      });
      stream.pipe(writer);
      stream.on('end', () => {
        const buffer = Buffer.concat(chunks);
        receivedEmails.push({
          to: session.envelope.rcptTo,
          from: session.envelope.mailFrom,
          data: buffer.toString()
        });
        fn();
      });
    },
    logger: false,
    secure: false
  });

  // start test smtp server
  await pify(server.listen.bind(server))(serverPort);

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_smtp: true,
      resolver,
      smtp_port: serverPort.toString(),
      // Add specific email to denylist
      denylist: ['spammer@gmail.com']
    })
    .create();

  // Create alias to receive emails
  await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      name: 'test',
      recipients: [`test@${IP_ADDRESS}`],
      is_enabled: true
    })
    .create();

  // spoof dns records
  const map = new Map();

  // spoof domain A record
  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true)
  );

  // spoof domain MX record
  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );

  // spoof domain TXT record for verification
  map.set(
    `txt:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'TXT',
      [`${config.paidPrefix}${domain.verification_record}`],
      true
    )
  );

  // Spoof gmail.com hostname resolution
  const fakeGmailHostname = 'mail-io1-xd48.google.com';
  map.set(
    `ptr:${IP_ADDRESS}`,
    resolver.spoofPacket(IP_ADDRESS, 'PTR', [fakeGmailHostname], true)
  );

  // store spoofed dns cache
  await resolver.options.cache.mset(map);

  // set our local IP to allowlist so message does not get greylisted
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  // Create MX connection and transporter
  const mx = await asyncMxConnect({
    target: IP_ADDRESS,
    port: smtp.server.address().port,
    dnsOptions: {
      // <https://github.com/zone-eu/mx-connect/pull/4>
      resolve: util.callbackify(resolver.resolve.bind(resolver))
    }
  });
  const transporter = nodemailer.createTransport({
    logger,
    debug: true,
    host: mx.host,
    port: mx.port,
    connection: mx.socket,
    ignoreTLS: true,
    secure: false,
    tls
  });

  // Try to send email from denylisted email address
  try {
    await transporter.sendMail({
      envelope: {
        from: 'spammer@gmail.com',
        to: `test@${domain.name}`
      },
      raw: `
To: test@${domain.name}
From: spammer@gmail.com
Subject: test denylist
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

This should be blocked by denylist
`
    });
    t.fail('Should have thrown denylist error');
  } catch (err) {
    smtpError = err;
  }

  // The sender denylist must retain precedence over the Gmail-specific
  // authentication rejection that would otherwise apply to this message.
  t.truthy(smtpError);
  t.regex(smtpError.message, /denylisted/i);

  // A different, non-denylisted Gmail sender on the identical connection path
  // must still be rejected by the Gmail impersonation mitigation.
  let authenticationError = null;
  const authenticationMx = await asyncMxConnect({
    target: IP_ADDRESS,
    port: smtp.server.address().port,
    dnsOptions: {
      resolve: util.callbackify(resolver.resolve.bind(resolver))
    }
  });
  const authenticationTransporter = nodemailer.createTransport({
    logger,
    debug: true,
    host: authenticationMx.host,
    port: authenticationMx.port,
    connection: authenticationMx.socket,
    ignoreTLS: true,
    secure: false,
    tls
  });

  try {
    await authenticationTransporter.sendMail({
      envelope: {
        from: 'not-denylisted@gmail.com',
        to: `test@${domain.name}`
      },
      raw: `
To: test@${domain.name}
From: not-denylisted@gmail.com
Subject: test Gmail authentication rejection
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

This should be blocked by the Gmail impersonation mitigation
`
    });
    t.fail('Should have thrown Gmail authentication error');
  } catch (err) {
    authenticationError = err;
  }

  t.truthy(authenticationError);
  t.regex(authenticationError.message, /no passing authentication aligned/i);
  t.is(
    receivedEmails.length,
    0,
    'Neither denylisted nor unauthenticated Gmail mail should be received'
  );

  // Clear the PTR spoof so it does not bleed into subsequent tests via the
  // shared Tangerine Redis cache (prefixed 'tangerine:').
  await t.context.client.del(`tangerine:ptr:${IP_ADDRESS}`);

  await server.close();
  await smtp.close();
});

test('domain denylist should block conventional and compound public-suffix senders', async (t) => {
  const smtp = new MX({
    client: t.context.client,
    wsp: t.context.wsp
  });
  const { resolver } = smtp;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  await smtp.listen(port);

  const receivedEmails = [];
  let smtpError = null;

  const serverPort = await getPort();
  const server = new SMTPServer({
    disabledCommands: ['AUTH'],
    onRcptTo(address, session, fn) {
      fn();
    },
    onConnect(session, fn) {
      fn();
    },
    onData(stream, session, fn) {
      const chunks = [];
      const writer = new Writable({
        write(chunk, encoding, fn) {
          chunks.push(chunk);
          fn();
        }
      });
      stream.pipe(writer);
      stream.on('end', () => {
        const buffer = Buffer.concat(chunks);
        receivedEmails.push({
          to: session.envelope.rcptTo,
          from: session.envelope.mailFrom,
          data: buffer.toString()
        });
        fn();
      });
    },
    logger: false,
    secure: false
  });

  // start test smtp server
  await pify(server.listen.bind(server))(serverPort);

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_smtp: true,
      resolver,
      smtp_port: serverPort.toString(),
      // Add a conventional domain, compound public suffixes, a wildcard domain
      // and a subdomain to the denylist
      denylist: [
        'spam-domain.com',
        '*.gov.co',
        '*.gov.br',
        '*.spam-wildcard.com',
        'mail.spam-sub.com'
      ]
    })
    .create();

  // Create alias to receive emails
  await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      name: 'test',
      recipients: [`test@${IP_ADDRESS}`],
      is_enabled: true
    })
    .create();

  // spoof dns records
  const map = new Map();

  // spoof domain A record
  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true)
  );

  // spoof domain MX record
  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );

  // spoof domain TXT record for verification
  map.set(
    `txt:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'TXT',
      [`${config.paidPrefix}${domain.verification_record}`],
      true
    )
  );

  // store spoofed dns cache
  await resolver.options.cache.mset(map);

  // set our local IP to allowlist so message does not get greylisted
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  // A rejected SMTP transaction closes its connection, so each expected 550
  // assertion uses a fresh MX connection rather than reusing a closed socket.
  const createTransporter = async () => {
    const mx = await asyncMxConnect({
      target: IP_ADDRESS,
      port: smtp.server.address().port,
      dnsOptions: {
        // <https://github.com/zone-eu/mx-connect/pull/4>
        resolve: util.callbackify(resolver.resolve.bind(resolver))
      }
    });

    return nodemailer.createTransport({
      logger,
      debug: true,
      host: mx.host,
      port: mx.port,
      connection: mx.socket,
      ignoreTLS: true,
      secure: false,
      tls
    });
  };

  const transporter = await createTransporter();

  // Try to send email from denylisted domain
  try {
    await transporter.sendMail({
      envelope: {
        from: 'anyone@spam-domain.com',
        to: `test@${domain.name}`
      },
      raw: `
To: test@${domain.name}
From: anyone@spam-domain.com
Subject: test denylist domain
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

This should be blocked by denylist
`
    });
    t.fail('Should have thrown denylist error');
  } catch (err) {
    smtpError = err;
  }

  // Should get denylist error
  t.truthy(smtpError);
  t.regex(smtpError.message, /denylisted/i);

  // The model must retain and the MX path must enforce compound public suffix
  // rules in addition to conventional domain entries.
  // (a domain entry, as `*.spam-wildcard.com` is saved, covers the domain
  // and its subdomains)
  for (const sender of [
    'agency@department.gov.co',
    'agency@department.gov.br',
    'anyone@spam-wildcard.com',
    'anyone@news.spam-wildcard.com',
    'anyone@deep.mail.spam-sub.com'
  ]) {
    smtpError = null;
    const transporter = await createTransporter();
    try {
      await transporter.sendMail({
        envelope: {
          from: sender,
          to: `test@${domain.name}`
        },
        raw: `
To: test@${domain.name}
From: ${sender}
Subject: test denylist public suffix
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

This should be blocked by a compound public-suffix denylist rule
`
      });
      t.fail(`Should have rejected ${sender}`);
    } catch (err) {
      smtpError = err;
    }

    t.truthy(smtpError);
    t.regex(smtpError.message, /denylisted/i);
  }

  t.is(
    receivedEmails.length,
    0,
    'Email from denylisted domain or public suffix should not be received'
  );

  await server.close();
  await smtp.close();
});

test('domain allowlist should permit a compound public-suffix sender', async (t) => {
  const smtp = new MX({
    client: t.context.client,
    wsp: t.context.wsp
  });
  const { resolver } = smtp;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  await smtp.listen(port);

  const receivedEmails = [];

  const serverPort = await getPort();
  const server = new SMTPServer({
    disabledCommands: ['AUTH'],
    onRcptTo(address, session, fn) {
      fn();
    },
    onConnect(session, fn) {
      fn();
    },
    onData(stream, session, fn) {
      const chunks = [];
      const writer = new Writable({
        write(chunk, encoding, fn) {
          chunks.push(chunk);
          fn();
        }
      });
      stream.pipe(writer);
      stream.on('end', () => {
        const buffer = Buffer.concat(chunks);
        receivedEmails.push({
          to: session.envelope.rcptTo,
          from: session.envelope.mailFrom,
          data: buffer.toString()
        });
        fn();
      });
    },
    logger: false,
    secure: false
  });

  // start test smtp server
  await pify(server.listen.bind(server))(serverPort);

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_smtp: true,
      resolver,
      smtp_port: serverPort.toString(),
      // A matching compound public-suffix rule must permit delivery.
      allowlist: ['*.gov.co']
    })
    .create();

  // Create alias to receive emails
  await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      name: 'test',
      recipients: [`test@${IP_ADDRESS}`],
      is_enabled: true
    })
    .create();

  // spoof dns records
  const map = new Map();

  // spoof domain A record
  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true)
  );

  // spoof domain MX record
  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );

  // spoof domain TXT record for verification
  map.set(
    `txt:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'TXT',
      [`${config.paidPrefix}${domain.verification_record}`],
      true
    )
  );

  // store spoofed dns cache
  await resolver.options.cache.mset(map);

  // set our local IP to allowlist so message does not get greylisted
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  // Create MX connection and transporter
  const mx = await asyncMxConnect({
    target: IP_ADDRESS,
    port: smtp.server.address().port,
    dnsOptions: {
      // <https://github.com/zone-eu/mx-connect/pull/4>
      resolve: util.callbackify(resolver.resolve.bind(resolver))
    }
  });
  const transporter = nodemailer.createTransport({
    logger,
    debug: true,
    host: mx.host,
    port: mx.port,
    connection: mx.socket,
    ignoreTLS: true,
    secure: false,
    tls
  });

  // Send from a subdomain that matches the compound public-suffix allowlist.
  await transporter.sendMail({
    envelope: {
      from: 'legitimate@department.gov.co',
      to: `test@${domain.name}`
    },
    raw: `
To: test@${domain.name}
From: legitimate@department.gov.co
Subject: test compound public-suffix allowlist
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

This should be allowed through the compound public-suffix allowlist
`
  });

  // Wait a bit for email to be processed
  await pWaitFor(() => receivedEmails.length > 0, { timeout: ms('10s') });

  // Should receive the email
  t.is(
    receivedEmails.length,
    1,
    'Email from compound public-suffix allowlist should be received'
  );

  await server.close();
  await smtp.close();
});

//
// Minimal raw SMTP client so a test can greet with legacy "HELO" (nodemailer
// always sends EHLO first). Sends each command once the previous reply is
// complete and resolves with the server's reply to each command.
//
function sendRawSMTP({ host, port, commands }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const replies = [];
    let buffer = '';
    let lines = [];
    let step = -1;

    const finish = (err) => {
      socket.removeAllListeners();
      socket.destroy();
      if (err) reject(err);
      else resolve(replies);
    };

    socket.setTimeout(ms('30s'), () =>
      finish(new Error('Timed out waiting for SMTP response'))
    );
    socket.on('error', finish);
    socket.on('close', () => finish());
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      let index = buffer.indexOf('\r\n');
      while (index !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        lines.push(line);
        // a reply is complete once a line has a space after the status code
        if (/^\d{3} /.test(line)) {
          const reply = {
            command: step === -1 ? 'CONNECT' : commands[step],
            code: Number.parseInt(line.slice(0, 3), 10),
            text: lines.join('\n')
          };
          lines = [];
          replies.push(reply);
          step++;
          if (step >= commands.length) return finish();
          socket.write(`${commands[step]}\r\n`);
        }

        index = buffer.indexOf('\r\n');
      }
    });
  });
}

test('rejects unauthenticated legacy HELO spoofing from a generic cloud reverse hostname', async (t) => {
  const smtp = new MX({
    client: t.context.client,
    wsp: t.context.wsp
  });
  const { resolver } = smtp;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  await smtp.listen(port);

  //
  // The test client connects from a non-public address, which the MX treats
  // as an allowlisted local host, so the public address of the sending cloud
  // VM is presented to this test instance instead: the connection hook sees
  // it when it performs the reverse DNS lookup and allowlist checks, and the
  // client then issues smtp-server's XCLIENT extension (enabled on this
  // instance only) so the SMTP transaction carries the same address.
  //
  const spoofedAddress = '35.196.140.60';
  smtp.server.options.useXClient = true;
  const { onConnect } = smtp.server;
  smtp.server.onConnect = (session, fn) => {
    session.remoteAddress = spoofedAddress;
    return onConnect(session, fn);
  };

  const receivedEmails = [];

  const serverPort = await getPort();
  const server = new SMTPServer({
    disabledCommands: ['AUTH'],
    onRcptTo(address, session, fn) {
      fn();
    },
    onConnect(session, fn) {
      fn();
    },
    onData(stream, session, fn) {
      const chunks = [];
      const writer = new Writable({
        write(chunk, encoding, fn) {
          chunks.push(chunk);
          fn();
        }
      });
      stream.pipe(writer);
      stream.on('end', () => {
        const buffer = Buffer.concat(chunks);
        receivedEmails.push({
          to: session.envelope.rcptTo,
          from: session.envelope.mailFrom,
          data: buffer.toString()
        });
        fn();
      });
    },
    logger: false,
    secure: false
  });

  // start test smtp server
  await pify(server.listen.bind(server))(serverPort);

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_smtp: true,
      resolver,
      smtp_port: serverPort.toString()
    })
    .create();

  await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      name: 'test',
      recipients: [`test@${IP_ADDRESS}`],
      is_enabled: true
    })
    .create();

  //
  // The impersonated From domain: SPF that does not authorize the sender
  // (softfail) and DMARC p=none, which is the profile of the domains abused by
  // this campaign (no enforcing policy means no policy-based rejection).
  //
  const spoofedDomain = 'spoofed-victim-brand.com';

  //
  // The sending address is a Google Cloud VM with the provider's generated
  // reverse DNS (<reversed octets>.bc.googleusercontent.com), and the
  // provider's root domain is on the connection allowlist exactly as in
  // production, where the popularity-based allowlist job adds it. This is what
  // lets the campaign bypass greylisting and the other allowlist-gated checks.
  //
  const genericHostname = `${spoofedAddress
    .split('.')
    .reverse()
    .join('.')}.bc.googleusercontent.com`;

  // spoof dns records
  const map = new Map();
  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true)
  );
  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );
  map.set(
    `txt:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'TXT',
      [`${config.paidPrefix}${domain.verification_record}`],
      true
    )
  );
  map.set(
    `txt:${spoofedDomain}`,
    resolver.spoofPacket(
      spoofedDomain,
      'TXT',
      ['v=spf1 ip4:203.0.113.5 ~all'],
      true
    )
  );
  map.set(
    `txt:_dmarc.${spoofedDomain}`,
    resolver.spoofPacket(
      `_dmarc.${spoofedDomain}`,
      'TXT',
      ['v=DMARC1; p=none;'],
      true
    )
  );
  // reverse DNS is resolved as a PTR query on the in-addr.arpa name
  const arpaName = `${spoofedAddress
    .split('.')
    .reverse()
    .join('.')}.in-addr.arpa`;
  map.set(
    `ptr:${arpaName}`,
    resolver.spoofPacket(arpaName, 'PTR', [genericHostname], true)
  );
  //
  // The provider-generated reverse hostname forward-confirms (its A record is
  // the connecting address), exactly as real cloud PTRs do: the provider
  // controls both the reverse zone and the forward zone. This is required for
  // the connection to be treated as allowlisted via the provider root domain
  // (only a forward-confirmed reverse hostname is trusted, FCrDNS), which is
  // what lets the campaign bypass greylisting and reach this rule directly.
  //
  map.set(
    `a:${genericHostname}`,
    resolver.spoofPacket(genericHostname, 'A', [spoofedAddress], true)
  );
  await resolver.options.cache.mset(map);

  // only the provider root domain is allowlisted (not the address itself)
  await t.context.client.del(`allowlist:${spoofedAddress}`);
  await t.context.client.set('allowlist:googleusercontent.com', true);

  // each attempt is a distinct message so message fingerprinting does not
  // treat it as a redelivery of a previous attempt
  let attempt = 0;
  const createRaw = () => `
From: "Top US Neurologist" <support@${spoofedDomain}>
To: test@${domain.name}
Subject: 45 days to reverse memory loss without injections
Message-ID: <0747b914d6e74981b0de1580243b8c${++attempt}@${spoofedDomain}>
Date: ${new Date().toUTCString()}
MIME-Version: 1.0
Content-Type: text/html; charset=utf-8

<html><body><p>Unauthenticated spoofed message ${attempt}</p></body></html>
`;

  //
  // The client greets as the impersonated domain (as in the campaign), using
  // either the legacy HELO or the ESMTP EHLO command.
  //
  const send = async (greetingCommand) => {
    const raw = createRaw();
    const replies = await sendRawSMTP({
      host: IP_ADDRESS,
      port: smtp.server.address().port,
      commands: [
        `XCLIENT ADDR=${spoofedAddress}`,
        `${greetingCommand} ${spoofedDomain}`,
        `MAIL FROM:<support@${spoofedDomain}>`,
        `RCPT TO:<test@${domain.name}>`,
        'DATA',
        `${raw.trim().replace(/\r?\n/g, '\r\n')}\r\n.`,
        'QUIT'
      ]
    });
    // the reply to the message body follows the 354 reply to DATA
    const index = replies.findIndex((reply) => reply.command === 'DATA');
    t.true(index !== -1, 'DATA command should have been sent');
    t.is(replies[index].code, 354);
    t.truthy(replies[index + 1]);
    return replies[index + 1];
  };

  // counters are kept per UTC arrival date
  const counter = async (name) => {
    const dates = new Set([
      new Date().toISOString().split('T')[0],
      new Date(Date.now() - ms('1m')).toISOString().split('T')[0]
    ]);
    let total = 0;
    for (const date of dates) {
      const value = await t.context.client.get(`${name}:${date}`);
      total += Number.parseInt(value, 10) || 0;
    }

    return total;
  };

  const { genericRdnsSpamMonitorOnly } = config;
  try {
    // scenarios 1-4 exercise enforcement (the default configuration);
    // monitor-only mode is covered by scenario 5
    config.genericRdnsSpamMonitorOnly = false;

    //
    // 1. legacy HELO, no DKIM, SPF softfail, DMARC p=none, generic reverse
    //    DNS on an allowlisted provider root domain -> temporarily rejected
    //    with 421 (so a legitimate sender keeps retrying if the rule is
    //    ever rolled back)
    //
    const rejection = await send('HELO');
    t.is(rejection.code, 421);
    t.regex(rejection.text, /legacy helo greeting/i);
    t.regex(rejection.text, /generic \(provider-generated\) reverse dns/i);
    t.is(receivedEmails.length, 0);
    t.is(await counter('generic_rdns_spam_prevented'), 1);

    //
    // 2. the identical message greeted with EHLO is outside this rule and
    //    must continue through the normal (non-enforcing DMARC) path
    //
    const acceptance = await send('EHLO');
    t.is(acceptance.code, 250);
    await pWaitFor(() => receivedEmails.length > 0, { timeout: ms('10s') });
    t.is(receivedEmails.length, 1);

    //
    // 3. legacy HELO from the same generic host is still accepted once the
    //    From domain's SPF record authorizes the sending address
    //
    await resolver.options.cache.mset(
      new Map([
        [
          `txt:${spoofedDomain}`,
          resolver.spoofPacket(
            spoofedDomain,
            'TXT',
            [`v=spf1 ip4:${spoofedAddress} ~all`],
            true
          )
        ]
      ])
    );
    const authorization = await send('HELO');
    t.is(authorization.code, 250);
    await pWaitFor(() => receivedEmails.length > 1, { timeout: ms('10s') });
    t.is(receivedEmails.length, 2);

    //
    // 4. an explicit allowlist entry for the sending address itself (which is
    //    shadowed by the provider root domain match at connection time) is
    //    honored even for the unauthenticated legacy HELO message
    //
    await resolver.options.cache.mset(
      new Map([
        [
          `txt:${spoofedDomain}`,
          resolver.spoofPacket(
            spoofedDomain,
            'TXT',
            ['v=spf1 ip4:203.0.113.5 ~all'],
            true
          )
        ]
      ])
    );
    await t.context.client.set(`allowlist:${spoofedAddress}`, true);
    const exemption = await send('HELO');
    t.is(exemption.code, 250);
    await pWaitFor(() => receivedEmails.length > 2, { timeout: ms('10s') });
    t.is(receivedEmails.length, 3);
    await t.context.client.del(`allowlist:${spoofedAddress}`);

    //
    // 5. in monitor-only mode the same message is logged and
    //    counted but still delivered
    //
    config.genericRdnsSpamMonitorOnly = true;
    const monitored = await send('HELO');
    t.is(monitored.code, 250);
    await pWaitFor(() => receivedEmails.length > 3, { timeout: ms('10s') });
    t.is(receivedEmails.length, 4);
    t.is(await counter('generic_rdns_spam_monitored'), 1);
    t.is(await counter('generic_rdns_spam_prevented'), 1);
  } finally {
    config.genericRdnsSpamMonitorOnly = genericRdnsSpamMonitorOnly;

    // Clear the spoofed records and allowlist entries so they do not bleed
    // into subsequent tests via the shared Tangerine Redis cache.
    await t.context.client.del(`tangerine:ptr:${arpaName}`);
    await t.context.client.del(`tangerine:a:${genericHostname}`);
    await t.context.client.del(`tangerine:txt:${spoofedDomain}`);
    await t.context.client.del(`tangerine:txt:_dmarc.${spoofedDomain}`);
    await t.context.client.del('allowlist:googleusercontent.com');
    await t.context.client.del(`allowlist:${spoofedAddress}`);

    await server.close();
    await smtp.close();
  }
});

test('rejects unauthenticated mail from a host without confirmed reverse DNS that SPF disavows', async (t) => {
  const smtp = new MX({
    client: t.context.client,
    wsp: t.context.wsp
  });
  const { resolver } = smtp;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  await smtp.listen(port);

  //
  // The sending address is presented to the connection hook (which performs
  // the reverse DNS lookup) and then to the SMTP transaction through
  // smtp-server's XCLIENT extension, as in the generic reverse DNS test above.
  //
  const spoofedAddress = '34.120.45.67';
  smtp.server.options.useXClient = true;
  const { onConnect } = smtp.server;
  smtp.server.onConnect = (session, fn) => {
    session.remoteAddress = spoofedAddress;
    return onConnect(session, fn);
  };

  const receivedEmails = [];

  const serverPort = await getPort();
  const server = new SMTPServer({
    disabledCommands: ['AUTH'],
    onRcptTo(address, session, fn) {
      fn();
    },
    onConnect(session, fn) {
      fn();
    },
    onData(stream, session, fn) {
      const chunks = [];
      const writer = new Writable({
        write(chunk, encoding, fn) {
          chunks.push(chunk);
          fn();
        }
      });
      stream.pipe(writer);
      stream.on('end', () => {
        receivedEmails.push(Buffer.concat(chunks).toString());
        fn();
      });
    },
    logger: false,
    secure: false
  });
  await pify(server.listen.bind(server))(serverPort);

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_smtp: true,
      resolver,
      smtp_port: serverPort.toString()
    })
    .create();

  await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      name: 'test',
      recipients: [`test@${IP_ADDRESS}`],
      is_enabled: true
    })
    .create();

  // the From domain: SPF that does not authorize the sender (softfail) and
  // DMARC p=none
  const spoofedDomain = 'small-office-domain.com';
  const ptrHostname = 'host-67.ptr-provider.net';
  const arpaName = `${spoofedAddress
    .split('.')
    .reverse()
    .join('.')}.in-addr.arpa`;

  const map = new Map();
  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true)
  );
  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );
  map.set(
    `txt:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'TXT',
      [`${config.paidPrefix}${domain.verification_record}`],
      true
    )
  );
  map.set(
    `txt:${spoofedDomain}`,
    resolver.spoofPacket(
      spoofedDomain,
      'TXT',
      ['v=spf1 ip4:203.0.113.5 ~all'],
      true
    )
  );
  map.set(
    `txt:_dmarc.${spoofedDomain}`,
    resolver.spoofPacket(
      `_dmarc.${spoofedDomain}`,
      'TXT',
      ['v=DMARC1; p=none;'],
      true
    )
  );
  // the PTR hostname does not resolve back to the sending address
  map.set(
    `ptr:${arpaName}`,
    resolver.spoofPacket(arpaName, 'PTR', [ptrHostname], true)
  );
  map.set(
    `a:${ptrHostname}`,
    resolver.spoofPacket(ptrHostname, 'A', ['203.0.113.80'], true)
  );
  await resolver.options.cache.mset(map);

  // the address was greylisted long enough ago to be let through
  const greylistKey = getGreylistKey(spoofedAddress);
  await t.context.client.set(
    greylistKey,
    Date.now() - config.greylistTimeout - ms('1m'),
    'PX',
    config.greylistTtlMs
  );
  await t.context.client.del(`allowlist:${spoofedAddress}`);

  let attempt = 0;
  const send = async (helo = ptrHostname) => {
    attempt++;
    const raw = `
From: Mailbox Team <noreply@${spoofedDomain}>
To: test@${domain.name}
Subject: Mailbox notice
Message-ID: <c3a1f0e2${attempt}@${spoofedDomain}>
Date: ${new Date().toUTCString()}
MIME-Version: 1.0
Content-Type: text/plain; charset=utf-8

Unauthenticated message (${attempt}).
`;
    const replies = await sendRawSMTP({
      host: IP_ADDRESS,
      port: smtp.server.address().port,
      commands: [
        `XCLIENT ADDR=${spoofedAddress}`,
        `EHLO ${helo}`,
        `MAIL FROM:<noreply@${spoofedDomain}>`,
        `RCPT TO:<test@${domain.name}>`,
        'DATA',
        `${raw.trim().replace(/\r?\n/g, '\r\n')}\r\n.`,
        'QUIT'
      ]
    });
    const index = replies.findIndex((reply) => reply.command === 'DATA');
    t.true(index !== -1, 'DATA command should have been sent');
    t.is(replies[index].code, 354);
    return replies[index + 1];
  };

  const counter = async (name) => {
    let total = 0;
    for (const date of new Set([
      new Date().toISOString().split('T')[0],
      new Date(Date.now() - ms('1m')).toISOString().split('T')[0]
    ])) {
      total +=
        Number.parseInt(await t.context.client.get(`${name}:${date}`), 10) || 0;
    }

    return total;
  };

  const { unconfirmedRdnsSpamMonitorOnly } = config;
  try {
    config.unconfirmedRdnsSpamMonitorOnly = false;

    // 1. a PTR hostname that resolves elsewhere, no DKIM, SPF softfail
    const rejection = await send();
    t.is(rejection.code, 421);
    t.regex(
      rejection.text,
      /neither a reverse dns \(ptr\) record nor a helo hostname/i
    );
    t.is(receivedEmails.length, 0);
    t.is(await counter('unconfirmed_rdns_spam_prevented'), 1);

    // 2. no PTR record at all
    await t.context.client.del(`tangerine:ptr:${arpaName}`);
    await resolver.options.cache.mset(
      new Map([
        [`ptr:${arpaName}`, resolver.spoofPacket(arpaName, 'PTR', [], true)]
      ])
    );
    const noPtr = await send();
    t.is(noPtr.code, 421);
    t.is(receivedEmails.length, 0);
    t.is(await counter('unconfirmed_rdns_spam_prevented'), 2);

    // 3. accepted from a server that greets with a hostname resolving to it
    //    (a real server that is only missing its PTR record)
    await resolver.options.cache.mset(
      new Map([
        [
          'a:smtp.sender-company.com',
          resolver.spoofPacket(
            'smtp.sender-company.com',
            'A',
            [spoofedAddress],
            true
          )
        ]
      ])
    );
    const namedHelo = await send('smtp.sender-company.com');
    t.is(namedHelo.code, 250);
    await pWaitFor(() => receivedEmails.length === 1, { timeout: ms('10s') });
    t.is(await counter('unconfirmed_rdns_spam_prevented'), 2);

    // 4. an address literal HELO is not a hostname that checks out
    const literalHelo = await send(`[${spoofedAddress}]`);
    t.is(literalHelo.code, 421);
    t.is(receivedEmails.length, 1);
    t.is(await counter('unconfirmed_rdns_spam_prevented'), 3);

    // 5. accepted when another of the address's PTR hostnames resolves back
    await t.context.client.del(`tangerine:ptr:${arpaName}`);
    await resolver.options.cache.mset(
      new Map([
        [
          `ptr:${arpaName}`,
          resolver.spoofPacket(
            arpaName,
            'PTR',
            [ptrHostname, `mail.${spoofedDomain}`],
            true
          )
        ],
        [
          `a:mail.${spoofedDomain}`,
          resolver.spoofPacket(
            `mail.${spoofedDomain}`,
            'A',
            [spoofedAddress],
            true
          )
        ]
      ])
    );
    const secondPtr = await send();
    t.is(secondPtr.code, 250);
    await pWaitFor(() => receivedEmails.length === 2, { timeout: ms('10s') });
    t.is(await counter('unconfirmed_rdns_spam_prevented'), 3);

    // 6. accepted once the From domain's SPF record authorizes the address
    await t.context.client.del(`tangerine:ptr:${arpaName}`);
    await resolver.options.cache.mset(
      new Map([
        [
          `ptr:${arpaName}`,
          resolver.spoofPacket(arpaName, 'PTR', [ptrHostname], true)
        ]
      ])
    );
    await resolver.options.cache.mset(
      new Map([
        [
          `txt:${spoofedDomain}`,
          resolver.spoofPacket(
            spoofedDomain,
            'TXT',
            [`v=spf1 ip4:${spoofedAddress} ~all`],
            true
          )
        ]
      ])
    );
    const authorized = await send();
    t.is(authorized.code, 250);
    await pWaitFor(() => receivedEmails.length === 3, { timeout: ms('10s') });

    // 7. an SPF permerror at the last term of the record (a missing space)
    //    authorizes nothing either
    await resolver.options.cache.mset(
      new Map([
        [
          `txt:${spoofedDomain}`,
          resolver.spoofPacket(
            spoofedDomain,
            'TXT',
            ['v=spf1 ip4:203.0.113.5 include:_spf.example.net~all'],
            true
          )
        ]
      ])
    );
    const brokenSpf = await send();
    t.is(brokenSpf.code, 421);
    t.is(receivedEmails.length, 3);
    t.is(await counter('unconfirmed_rdns_spam_prevented'), 4);

    // 8. a domain with no SPF record makes no assertion, so it is accepted
    await resolver.options.cache.mset(
      new Map([
        [
          `txt:${spoofedDomain}`,
          resolver.spoofPacket(
            spoofedDomain,
            'TXT',
            ['unrelated-verification=1'],
            true
          )
        ]
      ])
    );
    const noSpf = await send();
    t.is(noSpf.code, 250);
    await pWaitFor(() => receivedEmails.length === 4, { timeout: ms('10s') });

    // 9. in monitor-only mode the disavowed message is counted but delivered
    await resolver.options.cache.mset(
      new Map([
        [
          `txt:${spoofedDomain}`,
          resolver.spoofPacket(
            spoofedDomain,
            'TXT',
            ['v=spf1 ip4:203.0.113.5 ~all'],
            true
          )
        ]
      ])
    );
    config.unconfirmedRdnsSpamMonitorOnly = true;
    const monitored = await send();
    t.is(monitored.code, 250);
    await pWaitFor(() => receivedEmails.length === 5, { timeout: ms('10s') });
    t.is(await counter('unconfirmed_rdns_spam_monitored'), 1);
    t.is(await counter('unconfirmed_rdns_spam_prevented'), 4);
  } finally {
    config.unconfirmedRdnsSpamMonitorOnly = unconfirmedRdnsSpamMonitorOnly;
    await t.context.client.del(greylistKey);
    await t.context.client.del(`tangerine:ptr:${arpaName}`);
    await t.context.client.del(`tangerine:a:${ptrHostname}`);
    await t.context.client.del(`tangerine:a:mail.${spoofedDomain}`);
    await t.context.client.del('tangerine:a:smtp.sender-company.com');
    await t.context.client.del(`tangerine:txt:${spoofedDomain}`);
    await t.context.client.del(`tangerine:txt:_dmarc.${spoofedDomain}`);
    await server.close();
    await smtp.close();
  }
});

test('rejects unauthenticated mail submitted by root on a server under an unrelated From domain', async (t) => {
  const smtp = new MX({
    client: t.context.client,
    wsp: t.context.wsp
  });
  const { resolver } = smtp;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  await smtp.listen(port);

  // the compromised server's address, presented to the connection hook and
  // the SMTP transaction as in the reverse DNS tests above
  const spoofedAddress = '35.244.67.89';
  smtp.server.options.useXClient = true;
  const { onConnect } = smtp.server;
  smtp.server.onConnect = (session, fn) => {
    session.remoteAddress = spoofedAddress;
    return onConnect(session, fn);
  };

  const receivedEmails = [];

  const serverPort = await getPort();
  const server = new SMTPServer({
    disabledCommands: ['AUTH'],
    onRcptTo(address, session, fn) {
      fn();
    },
    onConnect(session, fn) {
      fn();
    },
    onData(stream, session, fn) {
      const chunks = [];
      const writer = new Writable({
        write(chunk, encoding, fn) {
          chunks.push(chunk);
          fn();
        }
      });
      stream.pipe(writer);
      stream.on('end', () => {
        receivedEmails.push(Buffer.concat(chunks).toString());
        fn();
      });
    },
    logger: false,
    secure: false
  });
  await pify(server.listen.bind(server))(serverPort);

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_smtp: true,
      resolver,
      smtp_port: serverPort.toString()
    })
    .create();

  await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      name: 'test',
      recipients: [`test@${IP_ADDRESS}`],
      is_enabled: true
    })
    .create();

  // the compromised server greets as itself and sends as root@ itself; the
  // From domain is a hosting provider's customer hostname; no domain has SPF
  const serverHostname = 'vm1.compromised-host.com';
  const fromDomain = 'vm-7c41.cloud-customer.net';
  const fromRootDomain = 'cloud-customer.net';
  // the provider's generic reverse hostname, forward-confirmed
  const ptrHostname = '35-244-67-89.static.cloud-provider.com';
  const arpaName = `${spoofedAddress
    .split('.')
    .reverse()
    .join('.')}.in-addr.arpa`;

  const map = new Map();
  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true)
  );
  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );
  map.set(
    `txt:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'TXT',
      [`${config.paidPrefix}${domain.verification_record}`],
      true
    )
  );
  const companyDomain = 'acme-widgets.com';
  for (const name of [
    serverHostname,
    fromDomain,
    `_dmarc.${fromDomain}`,
    `_dmarc.${serverHostname}`,
    '_dmarc.compromised-host.com',
    `_dmarc.${companyDomain}`
  ]) {
    map.set(
      `txt:${name}`,
      resolver.spoofPacket(name, 'TXT', ['unrelated-verification=1'], true)
    );
  }

  map.set(
    `txt:_dmarc.${fromRootDomain}`,
    resolver.spoofPacket(
      `_dmarc.${fromRootDomain}`,
      'TXT',
      ['v=DMARC1; p=none;'],
      true
    )
  );
  // a company domain whose SPF record does not list the server
  map.set(
    `txt:${companyDomain}`,
    resolver.spoofPacket(
      companyDomain,
      'TXT',
      ['v=spf1 ip4:203.0.113.5 ~all'],
      true
    )
  );
  map.set(
    `ptr:${arpaName}`,
    resolver.spoofPacket(arpaName, 'PTR', [ptrHostname], true)
  );
  map.set(
    `a:${ptrHostname}`,
    resolver.spoofPacket(ptrHostname, 'A', [spoofedAddress], true)
  );
  await resolver.options.cache.mset(map);

  // the address was greylisted long enough ago to be let through
  const greylistKey = getGreylistKey('cloud-provider.com');
  await t.context.client.set(
    greylistKey,
    Date.now() - config.greylistTimeout - ms('1m'),
    'PX',
    config.greylistTtlMs
  );

  let attempt = 0;
  const send = async ({
    userid = 0,
    from = `Billing <billing@${fromDomain}>`
  } = {}) => {
    attempt++;
    const raw = `
Received: by ${serverHostname} (Postfix, from userid ${userid})
\tid 4B1C2D3E4${attempt}; ${new Date().toUTCString()}
To: test@${domain.name}
Subject: Account notice (${attempt})
From: ${from}
MIME-Version: 1.0
Content-Type: text/plain; charset=utf-8
Message-Id: <20261001120000.4B1C2D3E4${attempt}@${serverHostname}>
Date: ${new Date().toUTCString()}

Unauthenticated message (${attempt}).
`;
    const replies = await sendRawSMTP({
      host: IP_ADDRESS,
      port: smtp.server.address().port,
      commands: [
        `XCLIENT ADDR=${spoofedAddress}`,
        `EHLO ${serverHostname}`,
        `MAIL FROM:<root@${serverHostname}>`,
        `RCPT TO:<test@${domain.name}>`,
        'DATA',
        `${raw.trim().replace(/\r?\n/g, '\r\n')}\r\n.`,
        'QUIT'
      ]
    });
    const index = replies.findIndex((reply) => reply.command === 'DATA');
    t.true(index !== -1, 'DATA command should have been sent');
    t.is(replies[index].code, 354);
    return replies[index + 1];
  };

  const counter = async (name) => {
    let total = 0;
    for (const date of new Set([
      new Date().toISOString().split('T')[0],
      new Date(Date.now() - ms('1m')).toISOString().split('T')[0]
    ])) {
      total +=
        Number.parseInt(await t.context.client.get(`${name}:${date}`), 10) || 0;
    }

    return total;
  };

  const { rootScriptSpamMonitorOnly } = config;
  try {
    config.rootScriptSpamMonitorOnly = false;

    // 1. submitted by root, no SPF or DKIM, an unrelated From domain
    const rejection = await send();
    t.is(rejection.code, 421);
    t.regex(rejection.text, /submitted by the root user/i);
    t.is(receivedEmails.length, 0);
    t.is(await counter('root_script_spam_prevented'), 1);

    // 2. the same message submitted by a web application user is accepted
    const webApp = await send({ userid: 33 });
    t.is(webApp.code, 250);
    await pWaitFor(() => receivedEmails.length === 1, { timeout: ms('10s') });

    // 3. cron mail from root, sent as the server itself, is accepted
    const cron = await send({
      from: `Cron Daemon <root@${serverHostname}>`
    });
    t.is(cron.code, 250);
    await pWaitFor(() => receivedEmails.length === 2, { timeout: ms('10s') });

    // 4. a root script sending as a domain that publishes SPF is accepted
    //    (spoofing such a domain is left to the SPF and DMARC checks)
    const company = await send({
      from: `Alerts <noreply@${companyDomain}>`
    });
    t.is(company.code, 250);
    await pWaitFor(() => receivedEmails.length === 3, { timeout: ms('10s') });

    // 5. in monitor-only mode the message is counted but delivered
    config.rootScriptSpamMonitorOnly = true;
    const monitored = await send();
    t.is(monitored.code, 250);
    await pWaitFor(() => receivedEmails.length === 4, { timeout: ms('10s') });
    t.is(await counter('root_script_spam_monitored'), 1);
    t.is(await counter('root_script_spam_prevented'), 1);
  } finally {
    config.rootScriptSpamMonitorOnly = rootScriptSpamMonitorOnly;
    await t.context.client.del(greylistKey);
    await t.context.client.del(`tangerine:ptr:${arpaName}`);
    await t.context.client.del(`tangerine:a:${ptrHostname}`);
    for (const name of [
      serverHostname,
      fromDomain,
      companyDomain,
      `_dmarc.${fromDomain}`,
      `_dmarc.${fromRootDomain}`,
      `_dmarc.${serverHostname}`,
      '_dmarc.compromised-host.com',
      `_dmarc.${companyDomain}`
    ])
      await t.context.client.del(`tangerine:txt:${name}`);
    await server.close();
    await smtp.close();
  }
});

test('requiretls propagation', async (t) => {
  // Generate self-signed cert in-memory
  const { key, cert } = await utils.generateSmtpKeys();

  const smtp = new MX({
    client: t.context.client,
    wsp: t.context.wsp,
    secure: true,
    key,
    cert
  });

  const { resolver } = smtp;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  const downstreamPort = await getPort();
  await smtp.listen(port);

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_smtp: true,
      resolver,
      smtp_port: downstreamPort.toString()
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [IP_ADDRESS],
      is_enabled: true
    })
    .create();

  // Create downstream SMTP server to receive forwarded email
  const receivedEmails = [];
  const server = new SMTPServer({
    authOptional: true,
    secure: false,
    onData(stream, session, callback) {
      const chunks = [];
      stream.on('data', (chunk) => {
        chunks.push(chunk);
      });
      stream.on('end', () => {
        receivedEmails.push({
          session,
          raw: Buffer.concat(chunks).toString()
        });
        callback();
      });
    },
    logger
  });

  await util.promisify(server.listen).bind(server)(downstreamPort);

  // Spoof DNS records
  const map = new Map();

  // spf
  map.set(
    `txt:${env.WEB_HOST}`,
    resolver.spoofPacket(
      `${env.WEB_HOST}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  // cname
  map.set(
    `cname:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'CNAME',
      [env.WEB_HOST],
      true
    )
  );
  map.set(
    `_dmarc.${domain.name}`,
    resolver.spoofPacket(
      `_dmarc.${domain.name}`,
      'TXT',
      [`v=DMARC1; p=reject; rua=mailto:dmarc@${domain.name};`],
      true
    )
  );
  map.set(
    'a:test.com',
    resolver.spoofPacket('test.com', 'A', [IP_ADDRESS], true, ms('5m'))
  );
  map.set(
    'mx:test.com',
    resolver.spoofPacket(
      'test.com',
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true
    )
  );
  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true
    )
  );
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

  // Store spoofed DNS cache
  await resolver.options.cache.mset(map);

  // Set our local IP to allowlist so message does not get greylisted
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  // Create MX connection and transporter
  const mx = await asyncMxConnect({
    target: IP_ADDRESS,
    port: smtp.server.address().port,
    dnsOptions: {
      // <https://github.com/zone-eu/mx-connect/pull/4>
      resolve: util.callbackify(resolver.resolve.bind(resolver))
    }
  });

  const transporter = nodemailer.createTransport({
    logger,
    debug: true,
    host: mx.host,
    port: mx.port,
    connection: mx.socket,
    secure: true,
    tls,
    requireTLS: true
  });

  // Send email with REQUIRETLS to MX server
  const err = await t.throwsAsync(
    transporter.sendMail({
      envelope: {
        from: 'test@test.com',
        to: `${alias.name}@${domain.name}`,
        // <https://github.com/nodemailer/nodemailer/pull/1793
        requireTLSExtensionEnabled: true
      },
      raw: `
To: ${alias.name}@${domain.name}
From: test@test.com
Subject: test requiretls propagation
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

Test REQUIRETLS propagation through MX
`.trim()
    })
  );

  t.regex(err.message, /Server does not support REQUIRETLS extension/);
  t.is(err.responseCode, 421);

  await server.close();
  await smtp.close();
});

//
// Sieve filtering e2e tests
// These tests verify that Sieve scripts work correctly with MX delivery and IMAP storage
//

test('sieve fileinto - customer script: address :domain from gmail.com', async (t) => {
  // Set up SQLite server
  const sqlitePort = await getPort();
  const sqlite = new SQLite({
    client: t.context.client,
    subscriber: t.context.subscriber
  });
  await sqlite.listen(sqlitePort);
  const wsp = createWebSocketAsPromised({ port: sqlitePort });
  await wsp.open();

  // Set up IMAP server
  const imapPort = await getPort();
  const imap = new IMAP(
    { client: t.context.client, subscriber: t.context.subscriber, wsp },
    false
  );
  await imap.listen(imapPort);

  // Set up MX server
  const mxPort = await getPort();
  const mx = new MX({ client: t.context.client, wsp });
  // Share databaseMap so MX can reuse IMAP database connections
  mx.databaseMap = sqlite.databaseMap;
  await mx.listen(mxPort);
  const { resolver } = mx;

  // Create user with enhanced_protection plan
  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  // Create domain
  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_mx_record: true,
      has_txt_record: true
    })
    .create();

  // Create alias with IMAP enabled
  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [],
      has_imap: true,
      imap_backup_at: null
    })
    .create();

  // Create password for IMAP access
  const password = await alias.createToken();
  await alias.save();

  // Create Sieve script - exact customer script
  await SieveScripts.create({
    user: user._id,
    domain: domain._id,
    alias: alias._id,
    name: 'Customer Script',
    content: `require ["fileinto", "mailbox"];

if address :domain "from" "gmail.com"
{
    fileinto :create "System";
    stop;
}`,
    is_active: true
  });

  // Spoof DNS records
  const map = new Map();

  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true, ms('5m'))
  );

  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );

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

  // dkim
  map.set(
    `txt:${domain.dkim_key_selector}._domainkey.${domain.name}`,
    resolver.spoofPacket(
      `${domain.dkim_key_selector}._domainkey.${domain.name}`,
      'TXT',
      [`v=DKIM1; k=rsa; p=${domain.dkim_public_key.toString('base64')};`],
      true
    )
  );

  // spf
  map.set(
    `txt:${env.WEB_HOST}`,
    resolver.spoofPacket(
      `${env.WEB_HOST}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  // cname
  map.set(
    `cname:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'CNAME',
      [env.WEB_HOST],
      true
    )
  );

  // cname -> txt
  map.set(
    `txt:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  // Model a legitimate Gmail-originating message. The local test transport
  // connects from IP_ADDRESS, so spoof aligned Gmail SPF for this fixture.
  map.set(
    'txt:gmail.com',
    resolver.spoofPacket(
      'gmail.com',
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  await resolver.options.cache.mset(map);

  // Set allowlist for local IP
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  // Connect to IMAP first to initialize the database for the alias
  const initImapClient = new ImapFlow({
    host: IP_ADDRESS,
    port: imapPort,
    secure: false,
    auth: {
      user: `${alias.name}@${domain.name}`,
      pass: password
    },
    tls: { rejectUnauthorized: false },
    logger: false
  });
  await initImapClient.connect();
  // Select INBOX to ensure database is initialized
  await initImapClient.getMailboxLock('INBOX');
  await initImapClient.logout();

  // Send email from gmail.com via MX
  const mxConnection = await asyncMxConnect({
    target: IP_ADDRESS,
    port: mx.server.address().port,
    dnsOptions: {
      resolve: util.callbackify(resolver.resolve.bind(resolver))
    }
  });

  const transporter = nodemailer.createTransport({
    logger,
    debug: true,
    host: mxConnection.host,
    port: mxConnection.port,
    connection: mxConnection.socket,
    ignoreTLS: true,
    secure: false,
    tls
  });

  const testSubject = `Sieve test ${Date.now()}`;

  await t.notThrowsAsync(
    transporter.sendMail({
      envelope: {
        from: 'sender@gmail.com',
        to: [`${alias.name}@${domain.name}`]
      },
      raw: `
To: ${alias.name}@${domain.name}
From: Test User <sender@gmail.com>
Subject: ${testSubject}
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

This is a test email from gmail.com to test Sieve filtering.
`.trim()
    })
  );

  // Wait for message processing - check both System and INBOX
  await pWaitFor(
    async () => {
      try {
        const imapClient = new ImapFlow({
          host: IP_ADDRESS,
          port: imapPort,
          secure: false,
          auth: {
            user: `${alias.name}@${domain.name}`,
            pass: password
          },
          tls: { rejectUnauthorized: false },
          logger: false
        });

        await imapClient.connect();

        // Check if System folder exists and has messages
        let foundInSystem = false;
        let foundInInbox = false;
        try {
          const lock = await imapClient.getMailboxLock('System');
          try {
            foundInSystem = imapClient.mailbox.exists > 0;
          } finally {
            lock.release();
          }
        } catch {
          // Folder doesn't exist yet
        }

        // Also check INBOX
        try {
          const lock = await imapClient.getMailboxLock('INBOX');
          try {
            foundInInbox = imapClient.mailbox.exists > 0;
          } finally {
            lock.release();
          }
        } catch {
          // INBOX error
        }

        await imapClient.logout();
        return foundInSystem || foundInInbox;
      } catch {
        return false;
      }
    },
    { timeout: ms('30s'), interval: ms('1s') }
  );

  // Final verification - connect to IMAP and check System folder
  const imapClient = new ImapFlow({
    host: IP_ADDRESS,
    port: imapPort,
    secure: false,
    auth: {
      user: `${alias.name}@${domain.name}`,
      pass: password
    },
    tls: { rejectUnauthorized: false },
    logger: false
  });

  await imapClient.connect();

  // Verify message is in System folder
  const lock = await imapClient.getMailboxLock('System');
  try {
    t.true(imapClient.mailbox.exists > 0, 'System folder should have messages');

    // Fetch the message to verify it's the right one
    const message = await imapClient.fetchOne('*', { envelope: true });
    t.is(message.envelope.subject, testSubject, 'Message subject should match');
  } finally {
    lock.release();
  }

  // Verify INBOX is empty (message should NOT be in INBOX)
  const inboxLock = await imapClient.getMailboxLock('INBOX');
  try {
    t.is(imapClient.mailbox.exists, 0, 'INBOX should be empty');
  } finally {
    inboxLock.release();
  }

  await imapClient.logout();

  // Cleanup
  await wsp.close();
  await sqlite.close();
  await imap.close();
  await mx.close();
});

test('sieve fileinto :create - a folder no IMAP CREATE could make files the message in INBOX', async (t) => {
  // Set up SQLite server
  const sqlitePort = await getPort();
  const sqlite = new SQLite({
    client: t.context.client,
    subscriber: t.context.subscriber
  });
  await sqlite.listen(sqlitePort);
  const wsp = createWebSocketAsPromised({ port: sqlitePort });
  await wsp.open();

  // Set up IMAP server
  const imapPort = await getPort();
  const imap = new IMAP(
    { client: t.context.client, subscriber: t.context.subscriber, wsp },
    false
  );
  await imap.listen(imapPort);

  // Set up MX server
  const mxPort = await getPort();
  const mx = new MX({ client: t.context.client, wsp });
  // Share databaseMap so MX can reuse IMAP database connections
  mx.databaseMap = sqlite.databaseMap;
  await mx.listen(mxPort);
  const { resolver } = mx;

  // Create user with enhanced_protection plan
  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  // Create domain
  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_mx_record: true,
      has_txt_record: true
    })
    .create();

  // Create alias with IMAP enabled
  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [],
      has_imap: true,
      imap_backup_at: null
    })
    .create();

  // Create password for IMAP access
  const password = await alias.createToken();
  await alias.save();

  // (a path deeper than an IMAP CREATE may make, see
  //  helpers/imap/validate-mailbox-path.js; and an extra copy to another,
  //  which is not stored in INBOX a second time)
  await SieveScripts.create({
    user: user._id,
    domain: domain._id,
    alias: alias._id,
    name: 'Customer Script',
    content: `require ["fileinto", "mailbox", "copy"];

if address :domain "from" "gmail.com"
{
    fileinto :copy :create "${'y/'.repeat(80)}deep";
    fileinto :create "${'x/'.repeat(80)}deep";
    stop;
}`,
    is_active: true
  });

  // Spoof DNS records
  const map = new Map();

  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true, ms('5m'))
  );

  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );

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

  // dkim
  map.set(
    `txt:${domain.dkim_key_selector}._domainkey.${domain.name}`,
    resolver.spoofPacket(
      `${domain.dkim_key_selector}._domainkey.${domain.name}`,
      'TXT',
      [`v=DKIM1; k=rsa; p=${domain.dkim_public_key.toString('base64')};`],
      true
    )
  );

  // spf
  map.set(
    `txt:${env.WEB_HOST}`,
    resolver.spoofPacket(
      `${env.WEB_HOST}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  // cname
  map.set(
    `cname:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'CNAME',
      [env.WEB_HOST],
      true
    )
  );

  // cname -> txt
  map.set(
    `txt:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  // Model a legitimate Gmail-originating message. The local test transport
  // connects from IP_ADDRESS, so spoof aligned Gmail SPF for this fixture.
  map.set(
    'txt:gmail.com',
    resolver.spoofPacket(
      'gmail.com',
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  await resolver.options.cache.mset(map);

  // Set allowlist for local IP
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  // Connect to IMAP first to initialize the database for the alias
  const initImapClient = new ImapFlow({
    host: IP_ADDRESS,
    port: imapPort,
    secure: false,
    auth: {
      user: `${alias.name}@${domain.name}`,
      pass: password
    },
    tls: { rejectUnauthorized: false },
    logger: false
  });
  await initImapClient.connect();
  // Select INBOX to ensure database is initialized
  await initImapClient.getMailboxLock('INBOX');
  await initImapClient.logout();

  // Send email from gmail.com via MX
  const mxConnection = await asyncMxConnect({
    target: IP_ADDRESS,
    port: mx.server.address().port,
    dnsOptions: {
      resolve: util.callbackify(resolver.resolve.bind(resolver))
    }
  });

  const transporter = nodemailer.createTransport({
    logger,
    debug: true,
    host: mxConnection.host,
    port: mxConnection.port,
    connection: mxConnection.socket,
    ignoreTLS: true,
    secure: false,
    tls
  });

  const testSubject = `Sieve test ${Date.now()}`;

  await t.notThrowsAsync(
    transporter.sendMail({
      envelope: {
        from: 'sender@gmail.com',
        to: [`${alias.name}@${domain.name}`]
      },
      raw: `
To: ${alias.name}@${domain.name}
From: Test User <sender@gmail.com>
Subject: ${testSubject}
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

This is a test email from gmail.com to test Sieve filtering.
`.trim()
    })
  );

  // Wait for message processing - check both System and INBOX
  await pWaitFor(
    async () => {
      try {
        const imapClient = new ImapFlow({
          host: IP_ADDRESS,
          port: imapPort,
          secure: false,
          auth: {
            user: `${alias.name}@${domain.name}`,
            pass: password
          },
          tls: { rejectUnauthorized: false },
          logger: false
        });

        await imapClient.connect();

        // Check if System folder exists and has messages
        let foundInSystem = false;
        let foundInInbox = false;
        try {
          const lock = await imapClient.getMailboxLock('System');
          try {
            foundInSystem = imapClient.mailbox.exists > 0;
          } finally {
            lock.release();
          }
        } catch {
          // Folder doesn't exist yet
        }

        // Also check INBOX
        try {
          const lock = await imapClient.getMailboxLock('INBOX');
          try {
            foundInInbox = imapClient.mailbox.exists > 0;
          } finally {
            lock.release();
          }
        } catch {
          // INBOX error
        }

        await imapClient.logout();
        return foundInSystem || foundInInbox;
      } catch {
        return false;
      }
    },
    { timeout: ms('30s'), interval: ms('1s') }
  );

  // Final verification - connect to IMAP and check System folder
  const imapClient = new ImapFlow({
    host: IP_ADDRESS,
    port: imapPort,
    secure: false,
    auth: {
      user: `${alias.name}@${domain.name}`,
      pass: password
    },
    tls: { rejectUnauthorized: false },
    logger: false
  });

  await imapClient.connect();

  // (in INBOX once, and no folder made for it; the extra copy is stored, or
  //  skipped, after the message)
  await delay(ms('3s'));
  const inboxLock = await imapClient.getMailboxLock('INBOX');
  try {
    t.is(imapClient.mailbox.exists, 1);
    const message = await imapClient.fetchOne('*', { envelope: true });
    t.is(message.envelope.subject, testSubject);
  } finally {
    inboxLock.release();
  }

  const list = await imapClient.list();
  t.false(list.some((mailbox) => mailbox.path.endsWith('deep')));
  t.false(list.some((mailbox) => mailbox.path.startsWith('x')));
  t.false(list.some((mailbox) => mailbox.path.startsWith('y')));

  await imapClient.logout();

  // Cleanup
  await wsp.close();
  await sqlite.close();
  await imap.close();
  await mx.close();
});

test('sieve fileinto - address :domain does NOT match non-gmail sender', async (t) => {
  // Set up SQLite server
  const sqlitePort = await getPort();
  const sqlite = new SQLite({
    client: t.context.client,
    subscriber: t.context.subscriber
  });
  await sqlite.listen(sqlitePort);
  const wsp = createWebSocketAsPromised({ port: sqlitePort });
  await wsp.open();

  // Set up IMAP server
  const imapPort = await getPort();
  const imap = new IMAP(
    { client: t.context.client, subscriber: t.context.subscriber, wsp },
    false
  );
  await imap.listen(imapPort);

  // Set up MX server
  const mxPort = await getPort();
  const mx = new MX({ client: t.context.client, wsp });
  mx.databaseMap = sqlite.databaseMap;
  await mx.listen(mxPort);
  const { resolver } = mx;

  // Create user with enhanced_protection plan
  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  // Create domain
  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_mx_record: true,
      has_txt_record: true
    })
    .create();

  // Create alias with IMAP enabled
  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [],
      has_imap: true,
      imap_backup_at: null
    })
    .create();

  // Create password for IMAP access
  const password = await alias.createToken();
  await alias.save();

  // Create Sieve script - same customer script
  await SieveScripts.create({
    user: user._id,
    domain: domain._id,
    alias: alias._id,
    name: 'Customer Script',
    content: `require ["fileinto", "mailbox"];

if address :domain "from" "gmail.com"
{
    fileinto :create "System";
    stop;
}`,
    is_active: true
  });

  // Spoof DNS records
  const map = new Map();

  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true, ms('5m'))
  );

  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );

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
    `txt:${domain.dkim_key_selector}._domainkey.${domain.name}`,
    resolver.spoofPacket(
      `${domain.dkim_key_selector}._domainkey.${domain.name}`,
      'TXT',
      [`v=DKIM1; k=rsa; p=${domain.dkim_public_key.toString('base64')};`],
      true
    )
  );

  map.set(
    `txt:${env.WEB_HOST}`,
    resolver.spoofPacket(
      `${env.WEB_HOST}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  map.set(
    `cname:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'CNAME',
      [env.WEB_HOST],
      true
    )
  );

  map.set(
    `txt:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  // Spoof yahoo.com DMARC to allow test emails
  map.set(
    `txt:_dmarc.yahoo.com`,
    resolver.spoofPacket(
      `_dmarc.yahoo.com`,
      'TXT',
      [`v=DMARC1; p=none;`],
      true,
      ms('5m')
    )
  );

  await resolver.options.cache.mset(map);
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  // Connect to IMAP first to initialize the database for the alias
  const initImapClient = new ImapFlow({
    host: IP_ADDRESS,
    port: imapPort,
    secure: false,
    auth: {
      user: `${alias.name}@${domain.name}`,
      pass: password
    },
    tls: { rejectUnauthorized: false },
    logger: false
  });
  await initImapClient.connect();
  // Select INBOX to ensure database is initialized
  await initImapClient.getMailboxLock('INBOX');
  await initImapClient.logout();

  // Send email from yahoo.com (NOT gmail.com) via MX
  const mxConnection = await asyncMxConnect({
    target: IP_ADDRESS,
    port: mx.server.address().port,
    dnsOptions: {
      resolve: util.callbackify(resolver.resolve.bind(resolver))
    }
  });

  const transporter = nodemailer.createTransport({
    logger,
    debug: true,
    host: mxConnection.host,
    port: mxConnection.port,
    connection: mxConnection.socket,
    ignoreTLS: true,
    secure: false,
    tls
  });

  const testSubject = `Sieve non-match test ${Date.now()}`;

  await t.notThrowsAsync(
    transporter.sendMail({
      envelope: {
        from: 'sender@yahoo.com',
        to: [`${alias.name}@${domain.name}`]
      },
      raw: `
To: ${alias.name}@${domain.name}
From: Test User <sender@yahoo.com>
Subject: ${testSubject}
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

This is a test email from yahoo.com - should go to INBOX not System.
`.trim()
    })
  );

  // Wait for message processing
  await pWaitFor(
    async () => {
      try {
        const imapClient = new ImapFlow({
          host: IP_ADDRESS,
          port: imapPort,
          secure: false,
          auth: {
            user: `${alias.name}@${domain.name}`,
            pass: password
          },
          tls: { rejectUnauthorized: false },
          logger: false
        });

        await imapClient.connect();
        const lock = await imapClient.getMailboxLock('INBOX');
        let found = false;
        try {
          found = imapClient.mailbox.exists > 0;
        } finally {
          lock.release();
        }

        await imapClient.logout();
        return found;
      } catch {
        return false;
      }
    },
    { timeout: ms('30s'), interval: ms('1s') }
  );

  // Final verification
  const imapClient = new ImapFlow({
    host: IP_ADDRESS,
    port: imapPort,
    secure: false,
    auth: {
      user: `${alias.name}@${domain.name}`,
      pass: password
    },
    tls: { rejectUnauthorized: false },
    logger: false
  });

  await imapClient.connect();

  // Verify message is in INBOX (not System)
  const inboxLock = await imapClient.getMailboxLock('INBOX');
  try {
    t.true(imapClient.mailbox.exists > 0, 'INBOX should have messages');
    const message = await imapClient.fetchOne('*', { envelope: true });
    t.is(message.envelope.subject, testSubject, 'Message subject should match');
  } finally {
    inboxLock.release();
  }

  // Verify System folder doesn't exist or is empty
  try {
    const systemLock = await imapClient.getMailboxLock('System');
    try {
      t.is(imapClient.mailbox.exists, 0, 'System folder should be empty');
    } finally {
      systemLock.release();
    }
  } catch {
    // System folder doesn't exist - that's fine
    t.pass('System folder does not exist (expected)');
  }

  await imapClient.logout();

  // Cleanup
  await wsp.close();
  await sqlite.close();
  await imap.close();
  await mx.close();
});

test('sieve fileinto - header :contains from @gmail.com alternative', async (t) => {
  // Set up SQLite server
  const sqlitePort = await getPort();
  const sqlite = new SQLite({
    client: t.context.client,
    subscriber: t.context.subscriber
  });
  await sqlite.listen(sqlitePort);
  const wsp = createWebSocketAsPromised({ port: sqlitePort });
  await wsp.open();

  // Set up IMAP server
  const imapPort = await getPort();
  const imap = new IMAP(
    { client: t.context.client, subscriber: t.context.subscriber, wsp },
    false
  );
  await imap.listen(imapPort);

  // Set up MX server
  const mxPort = await getPort();
  const mx = new MX({ client: t.context.client, wsp });
  mx.databaseMap = sqlite.databaseMap;
  await mx.listen(mxPort);
  const { resolver } = mx;

  // Create user with enhanced_protection plan
  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  // Create domain
  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_mx_record: true,
      has_txt_record: true
    })
    .create();

  // Create alias with IMAP enabled
  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [],
      has_imap: true,
      imap_backup_at: null
    })
    .create();

  // Create password for IMAP access
  const password = await alias.createToken();
  await alias.save();

  // Create Sieve script - alternative using header :contains
  await SieveScripts.create({
    user: user._id,
    domain: domain._id,
    alias: alias._id,
    name: 'Header Contains Script',
    content: `require ["fileinto", "mailbox"];

if header :contains "from" "@gmail.com"
{
    fileinto :create "Gmail";
    stop;
}`,
    is_active: true
  });

  // Spoof DNS records
  const map = new Map();

  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true, ms('5m'))
  );

  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );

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
    `txt:${domain.dkim_key_selector}._domainkey.${domain.name}`,
    resolver.spoofPacket(
      `${domain.dkim_key_selector}._domainkey.${domain.name}`,
      'TXT',
      [`v=DKIM1; k=rsa; p=${domain.dkim_public_key.toString('base64')};`],
      true
    )
  );

  map.set(
    `txt:${env.WEB_HOST}`,
    resolver.spoofPacket(
      `${env.WEB_HOST}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  map.set(
    `cname:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'CNAME',
      [env.WEB_HOST],
      true
    )
  );

  map.set(
    `txt:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  // Model a legitimate Gmail-originating message. The local test transport
  // connects from IP_ADDRESS, so spoof aligned Gmail SPF for this fixture.
  map.set(
    'txt:gmail.com',
    resolver.spoofPacket(
      'gmail.com',
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  await resolver.options.cache.mset(map);
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  // Connect to IMAP first to initialize the database for the alias
  const initImapClient = new ImapFlow({
    host: IP_ADDRESS,
    port: imapPort,
    secure: false,
    auth: {
      user: `${alias.name}@${domain.name}`,
      pass: password
    },
    tls: { rejectUnauthorized: false },
    logger: false
  });
  await initImapClient.connect();
  // Select INBOX to ensure database is initialized
  await initImapClient.getMailboxLock('INBOX');
  await initImapClient.logout();

  // Send email from gmail.com via MX
  const mxConnection = await asyncMxConnect({
    target: IP_ADDRESS,
    port: mx.server.address().port,
    dnsOptions: {
      resolve: util.callbackify(resolver.resolve.bind(resolver))
    }
  });

  const transporter = nodemailer.createTransport({
    logger,
    debug: true,
    host: mxConnection.host,
    port: mxConnection.port,
    connection: mxConnection.socket,
    ignoreTLS: true,
    secure: false,
    tls
  });

  const testSubject = `Header contains test ${Date.now()}`;

  await t.notThrowsAsync(
    transporter.sendMail({
      envelope: {
        from: 'sender@gmail.com',
        to: [`${alias.name}@${domain.name}`]
      },
      raw: `
To: ${alias.name}@${domain.name}
From: Test User <sender@gmail.com>
Subject: ${testSubject}
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

This is a test email using header :contains matching.
`.trim()
    })
  );

  // Wait for message processing
  await pWaitFor(
    async () => {
      try {
        const imapClient = new ImapFlow({
          host: IP_ADDRESS,
          port: imapPort,
          secure: false,
          auth: {
            user: `${alias.name}@${domain.name}`,
            pass: password
          },
          tls: { rejectUnauthorized: false },
          logger: false
        });

        await imapClient.connect();

        let found = false;
        try {
          const lock = await imapClient.getMailboxLock('Gmail');
          try {
            found = imapClient.mailbox.exists > 0;
          } finally {
            lock.release();
          }
        } catch {
          // Folder doesn't exist yet
        }

        await imapClient.logout();
        return found;
      } catch {
        return false;
      }
    },
    { timeout: ms('30s'), interval: ms('1s') }
  );

  // Final verification
  const imapClient = new ImapFlow({
    host: IP_ADDRESS,
    port: imapPort,
    secure: false,
    auth: {
      user: `${alias.name}@${domain.name}`,
      pass: password
    },
    tls: { rejectUnauthorized: false },
    logger: false
  });

  await imapClient.connect();

  // Verify message is in Gmail folder
  const lock = await imapClient.getMailboxLock('Gmail');
  try {
    t.true(imapClient.mailbox.exists > 0, 'Gmail folder should have messages');
    const message = await imapClient.fetchOne('*', { envelope: true });
    t.is(message.envelope.subject, testSubject, 'Message subject should match');
  } finally {
    lock.release();
  }

  await imapClient.logout();

  // Cleanup
  await wsp.close();
  await sqlite.close();
  await imap.close();
  await mx.close();
});

test('sieve mailboxexists and specialuse_exists look up the mailboxes of the alias', async (t) => {
  const sqlitePort = await getPort();
  const sqlite = new SQLite({
    client: t.context.client,
    subscriber: t.context.subscriber
  });
  await sqlite.listen(sqlitePort);
  const wsp = createWebSocketAsPromised({ port: sqlitePort });
  await wsp.open();
  const imapPort = await getPort();
  const imap = new IMAP(
    { client: t.context.client, subscriber: t.context.subscriber, wsp },
    false
  );
  await imap.listen(imapPort);
  const mxPort = await getPort();
  const mx = new MX({ client: t.context.client, wsp });
  mx.databaseMap = sqlite.databaseMap;
  await mx.listen(mxPort);
  const { resolver } = mx;
  t.teardown(async () => {
    await wsp.close();
    await sqlite.close();
    await imap.close();
    await mx.close();
  });

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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
  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_mx_record: true,
      has_txt_record: true
    })
    .create();
  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [],
      has_imap: true,
      imap_backup_at: null
    })
    .create();
  const password = await alias.createToken();
  await alias.save();

  // (Spam is the \Junk mailbox Forward Email creates for each alias)
  await SieveScripts.create({
    user: user._id,
    domain: domain._id,
    alias: alias._id,
    name: 'Mailboxes',
    content: `require ["fileinto", "mailbox", "special-use"];
if allof (
  mailboxexists ["inbox", "Spam", "Trash"],
  not mailboxexists "Missing",
  specialuse_exists ["\\\\Junk", "\\\\trash"],
  specialuse_exists "Spam" "\\\\junk",
  not specialuse_exists "Spam" "\\\\Trash",
  not specialuse_exists "Missing" "\\\\Junk"
) {
  fileinto :create "Found";
} else {
  fileinto :create "NotFound";
}`,
    is_active: true
  });

  const map = new Map();
  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true, ms('5m'))
  );
  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );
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
    'txt:gmail.com',
    resolver.spoofPacket(
      'gmail.com',
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );
  await resolver.options.cache.mset(map);
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  const imapOptions = {
    host: IP_ADDRESS,
    port: imapPort,
    secure: false,
    auth: { user: `${alias.name}@${domain.name}`, pass: password },
    tls: { rejectUnauthorized: false },
    logger: false
  };

  // (the database of the alias is opened, with its mailboxes, by IMAP)
  const initImapClient = new ImapFlow(imapOptions);
  await initImapClient.connect();
  await initImapClient.getMailboxLock('INBOX');
  await initImapClient.logout();

  const mxConnection = await asyncMxConnect({
    target: IP_ADDRESS,
    port: mx.server.address().port,
    dnsOptions: {
      resolve: util.callbackify(resolver.resolve.bind(resolver))
    }
  });
  const transporter = nodemailer.createTransport({
    logger,
    debug: true,
    host: mxConnection.host,
    port: mxConnection.port,
    connection: mxConnection.socket,
    ignoreTLS: true,
    secure: false,
    tls
  });
  const testSubject = `Sieve mailboxes ${Date.now()}`;
  await t.notThrowsAsync(
    transporter.sendMail({
      envelope: {
        from: 'sender@gmail.com',
        to: [`${alias.name}@${domain.name}`]
      },
      raw: `
To: ${alias.name}@${domain.name}
From: Test User <sender@gmail.com>
Subject: ${testSubject}
Content-Type: text/plain; charset=us-ascii

Looking up mailboxes.
`.trim()
    })
  );

  const count = async (client, path) => {
    try {
      const lock = await client.getMailboxLock(path);
      try {
        return client.mailbox.exists;
      } finally {
        lock.release();
      }
    } catch {
      return 0;
    }
  };

  let found = 0;
  let notFound = 0;
  await pWaitFor(
    async () => {
      const client = new ImapFlow(imapOptions);
      try {
        await client.connect();
        found = await count(client, 'Found');
        notFound = await count(client, 'NotFound');
        await client.logout();
      } catch {}

      return found + notFound > 0;
    },
    { timeout: ms('30s'), interval: ms('1s') }
  );
  t.is(found, 1);
  t.is(notFound, 0);
});

//
// =============================================================================
// Vacation Responder Tests (RFC 5230)
// =============================================================================
//
// These tests verify that vacation auto-replies comply with RFC 5230 and
// RFC 3834 (auto-reply best practices):
//
// Specifically, they assert:
//   1. MAIL FROM is <> (empty/null sender) per RFC 3834 to prevent loops
//   2. RCPT TO (transport envelope) matches the original From header address
//   3. The To: header matches the original From header address
//   4. The message contains proper auto-reply headers (Auto-Submitted, Precedence)
//
// Note: Vacation responders are NOT DSNs (RFC 3464). They should be addressed
// to the human sender (From header), not the envelope return-path (MAIL FROM),
// because the envelope MAIL FROM may be a bounce-processing address
// (e.g. AWS SES uses amazonses.com return-paths).
//
// Reference: https://tools.ietf.org/html/rfc5230
// Reference: https://tools.ietf.org/html/rfc3834
// =============================================================================

test('vacation responder auto-replies are capped per user per day', async (t) => {
  const smtp = new MX({
    client: t.context.client,
    wsp: t.context.wsp
  });
  const { resolver } = smtp;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  await smtp.listen(port);

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_smtp: true,
      resolver
    })
    .create();

  await t.context.aliasFactory
    .withState({
      name: 'vaccap',
      has_imap: true,
      user: user._id,
      domain: domain._id,
      recipients: [],
      vacation_responder: {
        is_enabled: true,
        start_date: new Date(),
        subject: 'Out of Office',
        message: 'I am currently out of the office.'
      }
    })
    .create();

  // spoof dns records
  const map = new Map();

  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true, ms('5m'))
  );

  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );

  // spoof sender MX records
  map.set(
    'mx:sender.example.com',
    resolver.spoofPacket(
      'sender.example.com',
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true
    )
  );

  // spoof sender SPF so the message passes SPF check
  map.set(
    'txt:sender.example.com',
    resolver.spoofPacket(
      'sender.example.com',
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true
    )
  );

  // spoof sender DMARC with p=none so the message is not rejected
  map.set(
    'txt:_dmarc.sender.example.com',
    resolver.spoofPacket(
      '_dmarc.sender.example.com',
      'TXT',
      ['v=DMARC1; p=none;'],
      true
    )
  );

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

  // dkim
  map.set(
    `txt:${domain.dkim_key_selector}._domainkey.${domain.name}`,
    resolver.spoofPacket(
      `${domain.dkim_key_selector}._domainkey.${domain.name}`,
      'TXT',
      [`v=DKIM1; k=rsa; p=${domain.dkim_public_key.toString('base64')};`],
      true
    )
  );

  // spf
  map.set(
    `txt:${env.WEB_HOST}`,
    resolver.spoofPacket(
      `${env.WEB_HOST}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  // cname
  map.set(
    `cname:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'CNAME',
      [env.WEB_HOST],
      true
    )
  );

  // cname -> txt
  map.set(
    `txt:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  // dmarc
  map.set(
    `txt:_dmarc.${domain.name}`,
    resolver.spoofPacket(
      `_dmarc.${domain.name}`,
      'TXT',
      [
        `v=DMARC1; p=reject; pct=100; rua=mailto:dmarc-${domain.id}@forwardemail.net;`
      ],
      true
    )
  );

  await resolver.options.cache.mset(map);

  // the user already sent today's allowance of auto-replies
  const autoReplyKey = `${config.smtpLimitNamespace}:auto_reply:${
    user._id
  }:${getSmtpDayKey()}`;
  await t.context.client.set(autoReplyKey, config.smtpAutoReplyDailyLimit);

  // set our local IP to allowlist so message does not get greylisted
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  // Send a message to the alias with vacation responder enabled
  // The From header is 'Sender User <sender@sender.example.com>' — the vacation
  // responder should be addressed to this human sender per RFC 5230
  const mx = await asyncMxConnect({
    target: IP_ADDRESS,
    port: smtp.server.address().port,
    dnsOptions: {
      resolve: util.callbackify(resolver.resolve.bind(resolver))
    }
  });
  const transporter = nodemailer.createTransport({
    logger,
    debug: true,
    host: mx.host,
    port: mx.port,
    connection: mx.socket,
    ignoreTLS: true,
    secure: false,
    tls
  });

  await t.notThrowsAsync(
    transporter.sendMail({
      envelope: {
        // This is the envelope MAIL FROM — the return address that the DSN
        // must be addressed to per RFC 3464
        from: 'sender@sender.example.com',
        to: [`vaccap@${domain.name}`]
      },
      raw: `
To: vaccap@${domain.name}
From: Sender User <sender@sender.example.com>
Subject: Hello from sender
Message-ID: <vacation-cap-test@sender.example.com>
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

Hello, this is a test message.`.trim()
    })
  );

  // the auto-reply is not sent (and the cap is not exceeded)
  await delay(5000);
  t.is(await Emails.countDocuments({ user: user._id, is_bounce: true }), 0);
  t.is(
    Number(await t.context.client.get(autoReplyKey)),
    config.smtpAutoReplyDailyLimit
  );

  // one that could not be queued is sent for the next message
  await t.context.client.del(autoReplyKey);
  const { queue } = Emails;
  let attempts = 0;
  Emails.queue = async function (options, ...args) {
    if (String(options?.user?.id) !== user.id)
      return queue.call(this, options, ...args);
    attempts++;
    if (attempts === 1) throw new Error('Queue failed');
    return {};
  };

  t.teardown(() => {
    Emails.queue = queue;
  });
  for (const expected of [1, 2]) {
    const { socket } = await asyncMxConnect({
      target: IP_ADDRESS,
      port: smtp.server.address().port,
      dnsOptions: {
        resolve: util.callbackify(resolver.resolve.bind(resolver))
      }
    });
    await nodemailer
      .createTransport({
        logger,
        host: mx.host,
        port: mx.port,
        connection: socket,
        ignoreTLS: true,
        secure: false,
        tls
      })
      .sendMail({
        envelope: {
          from: 'sender@sender.example.com',
          to: [`vaccap@${domain.name}`]
        },
        raw: `
To: vaccap@${domain.name}
From: Sender User <sender@sender.example.com>
Subject: Hello again ${expected}
Message-ID: <vacation-retry-${expected}@sender.example.com>
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

Hello, this is test message ${expected}.`.trim()
      });
    await pWaitFor(() => attempts === expected, { timeout: ms('15s') });
    await delay(500);
  }
});

test('RFC 5230 - vacation responder addresses To header and envelope to original From header sender', async (t) => {
  const smtp = new MX({
    client: t.context.client,
    wsp: t.context.wsp
  });
  const { resolver } = smtp;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  await smtp.listen(port);

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_smtp: true,
      resolver
    })
    .create();

  await t.context.aliasFactory
    .withState({
      name: 'vactest',
      has_imap: true,
      user: user._id,
      domain: domain._id,
      recipients: [],
      vacation_responder: {
        is_enabled: true,
        start_date: new Date(),
        subject: 'Out of Office',
        message: 'I am currently out of the office.'
      }
    })
    .create();

  // spoof dns records
  const map = new Map();

  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true, ms('5m'))
  );

  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );

  // spoof sender MX records
  map.set(
    'mx:sender.example.com',
    resolver.spoofPacket(
      'sender.example.com',
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true
    )
  );

  // spoof sender SPF so the message passes SPF check
  map.set(
    'txt:sender.example.com',
    resolver.spoofPacket(
      'sender.example.com',
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true
    )
  );

  // spoof sender DMARC with p=none so the message is not rejected
  map.set(
    'txt:_dmarc.sender.example.com',
    resolver.spoofPacket(
      '_dmarc.sender.example.com',
      'TXT',
      ['v=DMARC1; p=none;'],
      true
    )
  );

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

  // dkim
  map.set(
    `txt:${domain.dkim_key_selector}._domainkey.${domain.name}`,
    resolver.spoofPacket(
      `${domain.dkim_key_selector}._domainkey.${domain.name}`,
      'TXT',
      [`v=DKIM1; k=rsa; p=${domain.dkim_public_key.toString('base64')};`],
      true
    )
  );

  // spf
  map.set(
    `txt:${env.WEB_HOST}`,
    resolver.spoofPacket(
      `${env.WEB_HOST}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  // cname
  map.set(
    `cname:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'CNAME',
      [env.WEB_HOST],
      true
    )
  );

  // cname -> txt
  map.set(
    `txt:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  // dmarc
  map.set(
    `txt:_dmarc.${domain.name}`,
    resolver.spoofPacket(
      `_dmarc.${domain.name}`,
      'TXT',
      [
        `v=DMARC1; p=reject; pct=100; rua=mailto:dmarc-${domain.id}@forwardemail.net;`
      ],
      true
    )
  );

  await resolver.options.cache.mset(map);

  // set our local IP to allowlist so message does not get greylisted
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  // Send a message to the alias with vacation responder enabled
  // The From header is 'Sender User <sender@sender.example.com>' — the vacation
  // responder should be addressed to this human sender per RFC 5230
  const mx = await asyncMxConnect({
    target: IP_ADDRESS,
    port: smtp.server.address().port,
    dnsOptions: {
      resolve: util.callbackify(resolver.resolve.bind(resolver))
    }
  });
  const transporter = nodemailer.createTransport({
    logger,
    debug: true,
    host: mx.host,
    port: mx.port,
    connection: mx.socket,
    ignoreTLS: true,
    secure: false,
    tls
  });

  await t.notThrowsAsync(
    transporter.sendMail({
      envelope: {
        // This is the envelope MAIL FROM — the return address that the DSN
        // must be addressed to per RFC 3464
        from: 'sender@sender.example.com',
        to: [`vactest@${domain.name}`]
      },
      raw: `
To: vactest@${domain.name}
From: Sender User <sender@sender.example.com>
Subject: Hello from sender
Message-ID: <rfc3464-vacation-test@sender.example.com>
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

Hello, this is a test message.`.trim()
    })
  );

  // Wait for the vacation responder bounce email to be queued
  await pWaitFor(
    async () => {
      const exists = await Emails.exists({
        user: user._id,
        is_bounce: true
      });
      return Boolean(exists?._id);
    },
    { timeout: ms('15s') }
  );

  // Retrieve the vacation responder email
  const vacationEmail = await Emails.findOne({
    user: user._id,
    is_bounce: true
  });

  t.truthy(vacationEmail, 'Vacation responder email should be created');
  t.true(
    vacationEmail.is_bounce,
    'Vacation responder should be marked as bounce'
  );

  //
  // RFC 5230 assertion #1:
  // The transport envelope 'to' must be the original From header address
  //
  const envelopeTo = Array.isArray(vacationEmail.envelope.to)
    ? vacationEmail.envelope.to
    : [vacationEmail.envelope.to];
  t.true(
    envelopeTo.includes('sender@sender.example.com'),
    `Envelope 'to' must be the original From header address (sender@sender.example.com), got: ${JSON.stringify(
      envelopeTo
    )}`
  );

  //
  // RFC 5230 assertion #2:
  // The To: header must match the original From header address
  //
  const rawMessage = await Emails.getMessage(vacationEmail.message, true);
  t.true(
    typeof rawMessage === 'string' && rawMessage.length > 0,
    'Vacation responder message should have content'
  );

  // Extract the To: header from the raw message
  const toHeaderMatch = rawMessage.match(/^to:\s*(.+)$/im);
  t.truthy(toHeaderMatch, 'Vacation responder message must have a To: header');
  t.true(
    toHeaderMatch[1].includes('sender@sender.example.com'),
    `To: header must contain the original From header address (sender@sender.example.com), got: ${toHeaderMatch[1]}`
  );

  //
  // RFC 5230/3834 assertion #3:
  // Verify auto-reply headers are present
  //
  t.true(
    rawMessage.includes('Auto-Submitted: auto-replied'),
    'Vacation responder must have Auto-Submitted: auto-replied header'
  );
  t.true(
    rawMessage.includes('Precedence: bulk'),
    'Vacation responder must have Precedence: bulk header'
  );
  t.true(
    rawMessage.includes('X-Autoreply: yes'),
    'Vacation responder must have X-Autoreply: yes header'
  );

  //
  // RFC 3834 assertion #4:
  // Process the email through a dummy SMTP server and verify MAIL FROM is <>
  // (to prevent loops) and RCPT TO is the original From header sender
  //
  const dummyPort = await getPort();
  const capturedSessions = [];
  const capturedMessages = [];
  const dummyServer = new SMTPServer({
    disabledCommands: ['AUTH'],
    onMailFrom(address, session, fn) {
      // RFC 3834: auto-replies must be sent with MAIL FROM:<> (null sender) to prevent loops
      t.is(
        address.address,
        '',
        'MAIL FROM must be empty (<>) for auto-reply messages per RFC 3834'
      );
      fn();
    },
    onRcptTo(address, session, fn) {
      // RFC 5230: RCPT TO must be the original From header address
      t.is(
        address.address,
        'sender@sender.example.com',
        'RCPT TO must be the original From header address per RFC 5230'
      );
      capturedSessions.push({
        mailFrom: session.envelope.mailFrom,
        rcptTo: address
      });
      fn();
    },
    onConnect(session, fn) {
      fn();
    },
    onData(stream, session, fn) {
      const chunks = [];
      const writer = new Writable({
        write(chunk, encoding, fn) {
          chunks.push(chunk);
          fn();
        }
      });
      stream.pipe(writer);
      stream.on('end', () => {
        const buffer = Buffer.concat(chunks);
        capturedMessages.push(buffer.toString());
        fn();
      });
    },
    logger: false,
    secure: false
  });

  await pify(dummyServer.listen.bind(dummyServer))(dummyPort);

  // Process the vacation responder email through the dummy SMTP server
  await processEmail({
    email: vacationEmail,
    port: dummyPort,
    resolver,
    client: t.context.client
  });

  // Verify the email was sent successfully
  const updatedEmail = await Emails.findById(vacationEmail._id);
  t.is(updatedEmail.status, 'sent', 'Vacation responder email should be sent');
  t.deepEqual(
    updatedEmail.accepted,
    ['sender@sender.example.com'],
    'Accepted recipient must be the original From header address'
  );

  // Verify the captured message has correct To: header
  t.is(capturedMessages.length, 1, 'Exactly one message should be captured');
  const sentMessage = capturedMessages[0];
  const sentToMatch = sentMessage.match(/^to:\s*(.+)$/im);
  t.truthy(sentToMatch, 'Sent message must have a To: header');
  t.true(
    sentToMatch[1].includes('sender@sender.example.com'),
    `Sent message To: header must be the original From header address, got: ${sentToMatch[1]}`
  );

  // Verify the In-Reply-To header references the original message
  t.true(
    sentMessage.includes(
      'In-Reply-To: <rfc3464-vacation-test@sender.example.com>'
    ),
    'Vacation responder must have In-Reply-To referencing the original message'
  );

  await dummyServer.close();
  await smtp.close();
});

test('RFC 5230 - vacation responder with SRS-rewritten MAIL FROM addresses To header to original From header sender', async (t) => {
  const smtp = new MX({
    client: t.context.client,
    wsp: t.context.wsp
  });
  const { resolver } = smtp;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  await smtp.listen(port);

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_smtp: true,
      resolver
    })
    .create();

  await t.context.aliasFactory
    .withState({
      name: 'srstest',
      has_imap: true,
      user: user._id,
      domain: domain._id,
      recipients: [],
      vacation_responder: {
        is_enabled: true,
        start_date: new Date(),
        subject: 'Out of Office (SRS)',
        message: 'I am currently out of the office (SRS test).'
      }
    })
    .create();

  // The original sender address before SRS rewriting
  const originalSender = 'original@sender.example.com';

  // Create an SRS-rewritten version of the sender address
  // (this simulates what happens when a message is forwarded through an SRS-aware server)
  const srsAddress = srs.forward(originalSender, env.WEB_HOST);

  // spoof dns records
  const map = new Map();

  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true, ms('5m'))
  );

  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );

  // spoof sender MX records (for the original sender domain)
  map.set(
    'mx:sender.example.com',
    resolver.spoofPacket(
      'sender.example.com',
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true
    )
  );

  // spoof sender SPF so the message passes SPF check
  map.set(
    'txt:sender.example.com',
    resolver.spoofPacket(
      'sender.example.com',
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true
    )
  );

  // spoof sender DMARC with p=none so the message is not rejected
  map.set(
    'txt:_dmarc.sender.example.com',
    resolver.spoofPacket(
      '_dmarc.sender.example.com',
      'TXT',
      ['v=DMARC1; p=none;'],
      true
    )
  );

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

  // dkim
  map.set(
    `txt:${domain.dkim_key_selector}._domainkey.${domain.name}`,
    resolver.spoofPacket(
      `${domain.dkim_key_selector}._domainkey.${domain.name}`,
      'TXT',
      [`v=DKIM1; k=rsa; p=${domain.dkim_public_key.toString('base64')};`],
      true
    )
  );

  // spf
  map.set(
    `txt:${env.WEB_HOST}`,
    resolver.spoofPacket(
      `${env.WEB_HOST}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  // cname
  map.set(
    `cname:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'CNAME',
      [env.WEB_HOST],
      true
    )
  );

  // cname -> txt
  map.set(
    `txt:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  // dmarc
  map.set(
    `txt:_dmarc.${domain.name}`,
    resolver.spoofPacket(
      `_dmarc.${domain.name}`,
      'TXT',
      [
        `v=DMARC1; p=reject; pct=100; rua=mailto:dmarc-${domain.id}@forwardemail.net;`
      ],
      true
    )
  );

  // the original sender DKIM-signs their mail (forwarded mail keeps its
  // signature, while SPF does not survive forwarding)
  const dkimKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  map.set(
    'txt:srs._domainkey.sender.example.com',
    resolver.spoofPacket(
      'srs._domainkey.sender.example.com',
      'TXT',
      [
        `v=DKIM1; k=rsa; p=${dkimKeys.publicKey
          .export({ type: 'spki', format: 'der' })
          .toString('base64')}`
      ],
      true
    )
  );

  await resolver.options.cache.mset(map);

  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  // Send a message with an SRS-rewritten envelope MAIL FROM
  const mx = await asyncMxConnect({
    target: IP_ADDRESS,
    port: smtp.server.address().port,
    dnsOptions: {
      resolve: util.callbackify(resolver.resolve.bind(resolver))
    }
  });
  const transporter = nodemailer.createTransport({
    logger,
    debug: true,
    host: mx.host,
    port: mx.port,
    connection: mx.socket,
    ignoreTLS: true,
    secure: false,
    tls,
    dkim: {
      domainName: 'sender.example.com',
      keySelector: 'srs',
      privateKey: dkimKeys.privateKey.export({ type: 'pkcs8', format: 'pem' })
    }
  });

  await t.notThrowsAsync(
    transporter.sendMail({
      envelope: {
        // SRS-rewritten envelope MAIL FROM
        // checkSRS should unwrap this to 'original@sender.example.com'
        from: srsAddress,
        to: [`srstest@${domain.name}`]
      },
      raw: `
To: srstest@${domain.name}
From: Original Sender <original@sender.example.com>
Subject: Hello from SRS sender
Message-ID: <rfc3464-srs-vacation-test@sender.example.com>
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

Hello, this is a test message with SRS-rewritten MAIL FROM.`.trim()
    })
  );

  // Wait for the vacation responder bounce email to be queued
  await pWaitFor(
    async () => {
      const exists = await Emails.exists({
        user: user._id,
        is_bounce: true
      });
      return Boolean(exists?._id);
    },
    { timeout: ms('15s') }
  );

  const vacationEmail = await Emails.findOne({
    user: user._id,
    is_bounce: true
  });

  t.truthy(vacationEmail, 'Vacation responder email should be created');

  //
  // RFC 5230: When MAIL FROM is SRS-rewritten, the vacation reply should be
  // addressed to the original From header sender (not the SRS address).
  // Both the To: header and envelope 'to' must match.
  //
  const envelopeTo = Array.isArray(vacationEmail.envelope.to)
    ? vacationEmail.envelope.to
    : [vacationEmail.envelope.to];
  t.true(
    envelopeTo.includes(originalSender),
    `Envelope 'to' must be the original From header address (${originalSender}), got: ${JSON.stringify(
      envelopeTo
    )}`
  );

  const rawMessage = await Emails.getMessage(vacationEmail.message, true);
  const toHeaderMatch = rawMessage.match(/^to:\s*(.+)$/im);
  t.truthy(toHeaderMatch, 'Vacation responder message must have a To: header');
  t.true(
    toHeaderMatch[1].includes(originalSender),
    `To: header must contain the original From header address (${originalSender}), got: ${toHeaderMatch[1]}`
  );

  //
  // Verify consistency: To: header and envelope 'to' must match
  //
  t.true(
    toHeaderMatch[1].includes(envelopeTo[0]),
    'To: header and envelope to must be consistent (both the same address)'
  );

  await smtp.close();
});

test('RFC 5230 - vacation responder addresses To header to From header sender when envelope MAIL FROM differs (AWS SES scenario)', async (t) => {
  const smtp = new MX({
    client: t.context.client,
    wsp: t.context.wsp
  });
  const { resolver } = smtp;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  await smtp.listen(port);

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_smtp: true,
      resolver
    })
    .create();

  await t.context.aliasFactory
    .withState({
      name: 'sestest',
      has_imap: true,
      user: user._id,
      domain: domain._id,
      recipients: [],
      vacation_responder: {
        is_enabled: true,
        start_date: new Date(),
        subject: 'Out of Office',
        message: 'I am currently out of the office.'
      }
    })
    .create();

  //
  // AWS SES scenario: the envelope MAIL FROM is a bounce-processing address
  // (e.g. 0100019cc3340777...@us-east-1.amazonses.com) that differs from
  // the human sender in the From header (sender@sender.example.com).
  //
  // The vacation responder MUST be addressed to the From header sender,
  // NOT the envelope MAIL FROM bounce handler.
  //
  const sesBouncePath = 'bounce-handler@us-east-1.amazonses.com';
  const humanSender = 'sender@sender.example.com';

  // spoof dns records
  const map = new Map();

  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true, ms('5m'))
  );

  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );

  // spoof sender MX records
  map.set(
    'mx:sender.example.com',
    resolver.spoofPacket(
      'sender.example.com',
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true
    )
  );

  // spoof SES bounce domain MX records
  map.set(
    'mx:us-east-1.amazonses.com',
    resolver.spoofPacket(
      'us-east-1.amazonses.com',
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true
    )
  );

  // spoof sender SPF so the message passes SPF check
  map.set(
    'txt:us-east-1.amazonses.com',
    resolver.spoofPacket(
      'us-east-1.amazonses.com',
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true
    )
  );

  // spoof sender DMARC with p=none so the message is not rejected
  map.set(
    'txt:_dmarc.sender.example.com',
    resolver.spoofPacket(
      '_dmarc.sender.example.com',
      'TXT',
      ['v=DMARC1; p=none;'],
      true
    )
  );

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

  // dkim
  map.set(
    `txt:${domain.dkim_key_selector}._domainkey.${domain.name}`,
    resolver.spoofPacket(
      `${domain.dkim_key_selector}._domainkey.${domain.name}`,
      'TXT',
      [`v=DKIM1; k=rsa; p=${domain.dkim_public_key.toString('base64')};`],
      true
    )
  );

  // spf
  map.set(
    `txt:${env.WEB_HOST}`,
    resolver.spoofPacket(
      `${env.WEB_HOST}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  // cname
  map.set(
    `cname:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'CNAME',
      [env.WEB_HOST],
      true
    )
  );

  // cname -> txt
  map.set(
    `txt:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );

  // dmarc
  map.set(
    `txt:_dmarc.${domain.name}`,
    resolver.spoofPacket(
      `_dmarc.${domain.name}`,
      'TXT',
      [
        `v=DMARC1; p=reject; pct=100; rua=mailto:dmarc-${domain.id}@forwardemail.net;`
      ],
      true
    )
  );

  // (the sender DKIM-signs their mail, as with Amazon SES)
  const dkim = useDkim(resolver, map, 'sender.example.com');
  await resolver.options.cache.mset(map);

  // set our local IP to allowlist so message does not get greylisted
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  // Send a message where envelope MAIL FROM differs from From header
  // This simulates AWS SES which uses a bounce-processing return-path
  const mx = await asyncMxConnect({
    target: IP_ADDRESS,
    port: smtp.server.address().port,
    dnsOptions: {
      resolve: util.callbackify(resolver.resolve.bind(resolver))
    }
  });
  const transporter = nodemailer.createTransport({
    logger,
    debug: true,
    host: mx.host,
    port: mx.port,
    connection: mx.socket,
    ignoreTLS: true,
    secure: false,
    tls,
    dkim
  });

  await t.notThrowsAsync(
    transporter.sendMail({
      envelope: {
        // AWS SES bounce-processing return-path (NOT the human sender)
        from: sesBouncePath,
        to: [`sestest@${domain.name}`]
      },
      raw: `
To: sestest@${domain.name}
From: Sender User <${humanSender}>
Subject: Hello from AWS SES
Message-ID: <ses-vacation-test@sender.example.com>
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

Hello, this is a test message sent via AWS SES.`.trim()
    })
  );

  // Wait for the vacation responder email to be queued
  await pWaitFor(
    async () => {
      const exists = await Emails.exists({
        user: user._id,
        is_bounce: true
      });
      return Boolean(exists?._id);
    },
    { timeout: ms('15s') }
  );

  // Retrieve the vacation responder email
  const vacationEmail = await Emails.findOne({
    user: user._id,
    is_bounce: true
  });

  t.truthy(vacationEmail, 'Vacation responder email should be created');
  t.true(
    vacationEmail.is_bounce,
    'Vacation responder should be marked as bounce'
  );

  //
  // KEY ASSERTION: The vacation reply must be addressed to the human sender
  // from the From header, NOT the AWS SES bounce-processing return-path.
  //
  const envelopeTo = Array.isArray(vacationEmail.envelope.to)
    ? vacationEmail.envelope.to
    : [vacationEmail.envelope.to];
  t.true(
    envelopeTo.includes(humanSender),
    `Envelope 'to' must be the From header address (${humanSender}), NOT the envelope MAIL FROM (${sesBouncePath}), got: ${JSON.stringify(
      envelopeTo
    )}`
  );
  t.false(
    envelopeTo.includes(sesBouncePath),
    `Envelope 'to' must NOT be the SES bounce handler (${sesBouncePath})`
  );

  // Verify the To: header in the raw message
  const rawMessage = await Emails.getMessage(vacationEmail.message, true);
  t.true(
    typeof rawMessage === 'string' && rawMessage.length > 0,
    'Vacation responder message should have content'
  );

  const toHeaderMatch = rawMessage.match(/^to:\s*(.+)$/im);
  t.truthy(toHeaderMatch, 'Vacation responder message must have a To: header');
  t.true(
    toHeaderMatch[1].includes(humanSender),
    `To: header must contain the From header address (${humanSender}), got: ${toHeaderMatch[1]}`
  );
  t.false(
    toHeaderMatch[1].includes(sesBouncePath),
    `To: header must NOT contain the SES bounce handler (${sesBouncePath})`
  );

  // Verify auto-reply headers
  t.true(
    rawMessage.includes('Auto-Submitted: auto-replied'),
    'Vacation responder must have Auto-Submitted: auto-replied header'
  );
  t.true(
    rawMessage.includes('Precedence: bulk'),
    'Vacation responder must have Precedence: bulk header'
  );

  await smtp.close();
});

test('reverse hostname is only trusted when it forward-confirms (FCrDNS)', async (t) => {
  const smtp = new MX({
    client: t.context.client,
    wsp: t.context.wsp
  });
  const { resolver } = smtp;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  await smtp.listen(port);

  //
  // Present the connection to this instance as coming from a *public* address.
  // A private CI address (e.g. 10.x on the runner) is shadowed by the runner's
  // /etc/hosts, so Tangerine's reverse() short-circuits on the local hostname
  // and never consults the spoofed PTR (the connecting IP and hostname are the
  // only session values a client cannot choose for itself, so this is the sole
  // path that sets `session.resolvedClientHostname`). We reuse the same
  // deterministic pattern as the generic reverse-DNS spoofing test above: the
  // connect-hook override makes the reverse-DNS/allowlist checks observe the
  // public address, and smtp-server's XCLIENT extension (enabled on this
  // instance only, and issued by the raw SMTP client below) makes the SMTP
  // transaction -- and therefore the delivered `X-Forward-Email-Sender` header
  // -- carry the same address. Without XCLIENT, `_resetSession` would reset
  // `session.remoteAddress` back to the loopback socket address before DATA.
  //
  const senderAddress = '185.243.7.12';
  t.true(net.isIPv4(senderAddress));
  smtp.server.options.useXClient = true;
  const { onConnect } = smtp.server;
  smtp.server.onConnect = (session, fn) => {
    session.remoteAddress = senderAddress;
    return onConnect(session, fn);
  };

  const receivedEmails = [];

  const serverPort = await getPort();
  const server = new SMTPServer({
    disabledCommands: ['AUTH'],
    onRcptTo(address, session, fn) {
      fn();
    },
    onConnect(session, fn) {
      fn();
    },
    onData(stream, session, fn) {
      const chunks = [];
      const writer = new Writable({
        write(chunk, encoding, fn) {
          chunks.push(chunk);
          fn();
        }
      });
      stream.pipe(writer);
      stream.on('end', () => {
        const buffer = Buffer.concat(chunks);
        receivedEmails.push({
          to: session.envelope.rcptTo,
          from: session.envelope.mailFrom,
          data: buffer.toString()
        });
        fn();
      });
    },
    logger: false,
    secure: false
  });

  // start test smtp server
  await pify(server.listen.bind(server))(serverPort);

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_smtp: true,
      resolver,
      smtp_port: serverPort.toString(),
      allowlist: ['*.gov.co']
    })
    .create();

  // Create alias to receive emails
  await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      name: 'test',
      recipients: [`test@${IP_ADDRESS}`],
      is_enabled: true
    })
    .create();

  // the connecting IP claims (via PTR) to be this hostname
  // (Tangerine caches PTR answers under the reversed in-addr.arpa name)
  const claimedHostname = 'mx1.fcrdns-test.com';
  const reversedIp = `${senderAddress
    .split('.')
    .reverse()
    .join('.')}.in-addr.arpa`;

  // spoof dns records
  const map = new Map();
  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true)
  );
  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );
  map.set(
    `txt:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'TXT',
      [`${config.paidPrefix}${domain.verification_record}`],
      true
    )
  );
  map.set(
    `ptr:${reversedIp}`,
    resolver.spoofPacket(reversedIp, 'PTR', [claimedHostname], true)
  );
  await resolver.options.cache.mset(map);

  // allowlist the (public) connecting address so the message is not greylisted
  await t.context.client.set(`allowlist:${senderAddress}`, true);

  //
  // Raw SMTP client that issues XCLIENT so the transaction is attributed to the
  // spoofed public address (nodemailer cannot send XCLIENT). Resolves with the
  // server's reply to the message body, i.e. the reply that follows the 354
  // reply to DATA.
  //
  const send = async (subject) => {
    const raw = [
      `To: test@${domain.name}`,
      'From: legitimate@department.gov.co',
      `Subject: ${subject}`,
      'Content-Type: text/plain; charset=us-ascii',
      'Content-Transfer-Encoding: 7bit',
      '',
      subject
    ].join('\r\n');
    const replies = await sendRawSMTP({
      host: IP_ADDRESS,
      port: smtp.server.address().port,
      commands: [
        `XCLIENT ADDR=${senderAddress}`,
        // greet with a bracketed address literal: this is not an FQDN, so the
        // HELO hostname cannot itself contribute to the denylist check in
        // scenario 3 -- the reverse hostname is then the sole source of the
        // denylisted domain (this mirrors what nodemailer previously sent)
        `EHLO [${senderAddress}]`,
        'MAIL FROM:<legitimate@department.gov.co>',
        `RCPT TO:<test@${domain.name}>`,
        'DATA',
        `${raw}\r\n.`,
        'QUIT'
      ]
    });
    const dataIndex = replies.findIndex((reply) => reply.command === 'DATA');
    t.true(dataIndex !== -1, 'DATA command should have been sent');
    t.is(replies[dataIndex].code, 354);
    t.truthy(replies[dataIndex + 1], 'server must reply to the message body');
    return replies[dataIndex + 1];
  };

  //
  // Deliver a message that is expected to be accepted, then return the
  // delivered copy with header continuation lines unfolded so a header can be
  // matched as a single line.
  //
  const deliver = async (subject) => {
    const count = receivedEmails.length;
    const reply = await send(subject);
    t.is(
      reply.code,
      250,
      `message should be accepted (got ${reply.code} ${reply.text})`
    );
    await pWaitFor(() => receivedEmails.length > count, {
      timeout: ms('10s')
    });
    return receivedEmails[receivedEmails.length - 1].data.replace(
      /\r?\n[ \t]+/g,
      ' '
    );
  };

  // 1) the claimed hostname forward-confirms (its A record is the connecting
  //    address): the reverse hostname is trusted and advertised on the message
  await resolver.options.cache.mset(
    new Map([
      [
        `a:${claimedHostname}`,
        resolver.spoofPacket(claimedHostname, 'A', [senderAddress], true)
      ]
    ])
  );
  const confirmed = await deliver('fcrdns confirmed');
  t.regex(
    confirmed,
    new RegExp(
      `^X-Forward-Email-Sender: rfc822; .*, ${claimedHostname.replace(
        /\./g,
        '\\.'
      )}, ${senderAddress.replace(/\./g, '\\.')}\\r?$`,
      'm'
    )
  );

  // 2) the same PTR, but the hostname does not resolve to the connecting
  //    address (a spoofed reverse record): the reverse hostname must not be
  //    trusted, so only the IP is advertised
  await resolver.options.cache.mset(
    new Map([
      [
        `a:${claimedHostname}`,
        resolver.spoofPacket(claimedHostname, 'A', ['198.51.100.7'], true)
      ]
    ])
  );
  const unconfirmed = await deliver('fcrdns unconfirmed');
  t.regex(
    unconfirmed,
    new RegExp(
      `^X-Forward-Email-Sender: rfc822; .*, ${senderAddress.replace(
        /\./g,
        '\\.'
      )}\\r?$`,
      'm'
    )
  );
  t.false(unconfirmed.includes(claimedHostname));

  t.is(receivedEmails.length, 2);

  // 3) an unconfirmed reverse hostname is still subject to *negative* checks:
  //    denylisting its root domain must reject the message
  const claimedRootDomain = parseRootDomain(claimedHostname);
  await t.context.client.set(`denylist:${claimedRootDomain}`, true);
  const denylistedReply = await send('fcrdns unconfirmed but denylisted');
  t.true(
    denylistedReply.code >= 400,
    `denylisted message must be rejected (got ${denylistedReply.code} ${denylistedReply.text})`
  );
  t.regex(denylistedReply.text, /denylisted/i);
  t.is(receivedEmails.length, 2);
  await t.context.client.del(`denylist:${claimedRootDomain}`);

  // Clear the spoofed records so they do not bleed into subsequent tests via
  // the shared Tangerine Redis cache (prefixed 'tangerine:').
  await t.context.client.del(`tangerine:ptr:${reversedIp}`);
  await t.context.client.del(`tangerine:a:${claimedHostname}`);
  await t.context.client.del(`allowlist:${senderAddress}`);

  await server.close();
  await smtp.close();
});

test('vacation responders only reply to authentic senders who addressed the alias', async (t) => {
  const smtp = new MX({
    client: t.context.client,
    wsp: t.context.wsp
  });
  const { resolver } = smtp;
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });
  const port = await getPort();
  await smtp.listen(port);

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_smtp: true,
      resolver
    })
    .create();
  await t.context.aliasFactory
    .withState({
      name: 'away',
      has_imap: true,
      user: user._id,
      domain: domain._id,
      recipients: [],
      vacation_responder: {
        is_enabled: true,
        start_date: new Date(),
        subject: 'Out of Office',
        message: 'I am currently out of the office.'
      }
    })
    .create();

  const map = new Map();
  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true, ms('5m'))
  );
  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );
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
    `txt:${domain.dkim_key_selector}._domainkey.${domain.name}`,
    resolver.spoofPacket(
      `${domain.dkim_key_selector}._domainkey.${domain.name}`,
      'TXT',
      [`v=DKIM1; k=rsa; p=${domain.dkim_public_key.toString('base64')};`],
      true
    )
  );
  map.set(
    `txt:${env.WEB_HOST}`,
    resolver.spoofPacket(
      `${env.WEB_HOST}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );
  map.set(
    `cname:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'CNAME',
      [env.WEB_HOST],
      true
    )
  );
  map.set(
    `txt:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );
  map.set(
    `txt:_dmarc.${domain.name}`,
    resolver.spoofPacket(
      `_dmarc.${domain.name}`,
      'TXT',
      [
        `v=DMARC1; p=reject; pct=100; rua=mailto:dmarc-${domain.id}@forwardemail.net;`
      ],
      true
    )
  );

  // senders: one whose SPF does not allow our IP (e.g. a forged address),
  // and others whose SPF does
  const senders = {
    forged: 'victim-sender.net',
    hidden: 'hidden-sender.net',
    flooded: 'flooded-sender.net',
    // (a From address in SRS form, which unwraps to a victim elsewhere)
    srs: 'srs-attacker.net',
    real: 'real-sender.net'
  };
  for (const [kind, name] of Object.entries(senders)) {
    map.set(
      `mx:${name}`,
      resolver.spoofPacket(
        name,
        'MX',
        [{ exchange: IP_ADDRESS, priority: 0 }],
        true
      )
    );
    map.set(
      `txt:${name}`,
      resolver.spoofPacket(
        name,
        'TXT',
        [
          kind === 'forged'
            ? 'v=spf1 ip4:192.0.2.123 ?all'
            : `v=spf1 ip4:${IP_ADDRESS} -all`
        ],
        true
      )
    );
    map.set(
      `txt:_dmarc.${name}`,
      resolver.spoofPacket(`_dmarc.${name}`, 'TXT', ['v=DMARC1; p=none;'], true)
    );
  }

  await resolver.options.cache.mset(map);
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  // (the flooded sender already got today's auto-replies from other users)
  await t.context.client.set(
    `${config.smtpLimitNamespace}:auto_reply_to:${revHash(
      `sender@${senders.flooded}`
    )}:${getSmtpDayKey()}`,
    config.smtpAutoReplyDailyLimitPerRecipient
  );

  async function sendFrom(
    name,
    to = `away@${domain.name}`,
    from = `sender@${name}`
  ) {
    const mx = await asyncMxConnect({
      target: IP_ADDRESS,
      port: smtp.server.address().port,
      dnsOptions: {
        resolve: util.callbackify(resolver.resolve.bind(resolver))
      }
    });
    const transporter = nodemailer.createTransport({
      logger,
      debug: true,
      host: mx.host,
      port: mx.port,
      connection: mx.socket,
      ignoreTLS: true,
      secure: false,
      tls
    });
    await transporter.sendMail({
      envelope: {
        from: `sender@${name}`,
        to: [`away@${domain.name}`]
      },
      raw: `
To: ${to}
From: Sender <${from}>
Subject: Hello
Message-ID: <vacation-${name}@${name}>
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

Hello.`.trim()
    });
  }

  await sendFrom(senders.forged);
  // (sent to a hidden list, with the alias only in the envelope)
  await sendFrom(senders.hidden, 'undisclosed-recipients:;');
  await sendFrom(senders.flooded);
  const srsFrom = srs
    .forward('victim@srs-victim.net', env.WEB_HOST)
    .replace(/@[^@]+$/, `@${senders.srs}`);
  await sendFrom(senders.srs, `away@${domain.name}`, srsFrom);
  await sendFrom(senders.real);

  const repliedTo = async (name) =>
    Emails.exists({
      user: user._id,
      is_bounce: true,
      'envelope.to': `sender@${name}`
    });
  await pWaitFor(async () => Boolean(await repliedTo(senders.real)), {
    timeout: ms('15s')
  });
  await delay(1000);
  t.falsy(await repliedTo(senders.forged));
  t.falsy(await repliedTo(senders.hidden));
  t.falsy(await repliedTo(senders.flooded));
  t.falsy(
    await Emails.exists({
      user: user._id,
      is_bounce: true,
      'envelope.to': 'victim@srs-victim.net'
    })
  );
});

test('sieve vacation only replies to authentic senders who addressed the alias', async (t) => {
  // (mail that gets no reply does not use up the hourly limit)
  const { maxVacationsPerHour } = config.sieve;
  config.sieve.maxVacationsPerHour = 1;
  t.teardown(() => {
    config.sieve.maxVacationsPerHour = maxVacationsPerHour;
  });

  const sqlitePort = await getPort();
  const sqlite = new SQLite({
    client: t.context.client,
    subscriber: t.context.subscriber
  });
  await sqlite.listen(sqlitePort);
  const wsp = createWebSocketAsPromised({ port: sqlitePort });
  await wsp.open();
  const imapPort = await getPort();
  const imap = new IMAP(
    { client: t.context.client, subscriber: t.context.subscriber, wsp },
    false
  );
  await imap.listen(imapPort);
  const mxPort = await getPort();
  const mx = new MX({ client: t.context.client, wsp });
  mx.databaseMap = sqlite.databaseMap;
  await mx.listen(mxPort);
  const { resolver } = mx;
  t.teardown(async () => {
    await wsp.close();
    await sqlite.close();
    await imap.close();
    await mx.close();
  });

  const user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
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
  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      has_mx_record: true,
      has_txt_record: true,
      has_smtp: true
    })
    .create();
  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [],
      has_imap: true,
      imap_backup_at: null
    })
    .create();
  const password = await alias.createToken();
  await alias.save();
  await SieveScripts.create({
    user: user._id,
    domain: domain._id,
    alias: alias._id,
    name: 'Vacation',
    content: `require ["vacation"];
vacation :days 1 :subject "Away" "I am away.";`,
    is_active: true
  });

  const map = new Map();
  map.set(
    `a:${domain.name}`,
    resolver.spoofPacket(domain.name, 'A', [IP_ADDRESS], true, ms('5m'))
  );
  map.set(
    `mx:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    )
  );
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
    `txt:${domain.dkim_key_selector}._domainkey.${domain.name}`,
    resolver.spoofPacket(
      `${domain.dkim_key_selector}._domainkey.${domain.name}`,
      'TXT',
      [`v=DKIM1; k=rsa; p=${domain.dkim_public_key.toString('base64')};`],
      true
    )
  );
  map.set(
    `txt:${env.WEB_HOST}`,
    resolver.spoofPacket(
      `${env.WEB_HOST}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );
  map.set(
    `cname:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'CNAME',
      [env.WEB_HOST],
      true
    )
  );
  map.set(
    `txt:${domain.return_path}.${domain.name}`,
    resolver.spoofPacket(
      `${domain.return_path}.${domain.name}`,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );
  const senders = {
    forged: 'sieve-victim.net',
    hidden: 'sieve-hidden.net',
    real: 'sieve-real.net',
    // (a return path service the real sender uses as MAIL FROM)
    esp: 'sieve-esp.net'
  };
  for (const [kind, name] of Object.entries(senders)) {
    map.set(
      `txt:${name}`,
      resolver.spoofPacket(
        name,
        'TXT',
        [
          kind === 'forged'
            ? 'v=spf1 ip4:192.0.2.123 ?all'
            : `v=spf1 ip4:${IP_ADDRESS} -all`
        ],
        true,
        ms('5m')
      )
    );
    map.set(
      `txt:_dmarc.${name}`,
      resolver.spoofPacket(
        `_dmarc.${name}`,
        'TXT',
        ['v=DMARC1; p=none;'],
        true,
        ms('5m')
      )
    );
  }

  // (the real sender DKIM-signs their mail, with a return path elsewhere)
  const dkim = useDkim(resolver, map, senders.real);
  await resolver.options.cache.mset(map);
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  // (initialize the alias's database)
  const imapClient = new ImapFlow({
    host: IP_ADDRESS,
    port: imapPort,
    secure: false,
    auth: { user: `${alias.name}@${domain.name}`, pass: password },
    tls: { rejectUnauthorized: false },
    logger: false
  });
  await imapClient.connect();
  await imapClient.getMailboxLock('INBOX');
  await imapClient.logout();

  async function sendFrom(
    name,
    to = `${alias.name}@${domain.name}`,
    mailFrom = `sender@${name}`
  ) {
    const connection = await asyncMxConnect({
      target: IP_ADDRESS,
      port: mx.server.address().port,
      dnsOptions: {
        resolve: util.callbackify(resolver.resolve.bind(resolver))
      }
    });
    const transporter = nodemailer.createTransport({
      logger,
      host: connection.host,
      port: connection.port,
      connection: connection.socket,
      ignoreTLS: true,
      secure: false,
      tls,
      ...(name === senders.real ? { dkim } : {})
    });
    await transporter.sendMail({
      envelope: {
        from: mailFrom,
        to: [`${alias.name}@${domain.name}`]
      },
      raw: `
To: ${to}
From: Sender <sender@${name}>
Subject: Hello ${name}
Message-ID: <sieve-vacation-${name}@${name}>
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

Hello.`.trim()
    });
  }

  await sendFrom(senders.forged);
  await sendFrom(senders.hidden, 'undisclosed-recipients:;');
  // (replies go to the From address, not the MAIL FROM)
  await sendFrom(
    senders.real,
    `${alias.name}@${domain.name}`,
    `return-path-1@${senders.esp}`
  );

  const repliedTo = async (name) =>
    Emails.exists({
      user: user._id,
      is_bounce: true,
      'envelope.to': `sender@${name}`
    });
  await pWaitFor(async () => Boolean(await repliedTo(senders.real)), {
    timeout: ms('30s')
  });
  await delay(1000);
  t.falsy(await repliedTo(senders.forged));
  t.falsy(await repliedTo(senders.hidden));
  t.falsy(
    await Emails.exists({
      user: user._id,
      is_bounce: true,
      'envelope.to': `return-path-1@${senders.esp}`
    })
  );
});
