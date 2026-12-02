/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// Abuse reports (ARF) from feedback loops to the abuse address, read by the
// MX server (helpers/arf-report.js): a report about a message one of our users
// sent counts against their outbound reputation, a message reported as spam
// is learned, and neither is delivered; any other mail to the abuse address
// is delivered as before.
//

const util = require('node:util');
const { Writable } = require('node:stream');
const {
  createPublicKey,
  generateKeyPairSync,
  randomUUID
} = require('node:crypto');
const { Buffer } = require('node:buffer');

const { setTimeout: delay } = require('node:timers/promises');
const dayjs = require('dayjs-with-plugins');
const ip = require('ip');
const ms = require('ms');
const mxConnect = require('@forwardemail/mx-connect');
const nodemailer = require('nodemailer');

const MailComposer = require('nodemailer/lib/mail-composer');
const { ImapFlow } = require('imapflow');
const pWaitFor = require('p-wait-for');
const pify = require('pify');
const arf = require('spamscanner/arf');
const test = require('ava');
const { SMTPServer } = require('smtp-server');
const { dkimSign } = require('mailauth/lib/dkim/sign');
const { dkimVerify } = require('mailauth/lib/dkim/verify');

// (the emails sent are kept, and sent as before: set before anything below
//  loads the helper)
// eslint-disable-next-line import/order
const sendEmail = require('#helpers/email');

const emails = [];
require.cache[require.resolve('#helpers/email')].exports = (options) => {
  emails.push(options);
  return sendEmail(options);
};

const utils = require('../utils');

const MX = require('../../mx-server');
const SQLite = require('../../sqlite-server');
const IMAP = require('../../imap-server');

const Domains = require('#models/domains');
const { Aliases, Emails, Users } = require('#models');
const config = require('#config');
const createWebSocketAsPromised = require('#helpers/create-websocket-as-promised');
const env = require('#config/env');
const logger = require('#helpers/logger');
const spamScanner = require('#helpers/spam-scanner');
const { createFeedbackId } = require('#helpers/arf-report');
const { VERSION_KEY, getDayKey } = require('#helpers/spam-scanner-learned');
const {
  isBlocked,
  listBlocks,
  unblock,
  hasAlignedDkim,
  parseHeader
} = require('#helpers/arf-recipient-block');
const { isDestinationIssue } = require('#helpers/send-forwarding-issue-emails');
const arfSenderBlock = require('#helpers/arf-sender-block');
const {
  checkBounceForSpam,
  getDeliveryOutcome
} = require('#helpers/on-data-mx');

let getPort;
import('get-port').then((obj) => {
  getPort = obj.default;
});

const asyncMxConnect = pify(mxConnect);
const IP_ADDRESS = ip.address();
const tls = { rejectUnauthorized: false };

// a feedback loop at a truth source of the test environment (TRUTH_SOURCES)
const TRUTH_SOURCE = [...config.truthSources][0];
const FBL_DOMAIN = `arf.${TRUTH_SOURCE}`;
const FBL_ADDRESS = `feedback@${FBL_DOMAIN}`;

// (the feedback loops sign their reports, as they do, with this key)
const DKIM_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 });
const DKIM_SELECTOR = 'fbl';
const SIGNING_DOMAINS = new Set([FBL_DOMAIN, 'arf.otherprovider.net']);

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
  // (what earlier tests learned and read: KEYS takes the client's prefix
  //  as part of the pattern, and DEL adds it)
  const { keyPrefix } = t.context.client.options;
  const keys = [];
  for (const pattern of ['spam_scanner_learned*', 'arf_report*', 'arf_sender*'])
    for (const key of await t.context.client.keys(`${keyPrefix}${pattern}`))
      keys.push(key.slice(keyPrefix.length));
  if (keys.length > 0) await t.context.client.del(...keys);
});

test.afterEach.always(async (t) => {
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

async function createPaidUser(t) {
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
  return user;
}

//
// The MX server, with the abuse address (and bob) on a paid domain
// forwarding to a local SMTP server that keeps what it receives, the
// feedback loop's SPF and DMARC records, and a user who sent a message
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
        received.push({
          to: session.envelope.rcptTo.map((rcpt) => rcpt.address),
          raw: Buffer.concat(chunks).toString()
        });
        fn();
      });
    }
  });
  t.context.target = target;
  await pify(target.listen.bind(target))(targetPort);

  const user = await createPaidUser(t);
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
  const txt = (name, values) =>
    map.set(
      `txt:${name}`,
      resolver.spoofPacket(name, 'TXT', values, true, ms('5m'))
    );
  map.set('mx:test.com', mxRecord('test.com'));
  map.set(`mx:${domain.name}`, mxRecord(domain.name));
  map.set(`mx:${forwardDomain}`, mxRecord(forwardDomain));
  txt(domain.name, [`${config.paidPrefix}${domain.verification_record}`]);
  // (the feedback loops' mail passes SPF, aligned with their From domain,
  //  and so DMARC; and `arf.otherprovider.net` passes too, and is no truth
  //  source; and so does a sender of mail we forward, `sendertest.net`)
  for (const name of [FBL_DOMAIN, 'arf.otherprovider.net', 'sendertest.net']) {
    txt(name, [`v=spf1 ip4:${IP_ADDRESS} -all`]);
    txt(`_dmarc.${name}`, ['v=DMARC1; p=none']);
  }

  // (and publish the key their reports are signed with)
  const publicKey = DKIM_KEY.publicKey
    .export({ type: 'spki', format: 'der' })
    .toString('base64');
  for (const name of SIGNING_DOMAINS)
    txt(`${DKIM_SELECTOR}._domainkey.${name}`, [
      `v=DKIM1; k=rsa; p=${publicKey}`
    ]);

  await resolver.options.cache.mset(map);
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  for (const name of ['abuse', 'bob', 'carol'])
    await t.context.aliasFactory
      .withState({
        name,
        user: user._id,
        domain: domain._id,
        recipients: [`${name}@${forwardDomain}`]
      })
      .create();

  // the abuse address, and the feedback loop addresses whose reports are
  // read, for this test
  const { abuseEmail } = config;
  const reporters = new Set(config.arf.reporters);
  config.abuseEmail = `abuse@${domain.name}`;
  config.arf.reporters.clear();
  config.arf.reporters.add(FBL_ADDRESS);
  config.arf.reporters.add('feedback@arf.otherprovider.net');
  t.teardown(() => {
    config.abuseEmail = abuseEmail;
    config.arf.reporters.clear();
    for (const value of reporters) config.arf.reporters.add(value);
  });

  // a user on another domain who sent a message through our SMTP servers
  const sender = await createPaidUser(t);
  const senderDomain = await t.context.domainFactory
    .withState({
      members: [{ user: sender._id, group: 'admin' }],
      plan: sender.plan,
      resolver
    })
    .create();
  const messageId = `${randomUUID()}@${senderDomain.name}`;
  const email = await Emails.create({
    user: sender._id,
    domain: senderDomain._id,
    status: 'sent',
    envelope: {
      from: `news@${senderDomain.name}`,
      to: [`someone@${TRUTH_SOURCE}`, `else@${TRUTH_SOURCE}`]
    },
    message: Buffer.from('test'),
    messageId: `<${messageId}>`,
    headers: { Subject: 'test' },
    date: new Date()
  });

  // another message the user sent, to the same recipients
  async function createEmail() {
    const id = `${randomUUID()}@${senderDomain.name}`;
    const created = await Emails.create({
      user: sender._id,
      domain: senderDomain._id,
      status: 'sent',
      envelope: {
        from: `news@${senderDomain.name}`,
        to: [`someone@${TRUTH_SOURCE}`, `else@${TRUTH_SOURCE}`]
      },
      message: Buffer.from('test'),
      messageId: `<${id}>`,
      headers: { Subject: 'test' },
      date: new Date()
    });
    return { email: created, messageId: id };
  }

  // (`signed`: signed by a feedback loop's domain its From address is at)
  async function send(
    raw,
    { from, to = [config.abuseEmail], signed = true } = {}
  ) {
    const fromDomain = /^from:[^\n]*@([^>\s]+)/im
      .exec(String(raw))?.[1]
      ?.toLowerCase();
    if (signed && SIGNING_DOMAINS.has(fromDomain)) {
      const { signatures } = await dkimSign(Buffer.from(raw), {
        canonicalization: 'relaxed/relaxed',
        signTime: new Date(),
        signatureData: [
          {
            signingDomain: fromDomain,
            selector: DKIM_SELECTOR,
            privateKey: DKIM_KEY.privateKey.export({
              type: 'pkcs8',
              format: 'pem'
            })
          }
        ]
      });
      raw = Buffer.concat([Buffer.from(signatures), Buffer.from(raw)]);
    }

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
    return transporter.sendMail({ envelope: { from, to }, raw });
  }

  return {
    createEmail,
    forwardDomain,
    domain,
    received,
    send,
    sender,
    senderDomain,
    email,
    messageId
  };
}

// a message as one of our SMTP servers sent it (with the fields they set),
// or as our MX server forwarded it for `client`
function original({ email, messageId, senderDomain, client, body }) {
  return [
    `From: news@${senderDomain.name}`,
    `To: someone@${TRUTH_SOURCE}`,
    'Subject: Limited offer',
    `Message-ID: <${messageId}>`,
    'Date: Mon, 19 Oct 2026 10:00:00 +0000',
    `X-Forward-Email-ID: ${email.id}`,
    client
      ? `X-Forward-Email-Sender: rfc822; ${client}`
      : `X-Forward-Email-Sender: rfc822; news@${senderDomain.name}, smtp.${env.WEB_HOST}, 192.0.2.1`,
    'Content-Type: text/plain; charset=us-ascii',
    '',
    body ||
      'Zorbic vantaflux quimberly offer: claim your plexoria reward at http://plexoria.example.com/claim today',
    ''
  ].join('\r\n');
}

function report(
  options,
  {
    from = FBL_ADDRESS,
    feedbackType = 'abuse',
    originalRcptTo = `someone@${TRUTH_SOURCE}`
  } = {}
) {
  return arf.create({
    feedbackType,
    userAgent: 'Feedback/1.0',
    from,
    to: config.abuseEmail,
    originalMessage: Buffer.from(original(options)),
    ...(originalRcptTo ? { originalRcptTo } : {}),
    sourceIp: '192.0.2.1'
  });
}

async function getReports(user) {
  const found = await Users.findById(user._id)
    .select(config.userFields.smtpReputationReports)
    .lean()
    .exec();
  return found[config.userFields.smtpReputationReports] || [];
}

test.serial(
  'a report about a message a user sent counts against them, is learned, and is not delivered',
  async (t) => {
    const setupResult = await setup(t);
    const { received, send, sender, email } = setupResult;

    const info = await send(report(setupResult), {
      from: `fbl@${FBL_DOMAIN}`
    });
    t.deepEqual(info.accepted, [config.abuseEmail]);

    const reports = await getReports(sender);
    t.is(reports.length, 1);
    t.is(reports[0].truth_source, TRUTH_SOURCE);
    t.is(reports[0].category, 'spam');
    t.is(reports[0].email.toString(), email._id.toString());
    // (the recipient reported, one of the message's)
    t.is(reports[0].recipient, `someone@${TRUTH_SOURCE}`);

    // (learned, for every server)
    t.is(await t.context.client.get(VERSION_KEY), '1');
    t.is(await t.context.client.hget(getDayKey(Date.now()), 'n'), '1');

    // (and not delivered to the abuse address)
    await new Promise((resolve) => {
      setTimeout(resolve, 1000);
    });
    t.is(received.length, 0);
  }
);

test.serial(
  'a report from a feedback loop listed that is no truth source, as a report service is, counts too',
  async (t) => {
    const setupResult = await setup(t);
    const { received, send, sender, email } = setupResult;
    await send(
      report(setupResult, { from: 'feedback@arf.otherprovider.net' }),
      { from: 'fbl@arf.otherprovider.net' }
    );
    const reports = await getReports(sender);
    t.is(reports.length, 1);
    t.is(reports[0].truth_source, 'otherprovider.net');
    t.is(reports[0].email.toString(), email._id.toString());
    await new Promise((resolve) => {
      setTimeout(resolve, 1000);
    });
    t.is(received.length, 0);
  }
);

test.serial(
  'a report in another layout than multipart/report, as Abusix sends one, counts against the sender and is not delivered',
  async (t) => {
    const setupResult = await setup(t);
    const { received, send, sender, email } = setupResult;
    // (the header of the message reported, as a file)
    const header = original(setupResult).split('\r\n\r\n')[0];
    const raw = [
      `From: Feedback Service <${FBL_ADDRESS}>`,
      `To: ${config.abuseEmail}`,
      'Subject: Spam trap report',
      `Message-ID: <${randomUUID()}@${FBL_DOMAIN}>`,
      'Date: Mon, 19 Oct 2026 11:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="outer"',
      '',
      '--outer',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>This message was received at a spam trap.</p>',
      '--outer',
      'Content-Type: application/json; name="xarf.json"',
      'Content-Disposition: attachment; filename="xarf.json"',
      '',
      '{"Version":"4"}',
      '--outer',
      'Content-Type: text/plain; name="feedback-report.txt"',
      'Content-Disposition: attachment; filename="feedback-report.txt"',
      '',
      'Feedback-Type: abuse',
      'User-Agent: Feedback/1.0',
      'Version: 1',
      '--outer',
      'Content-Type: text/plain; name="original-headers.txt"',
      'Content-Disposition: attachment; filename="original-headers.txt"',
      '',
      header,
      '',
      '--outer--',
      ''
    ].join('\r\n');
    await send(raw, { from: `fbl@${FBL_DOMAIN}` });
    const reports = await getReports(sender);
    t.is(reports.length, 1);
    t.is(reports[0].email.toString(), email._id.toString());
    await new Promise((resolve) => {
      setTimeout(resolve, 1000);
    });
    t.is(received.length, 0);
  }
);

// a report that has nothing of the message but its CFBL-Feedback-ID field,
// as a mailbox provider may send one (RFC 9477 Section 8.2)
function feedbackIdReport(value) {
  return arf
    .create({
      feedbackType: 'abuse',
      userAgent: 'Feedback/1.0',
      from: FBL_ADDRESS,
      to: config.abuseEmail,
      originalMessage: `CFBL-Feedback-ID: ${value}\r\n`,
      sourceIp: '192.0.2.1'
    })
    .replace(
      'Content-Type: message/rfc822\r\nContent-Disposition: inline',
      'Content-Type: text/rfc822-headers'
    );
}

test.serial(
  'a report with only the CFBL-Feedback-ID we gave a message a user sent counts against them, and one we did not make counts against no one',
  async (t) => {
    const setupResult = await setup(t);
    const { received, send, sender, email, createEmail } = setupResult;
    const feedbackId = createFeedbackId(email.id);

    // (the email's ID with the code of another email, and with none)
    const other = await createEmail();
    const [, otherCode] = createFeedbackId(other.email.id).split(':');
    for (const value of [`${email.id}:${otherCode}`, email.id]) {
      const raw = feedbackIdReport(value);
      t.true(raw.includes('Content-Type: text/rfc822-headers'));
      await send(raw, { from: `fbl@${FBL_DOMAIN}` });
    }

    // (nothing came of them, so the abuse address has them, as before)
    await pWaitFor(() => received.length === 2, { timeout: ms('20s') });
    t.deepEqual(await getReports(sender), []);

    // (ours, folded on two lines, as a field may be)
    await send(
      feedbackIdReport(
        `${feedbackId.slice(0, 30)}\r\n ${feedbackId.slice(30)}`
      ),
      { from: `fbl@${FBL_DOMAIN}` }
    );
    const reports = await getReports(sender);
    t.is(reports.length, 1);
    t.is(reports[0].truth_source, TRUTH_SOURCE);
    t.is(reports[0].category, 'spam');
    t.is(reports[0].email.toString(), email._id.toString());

    // (and it is not delivered to the abuse address)
    await new Promise((resolve) => {
      setTimeout(resolve, 1000);
    });
    t.is(received.length, 2);
  }
);

test.serial(
  'a virus report counts against the sender and is not learned as spam',
  async (t) => {
    const setupResult = await setup(t);
    const { received, send, sender } = setupResult;
    await send(report(setupResult, { feedbackType: 'virus' }), {
      from: `fbl@${FBL_DOMAIN}`
    });
    const reports = await getReports(sender);
    t.is(reports.length, 1);
    t.is(reports[0].category, 'virus');
    t.is(await t.context.client.get(VERSION_KEY), null);
    t.is(received.length, 0);
  }
);

test.serial(
  'a report about a message from elsewhere counts against no one, is not learned without a field we made for its copy, and is delivered as before',
  async (t) => {
    const setupResult = await setup(t);
    const { received, send, sender } = setupResult;
    // (a message from elsewhere that names a message one of our users sent:
    //  only our own servers' X-Forward-Email-Sender is trusted; and with no
    //  X-Forward-Email-Report field we made for a copy we forwarded, it is
    //  not learned, as anyone could report a message of their own)
    await send(
      report({
        ...setupResult,
        client: 'x@test.com, mail.test.com, 192.0.2.7'
      }),
      { from: `fbl@${FBL_DOMAIN}` }
    );
    t.deepEqual(await getReports(sender), []);
    t.is(await t.context.client.get(VERSION_KEY), null);
    // (nothing came of it, so the abuse address has it, as before)
    await pWaitFor(
      () =>
        received.some((message) =>
          message.to.some((address) => address.startsWith('abuse@'))
        ),
      { timeout: ms('20s') }
    );
  }
);

test.serial('each report is read once', async (t) => {
  const setupResult = await setup(t);
  const { received, send, sender } = setupResult;
  const raw = report(setupResult);
  await send(raw, { from: `fbl@${FBL_DOMAIN}` });
  await send(raw, { from: `fbl@${FBL_DOMAIN}` });
  const reports = await getReports(sender);
  t.is(reports.length, 1);
  t.is(await t.context.client.get(VERSION_KEY), '1');
  t.is(received.length, 0);
});

test.serial(
  'mail to the abuse address that is no feedback loop report is delivered as before',
  async (t) => {
    const setupResult = await setup(t);
    const { domain, received, send, sender } = setupResult;

    // (from an address of the feedback loop's domain that is not its own)
    await send(report(setupResult, { from: `someone@${FBL_DOMAIN}` }), {
      from: `fbl@${FBL_DOMAIN}`
    });
    // (from another address of a feedback loop's domain, signed by it)
    await send(report(setupResult, { from: 'someone@arf.otherprovider.net' }), {
      from: 'fbl@arf.otherprovider.net'
    });
    // (to someone else as well)
    await send(report(setupResult), {
      from: `fbl@${FBL_DOMAIN}`,
      to: [config.abuseEmail, `bob@${domain.name}`]
    });
    // (and a message that is no report)
    await send(
      [
        `From: ${FBL_ADDRESS}`,
        `To: ${config.abuseEmail}`,
        'Subject: Hello',
        `Message-ID: <${randomUUID()}@${FBL_DOMAIN}>`,
        'Date: Mon, 19 Oct 2026 10:00:00 +0000',
        '',
        'Not a report.',
        ''
      ].join('\r\n'),
      { from: `fbl@${FBL_DOMAIN}` }
    );

    await pWaitFor(
      () =>
        received.filter((message) =>
          message.to.some((address) => address.startsWith('abuse@'))
        ).length === 4,
      { timeout: ms('20s') }
    );
    t.true(
      received.some((message) =>
        message.to.some((address) => address.startsWith('bob@'))
      )
    );
    t.deepEqual(await getReports(sender), []);
    t.is(await t.context.client.get(VERSION_KEY), null);
  }
);

test.serial(
  'with ARF_ENABLED=false reports are delivered as before',
  async (t) => {
    const setupResult = await setup(t);
    const { received, send, sender } = setupResult;
    config.arf.enabled = false;
    t.teardown(() => {
      config.arf.enabled = true;
    });
    await send(report(setupResult), { from: `fbl@${FBL_DOMAIN}` });
    await pWaitFor(() => received.length === 1, { timeout: ms('20s') });
    t.deepEqual(await getReports(sender), []);
  }
);

test.serial(
  'a recipient a feedback loop hides counts once a day, however many messages they report',
  async (t) => {
    const setupResult = await setup(t);
    const { createEmail, received, send, sender } = setupResult;
    for (let i = 0; i < 3; i++) {
      const another = await createEmail();

      await send(
        report({ ...setupResult, ...another }, { originalRcptTo: null }),
        {
          from: `fbl@${FBL_DOMAIN}`
        }
      );
    }

    const reports = await getReports(sender);
    t.is(reports.length, 1);
    t.is(reports[0].recipient, `postmaster@${TRUTH_SOURCE}`);
    // (all three were read, and learned once: they are copies of one message)
    t.is(received.length, 0);
  }
);

test.serial('a report of another type is delivered as before', async (t) => {
  const setupResult = await setup(t);
  const { received, send, sender } = setupResult;
  await send(report(setupResult, { feedbackType: 'not-spam' }), {
    from: `fbl@${FBL_DOMAIN}`
  });
  await pWaitFor(() => received.length === 1, { timeout: ms('20s') });
  t.deepEqual(await getReports(sender), []);
  t.is(await t.context.client.get(VERSION_KEY), null);
});

test.serial(
  'mail from elsewhere keeps no X-Forward-Email-ID it carried',
  async (t) => {
    const setupResult = await setup(t);
    const { domain, email, received, send } = setupResult;
    // (so it cannot name a message one of our users sent, and have reports of
    //  it counted against them)
    await send(
      [
        `From: sender@test.com`,
        `To: bob@${domain.name}`,
        'Subject: Hello',
        `Message-ID: <${randomUUID()}@test.com>`,
        'Date: Mon, 19 Oct 2026 10:00:00 +0000',
        `X-Forward-Email-ID: ${email.id}`,
        '',
        'Hello Bob.',
        ''
      ].join('\r\n'),
      { from: 'sender@test.com', to: [`bob@${domain.name}`] }
    );
    await pWaitFor(() => received.length === 1, { timeout: ms('20s') });
    t.notRegex(received[0].raw.split('\r\n\r\n')[0], /^x-forward-email-id:/im);
    t.regex(received[0].raw, /^X-Forward-Email-Sender: rfc822; /m);
  }
);

test.serial(
  'a recipient who reports mail we forwarded stops that sender’s mail to them alone',
  async (t) => {
    const setupResult = await setup(t);
    const { domain, forwardDomain, received, send } = setupResult;
    const message = (to) =>
      [
        'From: news@sendertest.net',
        `To: ${to}`,
        'Subject: Weekly deals',
        `Message-ID: <${randomUUID()}@sendertest.net>`,
        'Date: Mon, 19 Oct 2026 10:00:00 +0000',
        // (one a sender adds is not kept)
        'X-Forward-Email-Report: v=1; d=x; s=x; m=x',
        '',
        'Deals of the week.',
        ''
      ].join('\r\n');

    // (a sender that passes DMARC: the copy forwarded to bob carries the field
    //  a report of it brings back)
    await send(message(`bob@${domain.name}`), {
      from: 'news@sendertest.net',
      to: [`bob@${domain.name}`]
    });
    await pWaitFor(() => received.length === 1, { timeout: ms('20s') });
    const copy = received[0].raw;
    const fields = copy
      .split('\r\n\r\n')[0]
      .replace(/\r\n[ \t]+/g, ' ')
      .split('\r\n')
      .filter((line) => /^x-forward-email-report:/i.test(line));
    t.is(fields.length, 1);
    t.false(fields[0].includes('d=x;'));

    // bob reports it to their mailbox provider, whose feedback loop reports it
    await send(
      arf.create({
        feedbackType: 'abuse',
        userAgent: 'Feedback/1.0',
        from: FBL_ADDRESS,
        to: config.abuseEmail,
        originalMessage: Buffer.from(copy)
      }),
      { from: `fbl@${FBL_DOMAIN}` }
    );
    t.true(
      await isBlocked(t.context.client, {
        recipient: `bob@${domain.name}`,
        destination: `bob@${forwardDomain}`,
        sender: 'news@sendertest.net'
      })
    );
    const bob = await Aliases.findOne({ domain: domain._id, name: 'bob' })
      .lean()
      .exec();
    const blocks = await listBlocks(
      t.context.client,
      bob._id,
      `bob@${domain.name}`
    );
    t.is(blocks.length, 1);
    t.is(blocks[0].sender, 'news@sendertest.net');
    t.is(received.length, 1);

    // the sender's next message to bob gets a temporary error
    const next = message(`bob@${domain.name}`);
    const err = await t.throwsAsync(
      send(next, { from: 'news@sendertest.net', to: [`bob@${domain.name}`] })
    );
    t.is(err.responseCode, 421);
    t.false(err.response.includes('recipient'));

    // and carol still gets it, also in one transaction with bob (which is
    // not held up for bob)
    await send(message(`carol@${domain.name}`), {
      from: 'news@sendertest.net',
      to: [`carol@${domain.name}`, `bob@${domain.name}`]
    });
    await pWaitFor(() => received.length === 2, { timeout: ms('20s') });
    t.deepEqual(received[1].to, [`carol@${forwardDomain}`]);

    // (and once lifted, the message refused is delivered when tried again:
    //  the block counted against it nowhere, e.g. greylisting)
    t.true(
      await unblock(
        t.context.client,
        bob._id,
        `bob@${forwardDomain}`,
        'news@sendertest.net'
      )
    );
    await send(next, {
      from: 'news@sendertest.net',
      to: [`bob@${domain.name}`]
    });
    await pWaitFor(() => received.length === 3, { timeout: ms('20s') });
    t.deepEqual(received[2].to, [`bob@${forwardDomain}`]);
    const blockErr = Object.assign(new Error('Try again later'), {
      responseCode: 421,
      isRecipientBlock: true
    });
    t.false(
      isDestinationIssue({
        destination: `bob@${forwardDomain}`,
        err: blockErr,
        isRetryWindowExceeded: true
      })
    );

    // (and so does mail from another sender to bob)
    await send(
      [
        'From: sender@test.com',
        `To: bob@${domain.name}`,
        'Subject: Hello',
        `Message-ID: <${randomUUID()}@test.com>`,
        'Date: Mon, 19 Oct 2026 10:00:00 +0000',
        '',
        'Hello Bob.',
        ''
      ].join('\r\n'),
      { from: 'sender@test.com', to: [`bob@${domain.name}`] }
    );
    await pWaitFor(() => received.length === 4, { timeout: ms('20s') });
    t.deepEqual(received[3].to, [`bob@${forwardDomain}`]);
  }
);

// (the values of a field of a message's header, each on one line)
function getFields(raw, name) {
  return raw
    .split('\r\n\r\n')[0]
    .replace(/\r\n[ \t]+/g, ' ')
    .split('\r\n')
    .filter((line) => line.toLowerCase().startsWith(`${name.toLowerCase()}:`))
    .map((line) => line.slice(name.length + 1).trim());
}

test.serial(
  'a copy we forward names the abuse address, and a report of its CFBL-Feedback-ID and Message-ID alone stops its sender for its recipient',
  async (t) => {
    const setupResult = await setup(t);
    const { domain, forwardDomain, received, send } = setupResult;
    // (the abuse address is at the domain we sign with)
    const { signingDomain, selector, privateKey } = config.signatureData;
    config.signatureData.signingDomain = domain.name;
    t.teardown(() => {
      config.signatureData.signingDomain = signingDomain;
    });
    const message = (to, messageId, fields = []) =>
      [
        'From: news@sendertest.net',
        `To: ${to}`,
        'Subject: Weekly deals',
        `Message-ID: <${messageId}>`,
        'Date: Mon, 19 Oct 2026 10:00:00 +0000',
        ...fields,
        '',
        'Deals of the week.',
        ''
      ].join('\r\n');

    const messageId = `${randomUUID()}@sendertest.net`;
    await send(message(`bob@${domain.name}`, messageId), {
      from: 'news@sendertest.net',
      to: [`bob@${domain.name}`]
    });
    await pWaitFor(() => received.length === 1, { timeout: ms('20s') });
    const copy = received[0].raw;
    t.deepEqual(getFields(copy, 'CFBL-Address'), [
      `${config.abuseEmail}; report=arf`
    ]);
    const ids = getFields(copy, 'CFBL-Feedback-ID');
    t.is(ids.length, 1);
    // (the X-Forward-Email-Report field of the copy, as the field allows)
    t.is(
      ids[0].replace(/\s+/g, ''),
      getFields(copy, 'X-Forward-Email-Report')[0]
        .replace(/\s+/g, '')
        .replace('.', ':')
    );
    t.regex(ids[0].replace(/\s+/g, ''), /^[\w:-]+$/);

    // (our signature of the copy passes and covers both fields)
    const { results } = await dkimVerify(Buffer.from(copy), {
      async resolver(name, type) {
        if (type === 'TXT' && name === `${selector}._domainkey.${domain.name}`)
          return [
            [
              `v=DKIM1; k=rsa; p=${createPublicKey(privateKey)
                .export({ type: 'spki', format: 'der' })
                .toString('base64')}`
            ]
          ];
        const err = new Error('not found');
        err.code = 'ENOTFOUND';
        throw err;
      }
    });
    const ours = results.find((result) => result.signingDomain === domain.name);
    t.is(ours.status.result, 'pass');
    const signed = new Set(
      ours.signingHeaders.keys
        .split(':')
        .map((name) => name.trim().toLowerCase())
    );
    t.true(signed.has('cfbl-address'));
    t.true(signed.has('cfbl-feedback-id'));

    // a report with nothing of the copy but that field and a Message-ID
    // (RFC 9477 Section 8.2): of another message, then of the copy
    const onlyFields = (id) =>
      arf
        .create({
          feedbackType: 'abuse',
          userAgent: 'Feedback/1.0',
          from: FBL_ADDRESS,
          to: config.abuseEmail,
          originalMessage: `Message-ID: <${id}>\r\nCFBL-Feedback-ID: ${ids[0]}\r\n`
        })
        .replace(
          'Content-Type: message/rfc822\r\nContent-Disposition: inline',
          'Content-Type: text/rfc822-headers'
        );
    const block = {
      recipient: `bob@${domain.name}`,
      destination: `bob@${forwardDomain}`,
      sender: 'news@sendertest.net'
    };
    await send(onlyFields(`${randomUUID()}@sendertest.net`), {
      from: `fbl@${FBL_DOMAIN}`
    });
    t.false(await isBlocked(t.context.client, block));
    await send(onlyFields(messageId), { from: `fbl@${FBL_DOMAIN}` });
    t.true(await isBlocked(t.context.client, block));

    // mail that has a feedback loop field of its own, or a signature that
    // names one, is forwarded as it is
    await send(
      message(`carol@${domain.name}`, `${randomUUID()}@sendertest.net`, [
        'CFBL-Address: fbl@sendertest.net; report=arf'
      ]),
      { from: 'news@sendertest.net', to: [`carol@${domain.name}`] }
    );
    await send(
      message(`carol@${domain.name}`, `${randomUUID()}@sendertest.net`, [
        'DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=other.example;',
        ' s=x; h=From:To:Subject:CFBL-',
        ' Address:CFBL-Feedback-ID; bh=AAAA; b=AAAA'
      ]),
      { from: 'news@sendertest.net', to: [`carol@${domain.name}`] }
    );
    await pWaitFor(
      () => received.filter((m) => m.to[0].startsWith('carol@')).length === 2,
      { timeout: ms('20s') }
    );
    const [first, second] = received
      .filter((m) => m.to[0].startsWith('carol@'))
      .map((m) => m.raw);
    t.deepEqual(getFields(first, 'CFBL-Address'), [
      'fbl@sendertest.net; report=arf'
    ]);
    t.deepEqual(getFields(first, 'CFBL-Feedback-ID'), []);
    t.deepEqual(getFields(second, 'CFBL-Address'), []);
    t.deepEqual(getFields(second, 'CFBL-Feedback-ID'), []);
    // (each still carries the field a full report brings back)
    t.is(getFields(first, 'X-Forward-Email-Report').length, 1);
    t.is(getFields(second, 'X-Forward-Email-Report').length, 1);
  }
);

// (a session of mail that passes DMARC as `sender`, to `recipients`)
function passing(sender, recipients = []) {
  return {
    dmarc: {
      status: {
        result: 'pass',
        header: { from: sender.slice(sender.indexOf('@') + 1) }
      }
    },
    originalFromAddress: sender,
    envelope: { rcptTo: recipients.map((address) => ({ address })) }
  };
}

// (a domain of ours, of a paying owner of its own unless one is given)
async function createOwnedDomain(t, user = null) {
  const owner = user || (await createPaidUser(t));
  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: owner._id, group: 'admin' }],
      plan: owner.plan
    })
    .create();
  return { owner, domain };
}

test.serial(
  'a sender is denylisted only by several paying owners, of the recipients its mail reached, for mail its own domain signed',
  async (t) => {
    const { client } = t.context;
    const resolver = {
      async resolve() {
        const err = new Error('not found');
        err.code = 'ENOTFOUND';
        throw err;
      }
    };
    const { recordReport, countRecipients, getKeys } = arfSenderBlock;
    const listed = (name) => client.get(`denylist:${name}`);
    const unlist = (...names) =>
      client.del(...names.map((name) => `denylist:${name}`));
    const { senderBlockMinAge } = config.arf;
    t.teardown(() => {
      config.arf.senderBlockMinAge = senderBlockMinAge;
    });
    const owned = [];
    for (let i = 0; i < 8; i++) owned.push(await createOwnedDomain(t));
    const at = (i) => `reader${i}@readers.example.net`;
    const count = (sender, i, extra = {}) =>
      recordReport(client, resolver, {
        sender,
        recipient: at(i),
        time: Date.now() + 1000,
        dkim: true,
        domain: owned[i].domain._id,
        ...extra
      });

    // the first report starts the watch, and blocks no one; nor does a
    // report of mail received before it, or more reports by one owner: of
    // other addresses (whichever of a domain's members has them), or of
    // another of their domains
    const sender = 'promo@campaign.example.net';
    // (counted, and listed, by its domain)
    const name = 'campaign.example.net';
    t.deepEqual(await count(sender, 0), []);
    t.truthy(await client.get(getKeys(name)[0]));
    t.deepEqual(await count(sender, 1, { time: Date.now() - 60_000 }), []);
    t.is(await client.scard(getKeys(name)[1]), 0);
    const second = await createOwnedDomain(t, owned[1].owner);
    for (let i = 0; i < 5; i++) {
      t.deepEqual(await count(sender, 1, { recipient: at(100 + i) }), []);
      t.deepEqual(
        await count(sender, 1, {
          recipient: at(200 + i),
          domain: second.domain._id
        }),
        []
      );
    }

    t.is(await client.scard(getKeys(name)[1]), 1);
    for (let i = 2; i <= 4; i++) t.deepEqual(await count(sender, i), []);
    await countRecipients(client, passing(sender, [at(50)]));
    t.is(await listed(name), null);

    // (nor a report of mail SPF alone passed for, of a domain with no
    //  paying owner, or of none)
    t.deepEqual(await count(sender, 5, { dkim: false }), []);
    t.deepEqual(await count(sender, 5, { dkim: undefined }), []);
    const free = await t.context.userFactory.create();
    const unpaid = await t.context.domainFactory
      .withState({ members: [{ user: free._id, group: 'admin' }] })
      .create();
    t.deepEqual(await count(sender, 5, { domain: unpaid._id }), []);
    t.deepEqual(await count(sender, 5, { domain: undefined }), []);
    // (or of an owner whose plan has run out, or who is banned)
    const lapsed = await createOwnedDomain(t);
    await Users.updateOne(
      { _id: lapsed.owner._id },
      {
        $set: {
          [config.userFields.planExpiresAt]: new Date(Date.now() - ms('90d'))
        }
      }
    );
    t.deepEqual(await count(sender, 5, { domain: lapsed.domain._id }), []);
    const banned = await createOwnedDomain(t);
    await Users.updateOne(
      { _id: banned.owner._id },
      { $set: { [config.userFields.isBanned]: true } }
    );
    t.deepEqual(await count(sender, 5, { domain: banned.domain._id }), []);
    t.is(await client.scard(getKeys(name)[1]), 4);

    // nor does the fifth owner's report while the watch is young: the
    // recipients the sender's mail reaches are still to be counted
    t.deepEqual(await count(sender, 5), []);
    t.is(await client.scard(getKeys(name)[1]), 5);
    t.is(await listed(name), null);

    // once it is old enough, the next report puts the sender's domain on
    // the denylist (the one everything else uses), for a while
    await client.set(
      getKeys(name)[0],
      Date.now() - config.arf.senderBlockMinAge - 1000,
      'PX',
      config.arf.senderBlockWindow
    );
    emails.length = 0;
    t.deepEqual(await count(sender, 6), [name]);
    t.is(await listed(name), 'true');
    t.is(await listed(sender), null);
    // (our alerts address is told, once, with where to remove it)
    t.is(emails.length, 1);
    t.is(emails[0].message.to, config.alertsEmail);
    t.true(emails[0].message.subject.includes(name));
    t.true(
      emails[0].locals.message.includes(
        `/admin/denylist?key=${encodeURIComponent(name)}`
      )
    );
    const ttl = await client.pttl(`denylist:${name}`);
    t.true(ttl > 0 && ttl <= config.arf.senderBlockDuration);
    config.arf.senderBlockMinAge = 0;

    // (a signature counts when it is of the From domain or one above it,
    //  of the whole body: not of another name under the same domain)
    const signed = (signingDomain, status = {}) => ({
      ...passing('a@news.sender.example.net'),
      alignedDKIMResults: [
        { signingDomain, status: { result: 'pass', ...status } }
      ]
    });
    t.true(hasAlignedDkim(signed('news.sender.example.net')));
    t.true(hasAlignedDkim(signed('sender.example.net')));
    t.false(hasAlignedDkim(signed('other.sender.example.net')));
    t.false(hasAlignedDkim(signed('sender.example.net', { underSized: 9 })));
    t.false(hasAlignedDkim(signed('sender.example.net', { result: 'fail' })));
    t.false(hasAlignedDkim(passing('a@news.sender.example.net')));

    // (not the registered domain above it, nor another name under it)
    t.is(await listed('example.net'), null);
    t.is(await listed('other.example.net'), null);
    // (and the count starts again)
    t.is(await client.scard(getKeys(name)[1]), 0);
    await unlist(name);

    // (recipients are counted only of mail that passes DMARC as the sender,
    //  and with the setting on)
    await countRecipients(client, passing(sender, [at(60)]));
    t.is(await client.scard(getKeys(name)[2]), 1);
    await countRecipients(client, {
      ...passing(sender, [at(61)]),
      dmarc: { status: { result: 'fail' } }
    });
    await countRecipients(client, {
      ...passing(sender, [at(62)]),
      dmarc: { status: { result: 'pass', header: { from: 'other.example' } } }
    });
    config.arf.senderBlock = false;
    await countRecipients(client, passing(sender, [at(63)]));
    config.arf.senderBlock = true;
    t.is(await client.scard(getKeys(name)[2]), 1);

    // a newsletter with many readers, of whom as many owners report it, is
    // not, until a tenth of them have (7 of those 60 and their own 7)
    const news = 'news@newsletter.example.net';
    const newsName = 'newsletter.example.net';
    await count(news, 0);
    for (let i = 0; i < 6; i++)
      await countRecipients(
        client,
        passing(
          news,
          Array.from({ length: 10 }, (_, j) => at(1000 + i * 10 + j))
        )
      );
    t.is(await client.scard(getKeys(newsName)[2]), 60);
    for (let i = 1; i <= 6; i++) t.deepEqual(await count(news, i), []);
    t.is(await listed(newsName), null);
    t.deepEqual(await count(news, 7), [newsName]);
    t.is(await listed(newsName), 'true');
    t.is(await listed(news), null);
    await unlist(newsName);

    // a sender at a domain many senders share (on the allowlist, or a truth
    // source) is counted and listed by its address: never the domain
    const shared = `spammer@${TRUTH_SOURCE}`;
    await count(shared, 0);
    for (let i = 1; i <= 4; i++) await count(shared, i);
    t.deepEqual(await count(shared, 5), [shared]);
    t.is(await listed(shared), 'true');
    t.is(await listed(TRUTH_SOURCE), null);
    t.is(await client.get(getKeys(TRUTH_SOURCE)[0]), null);
    await unlist(shared);

    // nor an address that is on the allowlist itself
    const trusted = 'billing@trusted-sender.example.net';
    await client.set(`allowlist:${trusted}`, 'true');
    for (let i = 0; i <= 6; i++) t.deepEqual(await count(trusted, i), []);
    t.is(await listed(trusted), null);
    t.is(await client.get(getKeys(trusted)[0]), null);
    await client.del(`allowlist:${trusted}`);

    // and never our own mail, mail whose sender did not pass DMARC (its
    // field names none), or a report with no time
    for (const report of [
      { sender: `support@${env.WEB_HOST}` },
      { sender: '' },
      { sender: 'promo@third.example.net', time: undefined }
    ]) {
      for (let i = 0; i <= 6; i++)
        t.deepEqual(await count(report.sender, i, report), []);
    }

    t.is(await listed(`support@${env.WEB_HOST}`), null);
    t.is(await listed(env.WEB_HOST), null);
    t.is(await listed('promo@third.example.net'), null);
    t.is(await listed('third.example.net'), null);
    // (nor mail at a domain our users share, or that our SMTP servers sent)
    const vanity = [config.vanityDomains].flat()[0];
    for (let i = 0; i <= 6; i++) {
      t.deepEqual(await count(`someone@${vanity}`, i), []);
      t.deepEqual(
        await count('news@customer.example.net', i, { ours: true }),
        []
      );
    }

    t.is(await listed(vanity), null);
    t.is(await listed(`someone@${vanity}`), null);
    t.is(await listed('customer.example.net'), null);
  }
);

test.serial(
  'mail from a sender several owners reported is denylisted for everyone, until it is removed from the denylist',
  async (t) => {
    const { domain, received, send } = await setup(t);
    const { client } = t.context;
    const { resolver } = t.context.mx;
    const { getKeys } = arfSenderBlock;
    // (a sender is counted, and listed, by its domain)
    const name = 'sendertest.net';
    // (so that bob's own block is not what stops it, and without the wait
    //  for a watch to be old enough)
    const { recipientBlock, senderBlockMinAge } = config.arf;
    config.arf.recipientBlock = false;
    config.arf.senderBlockMinAge = 0;
    t.teardown(() => {
      config.arf.recipientBlock = recipientBlock;
      config.arf.senderBlockMinAge = senderBlockMinAge;
    });
    // (the sender's own domain signs its mail)
    const sender = 'news@sendertest.net';
    const keyName = `${DKIM_SELECTOR}._domainkey.sendertest.net`;
    await resolver.options.cache.mset(
      new Map([
        [
          `txt:${keyName}`,
          resolver.spoofPacket(
            keyName,
            'TXT',
            [
              `v=DKIM1; k=rsa; p=${DKIM_KEY.publicKey
                .export({ type: 'spki', format: 'der' })
                .toString('base64')}`
            ],
            true
          )
        ]
      ])
    );
    const message = async (to, signed = true) => {
      const raw = [
        `From: ${sender}`,
        `To: ${to}`,
        'Subject: Weekly deals',
        `Message-ID: <${randomUUID()}@sendertest.net>`,
        'Date: Mon, 19 Oct 2026 10:00:00 +0000',
        '',
        'Deals of the week.',
        ''
      ].join('\r\n');
      if (!signed) return raw;
      const { signatures } = await dkimSign(Buffer.from(raw), {
        canonicalization: 'relaxed/relaxed',
        signTime: new Date(),
        signatureData: [
          {
            signingDomain: 'sendertest.net',
            selector: DKIM_SELECTOR,
            privateKey: DKIM_KEY.privateKey.export({
              type: 'pkcs8',
              format: 'pem'
            })
          }
        ]
      });
      return Buffer.concat([Buffer.from(signatures), Buffer.from(raw)]);
    };

    const deliver = async (to, count, signed = true) => {
      await send(await message(to, signed), { from: sender, to: [to] });
      await pWaitFor(() => received.length === count, { timeout: ms('20s') });
      return received[count - 1].raw;
    };

    const reportOf = (copy) =>
      arf.create({
        feedbackType: 'abuse',
        userAgent: 'Feedback/1.0',
        from: FBL_ADDRESS,
        to: config.abuseEmail,
        originalMessage: Buffer.from(copy)
      });
    const read = (copy) => send(reportOf(copy), { from: `fbl@${FBL_DOMAIN}` });

    // a feedback loop's report of a copy that SPF alone passed for counts
    // against no one
    const unsigned = await deliver(`bob@${domain.name}`, 1, false);
    await read(unsigned);
    await delay(1000);
    t.is(await client.get(getKeys(name)[0]), null);

    // one of a copy its sender's domain signed starts the watch of that
    // sender, and one of a copy forwarded since counts its owner
    const first = await deliver(`bob@${domain.name}`, 2);
    await read(first);
    await pWaitFor(async () => Boolean(await client.get(getKeys(name)[0])), {
      timeout: ms('20s')
    });
    t.is(await client.scard(getKeys(name)[1]), 0);
    const second = await deliver(`bob@${domain.name}`, 3);
    // (its recipient was counted as it was delivered)
    t.is(await client.scard(getKeys(name)[2]), 1);
    await read(second);
    await pWaitFor(async () => (await client.scard(getKeys(name)[1])) === 1, {
      timeout: ms('20s')
    });
    t.is(await client.get(`denylist:${name}`), null);

    // (four more owners report it, as theirs are counted)
    let blocked = [];
    for (let i = 1; i <= 4; i++) {
      const other = await createOwnedDomain(t);
      blocked = await arfSenderBlock.recordReport(client, resolver, {
        sender,
        recipient: `reader${i}@readers.example.net`,
        time: Date.now() + 1000,
        dkim: true,
        domain: other.domain._id
      });
    }

    t.deepEqual(blocked, [name]);

    // its mail now gets the denylist's temporary error, which names where
    // to ask for removal, for a recipient who never reported it too
    const err = await t.throwsAsync(
      send(await message(`carol@${domain.name}`), {
        from: sender,
        to: [`carol@${domain.name}`]
      })
    );
    t.is(err.responseCode, 421);
    t.regex(err.response, /is denylisted by/);
    t.regex(err.response, /\/denylist\?q=/);
    t.is(received.length, 3);

    // (and no longer once it is removed from the denylist)
    t.is(await client.get(`denylist:${sender}`), null);
    await client.del(`denylist:${name}`);
    await send(await message(`carol@${domain.name}`), {
      from: sender,
      to: [`carol@${domain.name}`]
    });
    await pWaitFor(
      () => received.some((copy) => copy.to[0].startsWith('carol@')),
      { timeout: ms('20s') }
    );
  }
);

test.serial(
  'a sender that writes to many addresses no one has, at the catch-all domains of several paying owners, is denylisted',
  async (t) => {
    const { domain, forwardDomain, send } = await setup(t);
    const { client } = t.context;
    const { resolver } = t.context.mx;
    const { countTraps, getTrapKeys } = arfSenderBlock;
    const name = 'sendertest.net';
    const sender = `offers@${name}`;
    const [traps, trapped] = getTrapKeys(name);
    const id = String(domain._id);
    const { senderBlockTraps } = config.arf;
    t.teardown(() => {
      config.arf.senderBlockTraps = senderBlockTraps;
    });
    const keyName = `${DKIM_SELECTOR}._domainkey.${name}`;
    await resolver.options.cache.mset(
      new Map([
        [
          `txt:${keyName}`,
          resolver.spoofPacket(
            keyName,
            'TXT',
            [
              `v=DKIM1; k=rsa; p=${DKIM_KEY.publicKey
                .export({ type: 'spki', format: 'der' })
                .toString('base64')}`
            ],
            true
          )
        ]
      ])
    );
    // (the domain's catch-all sends what no alias names to a mailbox
    //  elsewhere)
    const { user } = await Aliases.findOne({ domain: domain._id, name: 'bob' })
      .select('user')
      .lean()
      .exec();
    const catchAll = await t.context.aliasFactory
      .withState({
        name: '*',
        user,
        domain: domain._id,
        recipients: [`everything@${forwardDomain}`]
      })
      .create();
    const write = async (to, signed = true, from = sender) => {
      const raw = Buffer.from(
        [
          `From: ${sender}`,
          'To: undisclosed-recipients:;',
          'Subject: Vantaflux offers',
          `Message-ID: <${randomUUID()}@${name}>`,
          'Date: Mon, 19 Oct 2026 10:00:00 +0000',
          '',
          'Vantaflux offers of the week.',
          ''
        ].join('\r\n')
      );
      if (!signed) return send(raw, { from, to });
      const { signatures } = await dkimSign(raw, {
        canonicalization: 'relaxed/relaxed',
        signTime: new Date(),
        signatureData: [
          {
            signingDomain: name,
            selector: DKIM_SELECTOR,
            privateKey: DKIM_KEY.privateKey.export({
              type: 'pkcs8',
              format: 'pem'
            })
          }
        ]
      });
      return send(Buffer.concat([Buffer.from(signatures), raw]), {
        from,
        to
      });
    };

    const guess = (i) => `guess${i}@${domain.name}`;
    const guesses = (from, to) =>
      Array.from({ length: to - from }, (_, i) => guess(from + i));

    // mail to addresses no alias names is counted by the domain they are
    // at, and mail to an alias is not
    await write([...guesses(0, 19), `bob@${domain.name}`]);
    t.is(await client.hget(traps, id), '19');
    t.is(await client.hlen(traps), 20);
    const ttl = await client.pttl(traps);
    t.true(ttl > 0 && ttl <= config.arf.senderBlockTrapWindow);
    // (nor mail SPF alone passed for, or the same addresses again, as they
    //  are or with a filter added)
    await write(guesses(19, 25), false);
    await write([guess(0), guess(1), `guess2+offers@${domain.name}`]);
    // (or mail its sender signed that someone else sends again: SPF passes
    //  for them under their own name, not the sender's)
    await write(guesses(30, 36), true, 'bounces@arf.otherprovider.net');
    t.is(await client.hget(traps, id), '19');
    t.is(await client.scard(trapped), 0);

    // the twentieth within a day counts the domain's paying owner, and
    // lists no one
    await write([guess(19)]);
    t.is(await client.hget(traps, id), '20');
    t.deepEqual(await client.smembers(trapped), [String(user)]);
    t.is(await client.get(`denylist:${name}`), null);
    // (once: more of them count nothing more)
    await write(guesses(25, 30));
    t.is(await client.scard(trapped), 1);

    // (as the MX servers count them: of a message that passed DMARC with a
    //  signature of its sender's domain)
    const session = (from = sender) => ({
      ...passing(from),
      dmarc: {
        ...passing(from).dmarc,
        alignment: { spf: { result: from.slice(from.indexOf('@') + 1) } }
      },
      alignedDKIMResults: [
        {
          signingDomain: from.slice(from.indexOf('@') + 1),
          status: { result: 'pass' }
        }
      ]
    });
    const at = (owned, count = config.arf.senderBlockTrapAddresses) =>
      Array.from({ length: count }, (_, i) => ({
        address: `guess${i}@${owned.domain.name}`,
        domain: String(owned.domain._id)
      }));

    // nor do an owner's other domains, a domain no one pays for, or fewer
    // addresses than it takes
    const second = await createOwnedDomain(t, await Users.findById(user));
    await countTraps(client, resolver, session(), at(second));
    const free = await t.context.userFactory.create();
    const unpaid = await t.context.domainFactory
      .withState({ members: [{ user: free._id, group: 'admin' }] })
      .create();
    await countTraps(client, resolver, session(), at({ domain: unpaid }));
    const few = await createOwnedDomain(t);
    await countTraps(client, resolver, session(), at(few, 19));
    t.is(await client.scard(trapped), 1);

    // nor mail that did not pass that way, with the setting off, from a
    // sender at a domain many senders share or on the allowlist, or ours
    const others = [];
    for (let i = 0; i < 4; i++) others.push(await createOwnedDomain(t));
    await countTraps(client, resolver, passing(sender), at(others[0]));
    await countTraps(
      client,
      resolver,
      { ...session(), dmarc: passing(sender).dmarc },
      at(others[0])
    );
    await countTraps(
      client,
      resolver,
      { ...session(), resolvedRootClientHostname: env.WEB_HOST },
      at(others[0])
    );
    await countTraps(
      client,
      resolver,
      { ...session(), dmarc: { status: { result: 'fail' } } },
      at(others[0])
    );
    config.arf.senderBlockTraps = false;
    await countTraps(client, resolver, session(), at(others[0]));
    config.arf.senderBlockTraps = true;
    t.is(await client.scard(trapped), 1);
    const trusted = 'offers@trusted-sender.example.net';
    await client.set('allowlist:trusted-sender.example.net', 'true');
    for (const from of [
      `offers@${TRUTH_SOURCE}`,
      trusted,
      `support@${env.WEB_HOST}`,
      `someone@${[config.vanityDomains].flat()[0]}`
    ]) {
      for (const owned of others)
        await countTraps(client, resolver, session(from), at(owned));
      for (const value of [from, from.slice(from.indexOf('@') + 1)]) {
        t.is(await client.exists(...getTrapKeys(value)), 0);
        t.is(await client.get(`denylist:${value}`), null);
      }
    }

    await client.del('allowlist:trusted-sender.example.net');

    // the sender is put on the denylist, by its domain, once that is so at
    // the domains of as many paying owners as it takes
    for (const owned of others.slice(0, 3))
      await countTraps(client, resolver, session(), at(owned));
    t.is(await client.scard(trapped), 4);
    t.is(await client.get(`denylist:${name}`), null);
    emails.length = 0;
    await countTraps(client, resolver, session(), at(others[3]));
    t.is(await client.get(`denylist:${name}`), 'true');
    // (our alerts address is told)
    t.is(emails.length, 1);
    t.is(emails[0].message.to, config.alertsEmail);
    t.true(emails[0].message.subject.includes(name));
    t.is(await client.get(`denylist:${sender}`), null);
    const listed = await client.pttl(`denylist:${name}`);
    t.true(listed > 0 && listed <= config.arf.senderBlockDuration);
    // (and the count starts again)
    t.is(await client.exists(trapped), 0);

    // its mail now gets the denylist's temporary error
    const err = await t.throwsAsync(write([`bob@${domain.name}`]));
    t.is(err.responseCode, 421);
    t.regex(err.response, /is denylisted by/);
    await client.del(`denylist:${name}`, traps);

    // mail a catch-all sends to another server, under the same addresses,
    // is not counted: that server may know them
    catchAll.recipients = [forwardDomain];
    await catchAll.save();
    await write(guesses(40, 45));
    t.is(await client.exists(traps), 0);
  }
);

test.serial(
  'mail that does not pass DMARC carries no X-Forward-Email-Report',
  async (t) => {
    const setupResult = await setup(t);
    const { domain, received, send } = setupResult;
    // (From an address it cannot block, as anyone could send as it)
    await send(
      [
        'From: news@sendertest.net',
        `To: bob@${domain.name}`,
        'Subject: Hello',
        `Message-ID: <${randomUUID()}@test.com>`,
        'Date: Mon, 19 Oct 2026 10:00:00 +0000',
        '',
        'Hello Bob.',
        ''
      ].join('\r\n'),
      { from: 'sender@test.com', to: [`bob@${domain.name}`] }
    );
    await pWaitFor(() => received.length === 1, { timeout: ms('20s') });
    t.notRegex(
      received[0].raw.split('\r\n\r\n')[0],
      /^x-forward-email-report:/im
    );
  }
);

test.serial(
  'each recipient of one message who reports it stops that sender for themselves, and a report not signed by the feedback loop is delivered',
  async (t) => {
    const setupResult = await setup(t);
    const { domain, forwardDomain, received, send } = setupResult;
    // one message, with one Message-ID, to bob and carol
    await send(
      [
        'From: news@sendertest.net',
        `To: bob@${domain.name}, carol@${domain.name}`,
        'Subject: Weekly deals',
        `Message-ID: <${randomUUID()}@sendertest.net>`,
        'Date: Mon, 19 Oct 2026 10:00:00 +0000',
        '',
        'Deals of the week.',
        ''
      ].join('\r\n'),
      {
        from: 'news@sendertest.net',
        to: [`bob@${domain.name}`, `carol@${domain.name}`]
      }
    );
    await pWaitFor(() => received.length === 2, { timeout: ms('20s') });
    const reportOf = (copy) =>
      arf.create({
        feedbackType: 'abuse',
        userAgent: 'Feedback/1.0',
        from: FBL_ADDRESS,
        to: config.abuseEmail,
        originalMessage: Buffer.from(copy.raw)
      });

    // (a report that passes DMARC but is not signed by the feedback loop's
    //  domain, e.g. by SPF alone, is no feedback loop's: delivered)
    await send(reportOf(received[0]), {
      from: `fbl@${FBL_DOMAIN}`,
      signed: false
    });
    await pWaitFor(() => received.length === 3, { timeout: ms('20s') });
    t.deepEqual(received[2].to, [`abuse@${forwardDomain}`]);

    // each copy reported blocks the sender for its own recipient

    for (const copy of received.slice(0, 2))
      await send(reportOf(copy), { from: `fbl@${FBL_DOMAIN}` });
    for (const name of ['bob', 'carol'])
      t.true(
        await isBlocked(t.context.client, {
          recipient: `${name}@${domain.name}`,
          destination: `${name}@${forwardDomain}`,
          sender: 'news@sendertest.net'
        }),
        `${name}`
      );
    t.is(received.length, 3);
  }
);

test.serial(
  'with recipient blocks off, a copy we forward still carries X-Forward-Email-Report, which learning from reports reads',
  async (t) => {
    const { recipientBlock } = config.arf;
    config.arf.recipientBlock = false;
    t.teardown(() => {
      config.arf.recipientBlock = recipientBlock;
    });
    t.true(config.arf.learn);
    const { domain, received, send } = await setup(t);
    await send(
      [
        'From: news@sendertest.net',
        `To: bob@${domain.name}`,
        'Subject: Weekly deals',
        `Message-ID: <${randomUUID()}@sendertest.net>`,
        'Date: Mon, 19 Oct 2026 10:00:00 +0000',
        '',
        'Deals of the week.',
        ''
      ].join('\r\n'),
      { from: 'news@sendertest.net', to: [`bob@${domain.name}`] }
    );
    await pWaitFor(() => received.length === 1, { timeout: ms('20s') });
    t.regex(received[0].raw.split('\r\n\r\n')[0], /^x-forward-email-report:/im);
  }
);

test('a recipient block does not hold up a permanent error for the rest of a message nobody received', (t) => {
  const bounce = (address, responseCode, extra = {}) => ({
    address,
    err: Object.assign(new Error(`${responseCode} for ${address}`), {
      responseCode,
      ...extra
    })
  });
  const session = { arrivalTime: Date.now() };
  const blocked = bounce('bob@example.com', 421, { isRecipientBlock: true });

  // (with another recipient refused for good, the sender is told at once)
  const outcome = getDeliveryOutcome(
    session,
    [],
    [blocked, bounce('carol@example.com', 550)]
  );
  t.is(outcome.action, 'reject');
  t.is(outcome.err.responseCode, 550);
  // (its bounce kept, so the log shows it to the alias's owner)
  t.is(outcome.err.bounces.length, 2);
  // (and the sender told of the rest alone)
  t.false(outcome.err.message.includes('421 for bob'));

  // (with one refused for now, it is tried again, as before)
  t.is(
    getDeliveryOutcome(session, [], [blocked, bounce('dan@example.com', 451)])
      .err.responseCode,
    451
  );

  // (and alone, the block is a temporary error)
  t.is(getDeliveryOutcome(session, [], [blocked]).err.responseCode, 421);
});

//
// A destination's spam bounces of mail a mailing list delivered (e.g. a
// list forwarded to a mailbox provider) are its verdict on the list's
// mail: from an allowlisted list server, neither the list nor the people who
// posted to it are denylisted for them, as they would be for anyone's mail
//
test.serial(
  'spam bounces of mailing list mail from an allowlisted list server denylist neither the list nor its posters',
  async (t) => {
    const { client } = t.context;
    const id = randomUUID();
    const poster = `dev-${id}@poster.example.net`;
    const list = `devel-bounces-${id}@lists.example.net`;
    const headersOf = async (extra) => {
      const { Splitter } = require('mailsplit');
      const splitter = new Splitter();
      let headers;
      splitter.on('data', (data) => {
        if (data.type === 'node' && data.root) headers = data.headers;
      });
      const done = new Promise((resolve, reject) => {
        splitter.once('end', resolve);
        splitter.once('error', reject);
      });
      splitter.end(
        [
          `From: ${poster}`,
          'To: devel@lists.example.net',
          ...extra,
          'Subject: [PATCH] fix',
          '',
          'A patch.',
          ''
        ].join('\r\n')
      );
      await done;
      return headers;
    };

    const session = (spf = 'pass') => ({
      isAllowlisted: true,
      remoteAddress: '192.0.2.30',
      resolvedClientHostname: 'mail.lists.example.net',
      resolvedRootClientHostname: 'example.net',
      originalFromAddress: poster,
      originalFromAddressDomain: 'poster.example.net',
      originalFromAddressRootDomain: 'example.net',
      signingDomains: new Set(['poster.example.net', 'lists.example.net']),
      spf: { status: { result: spf } },
      // (signed by, and sent from a server SPF passes for under, the
      //  poster's and the list's domains, as only a sender's own mail
      //  denylists it, see `getAttributes`)
      spfFromHeader: { status: { result: 'pass' } },
      envelope: { mailFrom: { address: list }, rcptTo: [] },
      arrivalDateFormatted: `list-${id}`,
      fingerprint: `list-${id}`
    });
    const resolver = {
      async reverse() {
        throw new Error('ENOTFOUND');
      },
      async resolve(name, type) {
        if (type === 'TXT' && name === 'lists.example.net')
          return [['v=spf1 ip4:192.0.2.30 -all']];
        throw new Error('ENOTFOUND');
      }
    };
    const bounces = async (headers, mx) => {
      for (let i = 0; i < 10; i++) {
        await checkBounceForSpam.call(
          { client, resolver },
          {
            err: Object.assign(new Error('550 5.7.1 unsolicited mail'), {
              truthSource: 'gmail.com',
              bounceInfo: { category: 'spam', action: 'reject' }
            })
          },
          headers,
          mx
        );
      }
    };

    const listHeaders = await headersOf([
      'List-Id: Development list <devel.lists.example.net>'
    ]);
    await bounces(listHeaders, session());
    t.is(await client.get(`denylist:${poster}`), null);
    t.is(await client.get(`denylist:${list}`), null);

    // (but mail without a List-Id of the envelope sender's domain, or whose
    //  envelope sender SPF did not pass for, is)
    for (const [headers, mx] of [
      [await headersOf([]), session()],
      [
        await headersOf(['List-Id: <devel.lists.other.example.org>']),
        session()
      ],
      [listHeaders, session('softfail')]
    ]) {
      await client.del(`denylist:${poster}`, `denylist:${list}`);
      mx.arrivalDateFormatted = `${mx.arrivalDateFormatted}-${randomUUID()}`;
      await bounces(headers, mx);
      t.truthy(await client.get(`denylist:${poster}`));
      t.truthy(await client.get(`denylist:${list}`));
    }

    await client.del(`denylist:${poster}`, `denylist:${list}`);
  }
);

//
// A user's report of a message their mailbox received, as Report spam in our
// webmail sends it: through our SMTP servers to the abuse address, with the
// message as the mailbox stores it attached as original.eml
//
test.serial(
  'a report of spam a mailbox received, sent from that mailbox through our SMTP servers, is learned, and no other is',
  async (t) => {
    //
    // A report is read with as long as a worker's cold start may take: with
    // test files run at once in CI, one loading the classifier (which few
    // scans here have done, as only some inbound mail is scanned) can take
    // longer than a report may, and one stopped for it is started again, as
    // cold, for the next, so none was read
    //
    const { timeout } = config.arf;
    config.arf.timeout = ms('1m');
    t.teardown(() => {
      config.arf.timeout = timeout;
    });
    const { domain, received, send } = await setup(t);
    const { resolver } = t.context.mx;
    const { user } = await Aliases.findOne({ domain: domain._id, name: 'bob' })
      .select('user')
      .lean()
      .exec();
    const imap = new IMAP(
      {
        client: t.context.client,
        subscriber: t.context.subscriber,
        wsp: t.context.wsp
      },
      false
    );
    t.context.imap = imap;
    const imapPort = await getPort();
    await imap.listen(imapPort);
    const mailbox = async (name) => {
      const alias = await t.context.aliasFactory
        .withState({
          name,
          user,
          domain: domain._id,
          recipients: [],
          has_imap: true
        })
        .create();
      const pass = await alias.createToken();
      await alias.save();
      return { alias, address: `${name}@${domain.name}`, pass };
    };

    const dave = await mailbox('dave');
    const erin = await mailbox('erin');

    // (spam to dave, from a sender that passes no DMARC, with an attachment
    //  on lines of a length a mailbox does not write it again in)
    const pdf = Buffer.alloc(300, 0x25).toString('base64');
    await send(
      [
        `To: ${dave.address}`,
        'From: promo@test.com',
        'Subject: Zorbic vantaflux offer',
        `Message-ID: <${randomUUID()}@test.com>`,
        'Date: Mon, 19 Oct 2026 10:00:00 +0000',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="offer"',
        '',
        '--offer',
        'Content-Type: text/plain; charset=us-ascii',
        '',
        'Zorbic vantaflux quimberly offer: claim your plexoria reward at http://plexoria.example.com/claim today',
        '--offer',
        'Content-Type: application/pdf; name="offer.pdf"',
        'Content-Disposition: attachment; filename="offer.pdf"',
        'Content-Transfer-Encoding: base64',
        '',
        ...pdf.match(/.{1,60}/g),
        '--offer--',
        ''
      ].join('\r\n'),
      { from: 'promo@test.com', to: [dave.address] }
    );

    // (the `count`th message in dave's mailbox, as the mailbox gives it back)
    async function fetchCopy(count) {
      const client = new ImapFlow({
        host: IP_ADDRESS,
        port: imapPort,
        secure: false,
        auth: { user: dave.address, pass: dave.pass },
        tls,
        logger: false
      });
      await client.connect();
      try {
        await pWaitFor(
          async () => {
            const status = await client.status('INBOX', { messages: true });
            return status.messages === count;
          },
          { timeout: ms('30s'), interval: ms('500') }
        );
        const lock = await client.getMailboxLock('INBOX');
        try {
          const message = await client.fetchOne('*', { source: true });
          return message.source;
        } finally {
          lock.release();
        }
      } finally {
        await client.logout();
      }
    }

    const copy = await fetchCopy(1);
    t.regex(copy.toString(), /^X-Forward-Email-Report:\s/m);

    // (and spam to dave from a sender whose own domain signed it)
    const keyName = `${DKIM_SELECTOR}._domainkey.sendertest.net`;
    await resolver.options.cache.mset(
      new Map([
        [
          `txt:${keyName}`,
          resolver.spoofPacket(
            keyName,
            'TXT',
            [
              `v=DKIM1; k=rsa; p=${DKIM_KEY.publicKey
                .export({ type: 'spki', format: 'der' })
                .toString('base64')}`
            ],
            true
          )
        ]
      ])
    );
    const offer = Buffer.from(
      [
        `To: ${dave.address}`,
        'From: deals@sendertest.net',
        'Subject: Quimberly vantaflux deals',
        `Message-ID: <${randomUUID()}@sendertest.net>`,
        'Date: Mon, 19 Oct 2026 10:05:00 +0000',
        '',
        'Quimberly vantaflux deals: claim yours today.',
        ''
      ].join('\r\n')
    );
    const { signatures } = await dkimSign(offer, {
      canonicalization: 'relaxed/relaxed',
      signTime: new Date(),
      signatureData: [
        {
          signingDomain: 'sendertest.net',
          selector: DKIM_SELECTOR,
          privateKey: DKIM_KEY.privateKey.export({
            type: 'pkcs8',
            format: 'pem'
          })
        }
      ]
    });
    await send(Buffer.concat([Buffer.from(signatures), offer]), {
      from: 'deals@sendertest.net',
      to: [dave.address]
    });
    const signedCopy = await fetchCopy(2);

    // (a report, as our SMTP servers send it, of a message sent as `from`)
    async function userReport(from, original) {
      const messageId = `${randomUUID()}@${domain.name}`;
      const email = await Emails.create({
        user,
        alias: from.alias._id,
        domain: domain._id,
        status: 'sent',
        envelope: { from: from.address, to: [config.abuseEmail] },
        message: Buffer.from('test'),
        messageId: `<${messageId}>`,
        headers: { Subject: 'Fwd: Zorbic vantaflux offer' },
        date: new Date()
      });
      return new MailComposer({
        // (not its own address, which the MX server reads as spoofing ours
        //  here, where the test domains' names hold that of WEB_HOST; it is
        //  not what a report is read by)
        from: 'reports@sendertest.net',
        to: config.abuseEmail,
        subject: 'Fwd: Zorbic vantaflux offer',
        messageId: `<${messageId}>`,
        headers: { 'X-Forward-Email-ID': email.id },
        text: 'This message was reported as spam from Forward Email webmail.',
        attachments: [
          {
            filename: 'original.eml',
            contentType: 'message/rfc822',
            content: original
          }
        ]
      })
        .compile()
        .build();
    }

    const delivered = async (count) => {
      await new Promise((resolve) => {
        setTimeout(resolve, 1000);
      });
      t.is(received.length, count);
    };

    // (what was received until now, e.g. a copy the domain's server got)
    const base = received.length;

    // (not from our SMTP servers: delivered, and nothing learned)
    await send(await userReport(dave, copy), { from: dave.address });
    await pWaitFor(() => received.length === base + 1, { timeout: ms('20s') });
    t.is(await t.context.client.get(VERSION_KEY), null);

    // (from now on from our SMTP servers, by their name)
    const arpaName = `${IP_ADDRESS.split('.')
      .reverse()
      .join('.')}.in-addr.arpa`;
    const smtpHost = `smtp.${env.WEB_HOST}`;
    // (the name the hosts file has for this address is read before its PTR
    //  record, see `reverse` in tangerine: a CI runner has one, so no report
    //  below came from our SMTP servers there, and none was read)
    const { HOSTS } = resolver.constructor;
    const hosts = [...HOSTS];
    HOSTS.splice(
      0,
      HOSTS.length,
      ...hosts.filter((rule) => rule.ip !== IP_ADDRESS)
    );
    t.teardown(() => {
      HOSTS.splice(0, HOSTS.length, ...hosts);
    });
    await resolver.options.cache.mset(
      new Map([
        [
          `ptr:${arpaName}`,
          resolver.spoofPacket(arpaName, 'PTR', [smtpHost], true, ms('5m'))
        ],
        [
          `a:${smtpHost}`,
          resolver.spoofPacket(smtpHost, 'A', [IP_ADDRESS], true, ms('5m'))
        ]
      ])
    );

    // (by another mailbox, of the same account: delivered)
    await send(await userReport(erin, copy), { from: erin.address });
    await pWaitFor(() => received.length === base + 2, { timeout: ms('20s') });
    // (of the message with its body changed: delivered)
    const changed = Buffer.from(
      copy.toString().replace('plexoria reward', 'plexoria rewards')
    );
    await send(await userReport(dave, changed), { from: dave.address });
    await pWaitFor(() => received.length === base + 3, { timeout: ms('20s') });
    // (of a message our SMTP servers sent, which its field says, whatever
    //  its header says: delivered, for the abuse team)
    await send(
      [
        `To: ${dave.address}`,
        'From: news@test.com',
        // (as our SMTP servers set it)
        `X-Forward-Email-ID: ${randomUUID().replace(/-/g, '').slice(0, 24)}`,
        'Subject: Our news',
        `Message-ID: <${randomUUID()}@test.com>`,
        'Date: Mon, 19 Oct 2026 10:30:00 +0000',
        '',
        'Plexoria news from one of our users.',
        ''
      ].join('\r\n'),
      { from: 'news@test.com', to: [dave.address] }
    );
    const ours = await fetchCopy(3);
    // (it was received too, as the first was)
    await pWaitFor(() => received.length === base + 4, { timeout: ms('20s') });
    const edited = Buffer.from(
      ours
        .toString()
        .replace(/^X-Forward-Email-Sender:[^\n]*\n(?:[ \t][^\n]*\n)*/m, '')
    );
    t.not(edited.toString(), ours.toString());
    await send(await userReport(dave, edited), { from: dave.address });
    await pWaitFor(() => received.length === base + 5, { timeout: ms('20s') });
    t.is(await t.context.client.get(VERSION_KEY), null);

    //
    // A report that cannot be read at once is delivered to the abuse address
    // as before, and never waited for (e.g. with no scanner worker free, see
    // `analyzeArf`), which left this one unlearned in CI now and then. So
    // it is sent until it is learned, a few times at most, and each copy
    // delivered instead is counted with what was received.
    //
    let unread = 0;
    const learns = async (make, version) => {
      for (let i = 0; i < 5; i++) {
        // (once the scans of the mail sent before it are done: a report is
        //  read only while no scan waits for a worker, see `analyzeArf`,
        //  and in CI each of those takes long enough to leave one waiting)
        await pWaitFor(() => spamScanner.getPool().queueSize === 0, {
          timeout: ms('30s'),
          interval: 100
        });
        const report = await make();
        const count = received.length;
        await send(report, { from: dave.address });
        if ((await t.context.client.get(VERSION_KEY)) === version)
          return report;
        await pWaitFor(() => received.length === count + 1, {
          timeout: ms('20s')
        });
        unread++;
      }

      return t.fail(`the report was not learned (version ${version})`);
    };

    // (by the mailbox that received it: learned, and not delivered)
    const raw = await learns(() => userReport(dave, copy), '1');
    t.is(await t.context.client.get(VERSION_KEY), '1');
    t.is(await t.context.client.hget(getDayKey(Date.now()), 'n'), '1');
    // (read once, if sent again)
    await send(raw, { from: dave.address });
    // (and the same message reported again is not learned again)
    await send(await userReport(dave, copy), { from: dave.address });
    await delivered(base + 6 + unread);
    t.is(await t.context.client.get(VERSION_KEY), '1');

    // a message of someone else's that our MX servers forwarded here comes
    // from our hosts too, without the ID our SMTP servers set: it is not
    // ours, and its report is learned as any other
    await send(
      [
        `To: ${dave.address}`,
        'From: offers@test.com',
        'Subject: Brimwick quorvane offer',
        `Message-ID: <${randomUUID()}@test.com>`,
        'Date: Mon, 19 Oct 2026 10:40:00 +0000',
        '',
        'Brimwick quorvane offer: act before midnight.',
        ''
      ].join('\r\n'),
      { from: 'offers@test.com', to: [dave.address] }
    );
    const forwarded = await fetchCopy(4);
    await learns(() => userReport(dave, forwarded), '2');
    t.is(await t.context.client.get(VERSION_KEY), '2');

    // the field of a copy forwarded elsewhere says which it is too, so a
    // report of mail our SMTP servers sent counts against no sender
    const forward = async (id) => {
      const count = received.length;
      await send(
        [
          `To: bob@${domain.name}`,
          'From: deals@sendertest.net',
          ...(id ? [`X-Forward-Email-ID: ${id}`] : []),
          'Subject: Quimberly deals',
          `Message-ID: <${randomUUID()}@sendertest.net>`,
          'Date: Mon, 19 Oct 2026 10:50:00 +0000',
          '',
          'Quimberly deals of the week.',
          ''
        ].join('\r\n'),
        { from: 'deals@sendertest.net', to: [`bob@${domain.name}`] }
      );
      await pWaitFor(() => received.length === count + 1, {
        timeout: ms('20s')
      });
      const [field] = getFields(received[count].raw, 'X-Forward-Email-Report');
      return parseHeader(field);
    };

    const sent = await forward(randomUUID().replace(/-/g, '').slice(0, 24));
    t.true(sent.ours);
    const relayed = await forward();
    t.falsy(relayed.ours);

    // a report of the message its sender's domain signed counts against
    // that sender (it starts their watch), and lists no one
    const watch = arfSenderBlock.getKeys('sendertest.net')[0];
    t.is(await t.context.client.get(watch), null);
    await send(await userReport(dave, signedCopy), { from: dave.address });
    t.truthy(await t.context.client.get(watch));
    t.is(await t.context.client.get('denylist:sendertest.net'), null);
  }
);
