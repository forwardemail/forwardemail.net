/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const crypto = require('node:crypto');
const util = require('node:util');
const { Buffer } = require('node:buffer');

const dayjs = require('dayjs-with-plugins');
const ip = require('ip');
const ms = require('ms');
const mxConnect = require('@forwardemail/mx-connect');
const nodemailer = require('nodemailer');
const pWaitFor = require('p-wait-for');
const pify = require('pify');
const test = require('ava');
const { SMTPServer } = require('smtp-server');
const { dkimSign } = require('mailauth/lib/dkim/sign');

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

const Aliases = require('#models/aliases');
const Domains = require('#models/domains');
const Users = require('#models/users');
const config = require('#config');
const createWebSocketAsPromised = require('#helpers/create-websocket-as-promised');
const env = require('#config/env');
const logger = require('#helpers/logger');

// dynamically import get-port
let getPort;
import('get-port').then((obj) => {
  getPort = obj.default;
});

const asyncMxConnect = pify(mxConnect);
const IP_ADDRESS = ip.address();
const tls = { rejectUnauthorized: false };
const SELECTOR = '20260707';
const DKIM_KEY = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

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
});

test.afterEach.always(async (t) => {
  if (t.context.target)
    await new Promise((resolve) => {
      t.context.target.close(resolve);
    });

  if (t.context.mx) {
    try {
      await t.context.mx.close();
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
// The reported attack: an attacker gets Google to send their own Gmail a
// "Security alert" whose text they control, and forwards it to aliases here
// that each forward it on to 10 people.  Google's DKIM signature stays valid,
// so every copy passes SPF, DKIM, DMARC and ARC.
//
async function setup(t) {
  const id = crypto.randomUUID().slice(0, 8);
  // (of another owner than the aliases' domains, which are on example.com)
  const forwardDomain = `forward-${id}.com`;

  const mx = new MX({ client: t.context.client, wsp: t.context.wsp });
  t.context.mx = mx;
  const { resolver } = mx;
  await mx.listen(await getPort());

  // where the aliases forward to (every copy it receives, by recipient)
  const delivered = [];
  const targetPort = await getPort();
  const target = new SMTPServer({
    disabledCommands: ['AUTH'],
    logger: false,
    secure: false,
    onData(stream, session, fn) {
      stream.resume();
      stream.on('end', () => {
        for (const r of session.envelope.rcptTo) delivered.push(r.address);
        fn();
      });
    }
  });
  t.context.target = target;
  await pify(target.listen.bind(target))(targetPort);

  const map = new Map();
  const txt = (name, values) =>
    map.set(
      `txt:${name}`,
      resolver.spoofPacket(name, 'TXT', values, true, ms('5m'))
    );
  const mxRecord = (name) =>
    resolver.spoofPacket(
      name,
      'MX',
      [{ exchange: IP_ADDRESS, priority: 0 }],
      true,
      ms('5m')
    );
  map.set(`mx:${forwardDomain}`, mxRecord(forwardDomain));
  txt(env.WEB_HOST, [`v=spf1 ip4:${IP_ADDRESS} -all`]);
  // (Gmail's forwarding passes SPF for its own envelope sender)
  txt('test.com', [`v=spf1 ip4:${IP_ADDRESS} -all`]);
  // (Google signs with keys it publishes, and has a DMARC reject policy)
  const publicKey = DKIM_KEY.publicKey
    .export({ type: 'spki', format: 'der' })
    .toString('base64');
  for (const name of ['accounts.google.com', 'google.com'])
    txt(`${SELECTOR}._domainkey.${name}`, [`v=DKIM1; k=rsa; p=${publicKey}`]);
  txt('_dmarc.google.com', ['v=DMARC1; p=reject; sp=reject']);
  txt('_dmarc.accounts.google.com', []);
  txt('accounts.google.com', ['v=spf1 -all']);
  txt('google.com', ['v=spf1 -all']);
  // (the records of every domain made so far: saving a domain looks its MX
  //  records up again with the cache purged, see `getVerificationResults`,
  //  so a domain of another's name dropped that one's, and in CI, where the
  //  lookup has an answer, cached that the name has none)
  const written = new Map();
  // a domain of a new user (or one with `userState`), and its aliases
  async function createDomain(userState = {}, name = undefined, dns = true) {
    const user = await t.context.userFactory
      .withState({
        ...userState,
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
        smtp_port: targetPort.toString(),
        ...(name ? { name } : {})
      })
      .create();
    domain = await Domains.findByIdAndUpdate(
      domain._id,
      { $set: { has_txt_record: true } },
      { new: true }
    );

    // an alias that forwards to `count` addresses
    async function createAlias(count, host = forwardDomain) {
      const alias = await t.context.aliasFactory
        .withState({
          user: user._id,
          domain: domain._id,
          name: `a${crypto.randomUUID().slice(0, 12)}`,
          recipients: Array.from(
            { length: count },
            (_, i) => `victim${i}.${crypto.randomUUID().slice(0, 6)}@${host}`
          )
        })
        .create();
      return `${alias.name}@${domain.name}`;
    }

    const records = new Map();
    records.set(`mx:${domain.name}`, mxRecord(domain.name));
    // (a mail server of the domain's own)
    records.set(`mx:mail.${domain.name}`, mxRecord(`mail.${domain.name}`));
    records.set(
      `txt:${domain.name}`,
      resolver.spoofPacket(
        domain.name,
        'TXT',
        [`${config.paidPrefix}${domain.verification_record}`],
        true,
        ms('5m')
      )
    );
    // (unless it is a domain whose records the name's DNS does not hold)
    if (dns) for (const [key, value] of records) written.set(key, value);
    if (written.size > 0) await resolver.options.cache.mset(written);

    return { domain, createAlias };
  }

  await resolver.options.cache.mset(map);

  // (so the test sender is not greylisted)
  await t.context.client.set(`allowlist:${IP_ADDRESS}`, true);

  // a message signed by Google, sent to the attacker's Gmail
  async function createMessage({
    from = 'Google <no-reply@accounts.google.com>',
    to = `attacker${id}@gmail.com`,
    unsigned = []
  } = {}) {
    const host = from.slice(from.lastIndexOf('@') + 1, -1);
    const raw = [
      `From: ${from}`,
      `To: ${to}`,
      'Subject: Security alert',
      `Message-ID: <${crypto.randomUUID()}@notifications.google.com>`,
      `Date: ${new Date().toUTCString()}`,
      'Content-Type: text/plain; charset=us-ascii',
      '',
      'You allowed access to data, go to sites.google.com/view/look-check',
      ''
    ].join('\r\n');
    const { signatures } = await dkimSign(Buffer.from(raw), {
      canonicalization: 'relaxed/relaxed',
      signTime: new Date(),
      signatureData: [
        {
          signingDomain: host,
          selector: SELECTOR,
          privateKey: DKIM_KEY.privateKey.export({
            type: 'pkcs8',
            format: 'pem'
          })
        }
      ]
    });
    // (headers added after signing leave the signature valid)
    return Buffer.concat([
      Buffer.from(signatures),
      Buffer.from(unsigned.map((line) => `${line}\r\n`).join('')),
      Buffer.from(raw)
    ]);
  }

  // forward a message (as Gmail does) to an alias here
  async function send(raw, to) {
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
      envelope: { from: 'forwarder@test.com', to },
      raw
    });
  }

  // (the factory's domains share a root domain, and so one week's limit)
  await t.context.client.del(
    'google_replay:example.com',
    'google_replay_alert:example.com'
  );

  const { domain, createAlias } = await createDomain();

  return {
    domain,
    delivered,
    createAlias,
    createDomain,
    createMessage,
    forwardDomain,
    send
  };
}

test.serial(
  'refuses a forwarded Google security alert for an alias that fans it out',
  async (t) => {
    const { delivered, createAlias, createMessage, send } = await setup(t);
    emails.length = 0;
    const alias = await createAlias(10);

    const err = await t.throwsAsync(send(await createMessage(), alias));
    t.is(err.responseCode, 421);
    t.regex(err.response, /DKIM replay/);
    t.is(delivered.length, 0);

    // nor does adding headers Google did not sign that name the alias help
    // (e.g. a Cc, a second To, or a Bcc)
    const other = await createAlias(10);
    for (const line of [`Cc: ${other}`, `To: ${other}`, `Bcc: ${other}`]) {
      const err = await t.throwsAsync(
        send(await createMessage({ unsigned: [line] }), other)
      );
      t.is(err.responseCode, 421);
      t.regex(err.response, /DKIM replay/);
    }

    t.is(delivered.length, 0);

    // admins are alerted once for the domain, for 30 days
    await pWaitFor(
      async () =>
        (await t.context.client.pttl('google_replay_alert:example.com')) > 0,
      { timeout: ms('5s') }
    );
    t.true(
      (await t.context.client.pttl('google_replay_alert:example.com')) >
        ms('29d')
    );

    // (our alerts address is told, once)
    const alerts = emails.filter((email) =>
      email.message.subject.startsWith('Google DKIM replay refused')
    );
    t.is(alerts.length, 1);
    t.is(alerts[0].message.to, config.alertsEmail);
    t.true(alerts[0].locals.message.includes(alias));
  }
);

test.serial(
  'forwards a Google security alert to up to 3 addresses, and when it was sent to the alias',
  async (t) => {
    const { domain, delivered, createAlias, createMessage, send } = await setup(
      t
    );

    // (e.g. someone forwarding their own Gmail to their alias)
    const single = await createAlias(1);
    const info = await send(await createMessage(), single);
    t.deepEqual(info.accepted, [single]);

    // (sent to the alias itself, so it is no replay)
    const team = await createAlias(3);
    const direct = await send(
      await createMessage({ to: `${team.split('@')[0]}@${domain.name}` }),
      team
    );
    t.deepEqual(direct.accepted, [team]);

    // (a forwarded copy may reach up to 3 addresses, e.g. a family)
    const family = await createAlias(3);
    const forwarded = await send(await createMessage(), family);
    t.deepEqual(forwarded.accepted, [family]);
    t.is(delivered.length, 7);
  }
);

test.serial(
  'refuses forwarded Google mail once a domain forwarded it to more than 10 addresses in a week',
  async (t) => {
    const { domain, delivered, createAlias, createMessage, send } = await setup(
      t
    );

    // (a new alert for each alias, 3 addresses each)
    const aliases = [];
    for (let i = 0; i < 3; i++) {
      const alias = await createAlias(3);
      aliases.push(alias);
      const info = await send(await createMessage(), alias);
      t.deepEqual(info.accepted, [alias]);
    }

    t.is(delivered.length, 9);

    // (addresses it already forwards to are not counted again)
    const again = await send(await createMessage(), aliases[0]);
    t.deepEqual(again.accepted, [aliases[0]]);
    t.is(delivered.length, 12);

    // a 4th alias would take the domain to 12 addresses
    const fourth = await createAlias(3);
    const err = await t.throwsAsync(send(await createMessage(), fourth));
    t.is(err.responseCode, 421);
    t.regex(err.response, /DKIM replay/);

    // nor does mail Google sent to one address on the domain (e.g. the
    // attacker's Google account has it as its email) count as sent to the
    // other aliases it is replayed to, one address each
    const seeded = await createMessage({ to: aliases[0] });
    const tenth = await createAlias(1);
    const ok = await send(seeded, tenth);
    t.deepEqual(ok.accepted, [tenth]);
    const eleventh = await createAlias(1);
    const err2 = await t.throwsAsync(send(seeded, eleventh));
    t.is(err2.responseCode, 421);
    t.is(delivered.length, 13);

    // but Google mail sent to an alias with one address is always forwarded
    const person = await createAlias(1);
    const info = await send(await createMessage({ to: person }), person);
    t.deepEqual(info.accepted, [person]);

    // as is mail Google sent to a team's alias
    const team = await createAlias(5);
    const info2 = await send(await createMessage({ to: team }), team);
    t.deepEqual(info2.accepted, [team]);
    t.is(delivered.length, 19);

    // and forwarded mail for addresses the domain already forwards to
    const known = await send(await createMessage(), aliases[1]);
    t.deepEqual(known.accepted, [aliases[1]]);
    t.is(delivered.length, 22);
    t.truthy(domain);
  }
);

test.serial(
  'refuses a message Google sent to an alias once it is replayed for more than 3 addresses',
  async (t) => {
    const {
      domain,
      delivered,
      createAlias,
      createMessage,
      forwardDomain,
      send
    } = await setup(t);
    // (the alias is the email of the attacker's Google account, and its one
    //  recipient is changed for every replay of the alert Google sent it)
    const alias = await createAlias(1);
    const raw = await createMessage({ to: alias });
    for (let i = 0; i < 4; i++) {
      if (i > 0)
        await Aliases.collection.updateOne(
          { domain: domain._id, name: alias.split('@')[0] },
          {
            $set: { recipients: [`rotated${i}@${forwardDomain}`] }
          }
        );
      if (i < 3) {
        const info = await send(raw, alias);
        t.deepEqual(info.accepted, [alias]);
      } else {
        const err = await t.throwsAsync(send(raw, alias));
        t.is(err.responseCode, 421);
        t.regex(err.response, /DKIM replay/);
      }
    }

    t.true(delivered.length <= 3);
  }
);

test.serial(
  'forwards the same Google-signed message for subscribers on different domains',
  async (t) => {
    const { delivered, createDomain, createMessage, send } = await setup(t);
    // (e.g. a post to a mailing list by someone at Google, which keeps their
    //  signature and names only the list)
    const raw = await createMessage({
      from: 'Jamie <jamie@google.com>',
      to: 'list@lists.example.org'
    });
    for (let i = 0; i < 5; i++) {
      // (each with a root domain of its own)
      const { createAlias } = await createDomain(
        {},
        `list-${crypto.randomUUID().slice(0, 8)}.com`
      );
      const alias = await createAlias(3);
      const info = await send(raw, alias);
      t.deepEqual(info.accepted, [alias]);
    }

    t.is(delivered.length, 15);
  }
);

test.serial(
  'domains of an admin who passed KYC or whose account is over a year old are not limited',
  async (t) => {
    const { delivered, createDomain, createMessage, send } = await setup(t);
    {
      const { createAlias } = await createDomain({ has_passed_kyc: true });
      const alias = await createAlias(10);
      const info = await send(await createMessage(), alias);
      t.deepEqual(info.accepted, [alias]);
    }

    {
      const { domain, createAlias } = await createDomain();
      // (on the collection, as Mongoose keeps `created_at` immutable)
      await Users.collection.updateOne(
        { _id: domain.members[0].user },
        { $set: { created_at: dayjs().subtract(2, 'years').toDate() } }
      );
      const alias = await createAlias(10);
      const info = await send(await createMessage(), alias);
      t.deepEqual(info.accepted, [alias]);
    }

    t.is(delivered.length, 20);

    // (an account of a few months is still limited)
    {
      const { domain, createAlias } = await createDomain();
      await Users.collection.updateOne(
        { _id: domain.members[0].user },
        { $set: { created_at: dayjs().subtract(60, 'days').toDate() } }
      );
      const alias = await createAlias(10);
      const err = await t.throwsAsync(send(await createMessage(), alias));
      t.is(err.responseCode, 421);
    }

    t.is(delivered.length, 20);
  }
);

test.serial(
  'a domain of the same name in a trusted account does not make a domain trusted',
  async (t) => {
    const { delivered, createDomain, createMessage, send } = await setup(t);
    const { domain, createAlias } = await createDomain();
    // (an account that passed KYC adds a domain of that name: its
    //  verification record is not the one the name's DNS holds)
    await createDomain({ has_passed_kyc: true }, domain.name, false);
    const alias = await createAlias(10);
    const err = await t.throwsAsync(send(await createMessage(), alias));
    t.is(err.responseCode, 421);
    t.regex(err.response, /DKIM replay/);
    t.is(delivered.length, 0);
  }
);

test.serial(
  'addresses on the domain itself are not counted (e.g. its own mail server)',
  async (t) => {
    const { domain, delivered, createAlias, createMessage, send } = await setup(
      t
    );
    const alias = await createAlias(10, `mail.${domain.name}`);
    const info = await send(await createMessage(), alias);
    t.deepEqual(info.accepted, [alias]);
    t.is(delivered.length, 10);
  }
);

test.serial(
  'refuses one Google notice replayed to more than 3 addresses, whatever aliases it comes through',
  async (t) => {
    const { delivered, createAlias, createMessage, send } = await setup(t);

    // (an alias for each victim, each forwarding to one address: under the
    //  limits of an alias and of a domain)
    const raw = await createMessage();
    for (let i = 0; i < 3; i++) {
      const alias = await createAlias(1);

      const info = await send(raw, alias);
      t.deepEqual(info.accepted, [alias]);
    }

    t.is(delivered.length, 3);
    const next = await createAlias(1);
    const err = await t.throwsAsync(send(raw, next));
    t.is(err.responseCode, 421);
    t.regex(err.response, /DKIM replay/);
    t.is(delivered.length, 3);

    // another notice is another message (e.g. whoever forwards their own
    // Gmail to their alias gets each of theirs)
    const info = await send(await createMessage(), next);
    t.deepEqual(info.accepted, [next]);

    // and mail a person at Google wrote, e.g. to a mailing list, is still
    // forwarded for every subscriber
    const post = await createMessage({ from: 'Jamie <jamie@google.com>' });
    for (let i = 0; i < 5; i++) {
      const alias = await createAlias(1);

      const info = await send(post, alias);
      t.deepEqual(info.accepted, [alias]);
    }
  }
);

test.serial('mail that is not from Google is not affected', async (t) => {
  const { delivered, createAlias, send } = await setup(t);
  const alias = await createAlias(10);
  const raw = Buffer.from(
    [
      'From: Jamie <jamie@test.com>',
      'To: someone@gmail.com',
      'Subject: Hello',
      `Message-ID: <${crypto.randomUUID()}@test.com>`,
      `Date: ${new Date().toUTCString()}`,
      'Content-Type: text/plain; charset=us-ascii',
      '',
      'Hello',
      ''
    ].join('\r\n')
  );
  const info = await send(raw, alias);
  t.deepEqual(info.accepted, [alias]);
  t.is(delivered.length, 10);
});
