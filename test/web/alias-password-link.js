/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The one-time links to a new mailbox password, and the ways to set up an
// email client with it (QR codes and the settings file of K-9 Mail)
//

const crypto = require('node:crypto');

const QRCode = require('qrcode');
const falso = require('@ngneat/falso');
const request = require('supertest');
const shortID = require('mongodb-short-id');
const sinon = require('sinon');
const test = require('ava');
const { JSDOM } = require('jsdom');
const { authenticator } = require('otplib');

const utils = require('../utils');

const config = require('#config');
const createPassword = require('#helpers/create-password');
const { Users } = require('#models');
const { createAliasPasswordLink } = require('#helpers/alias-password-link');
const { encryptMobileConfigPassword } = require('#helpers/encrypt-decrypt');

const PASSWORD = String.raw`horse\nbattery\staple-93`;

authenticator.options = { crypto, step: 30 };

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupFactories);
test.beforeEach(async (t) => {
  t.context.password = falso.randPassword();
  let user = await t.context.userFactory.make();
  user = await Users.register(user, t.context.password);
  user[config.userFields.hasSetPassword] = true;
  user[config.userFields.hasVerifiedEmail] = true;
  user.plan = 'enhanced_protection';
  user[config.userFields.planSetAt] = new Date();
  user[config.userFields.planExpiresAt] = new Date(Date.now() + 86_400_000);
  t.context.user = await user.save();
  t.context.webConfig = { passport: { providers: { otp: true } } };
  await utils.setupWebServer(t);

  t.context.domain = await t.context.domainFactory
    .withState({
      name: `test-${crypto.randomUUID()}.example.com`,
      members: [{ user: user._id, group: 'admin' }],
      plan: 'enhanced_protection',
      skip_verification: true
    })
    .create();
  t.context.alias = await t.context.aliasFactory
    .withState({
      name: 'rock&roll',
      user: user._id,
      domain: t.context.domain._id,
      recipients: [user.email],
      emailed_instructions: 'colleague@example.com',
      tokens: [{ ...(await createPassword(PASSWORD)), description: 'Test' }]
    })
    .create();
});
test.afterEach.always(utils.teardownWebServer);

async function createLink(t, options) {
  const link = await createAliasPasswordLink(
    t.context._web.app.context.client,
    {
      domainId: t.context.domain.id,
      aliasId: t.context.alias.id,
      password: PASSWORD,
      ...options
    }
  );
  return `/en${new URL(link).pathname}`;
}

// the popup with a password on the page a redirect leads to
async function getPopup(agent, path) {
  const page = await agent.get(path).set('Accept', 'text/html');
  const match = page.text.match(/window\._messages = (.*);\s*$/m);
  const { custom = [] } = JSON.parse(match[1]);
  return custom.find((popup) => popup.html);
}

// the payloads of the QR codes made from now on
function captureQRCodes(t) {
  const payloads = [];
  const stub = sinon.stub(QRCode, 'toDataURL').callsFake(async (payload) => {
    payloads.push(payload);
    return 'data:image/png;base64,';
  });
  t.teardown(() => stub.restore());
  return payloads;
}

test.serial(
  'opening an emailed link does not use it up, its button does',
  async (t) => {
    const { web, domain } = t.context;
    const path = await createLink(t, {
      emailedInstructions: 'colleague@example.com'
    });

    // a mail system checks the link
    const scanner = request.agent(t.context._web.server);
    const checked = await scanner.head(path);
    t.is(checked.status, 200);
    const scanned = await scanner.get(path).set('Accept', 'text/html');
    t.is(scanned.status, 200);
    t.false(scanned.text.includes('staple-93'));

    // the person opens it
    const res = await web.get(path).set('Accept', 'text/html');
    t.is(res.status, 200);
    const { document } = new JSDOM(res.text).window;
    const form = document.querySelector(`form[action="${path}"]`);
    t.is(form.method, 'post');
    t.true(document.body.textContent.includes(`rock&roll@${domain.name}`));

    const claimed = await web.post(path).set('Accept', 'application/json');
    t.is(claimed.status, 200);
    t.regex(claimed.body.redirectTo, /^\/en\/faq#/);
    const popup = await getPopup(web, '/en/faq');
    t.true(popup.html.includes(PASSWORD));

    // and it only works once
    const again = await Promise.all([web.post(path), web.get(path)]);
    t.deepEqual(
      again.map((res) => res.status),
      [400, 400]
    );
  }
);

test.serial('a link of the owner waits for the second factor', async (t) => {
  const { web, user } = t.context;
  user[config.passport.fields.otpEnabled] = true;
  await user.save();
  await utils.loginUser(t);
  const path = await createLink(t, { userId: user.id });

  const res = await web.get(path).set('Accept', 'text/html');
  t.is(res.status, 302);
  t.is(res.headers.location, `/en${config.loginOtpRoute}`);
  t.is(await getPopup(web, res.headers.location), undefined);

  const passed = await web.post(`/en${config.loginOtpRoute}`).send({
    passcode: authenticator.generate(user[config.passport.fields.otpToken])
  });
  t.is(passed.status, 200);
  const claimed = await web.get(path).set('Accept', 'text/html');
  t.is(claimed.status, 302);
  const popup = await getPopup(web, claimed.headers.location);
  t.true(popup.html.includes(PASSWORD));
});

test.serial(
  'the QR code for Thunderbird holds a password with a backslash',
  async (t) => {
    const { web, user, domain, alias } = t.context;
    await utils.loginUser(t);
    const payloads = captureQRCodes(t);

    await web.get(await createLink(t, { userId: user.id }));
    const res = await web
      .post(`/en/my-account/domains/${domain.name}/aliases/${alias.id}/qrcode`)
      .set('Accept', 'application/json')
      .send({ password: PASSWORD });
    t.is(res.status, 200);

    const codes = payloads
      .filter((payload) => payload.startsWith('['))
      .map((payload) => JSON.parse(payload));
    t.is(codes.length, 2);
    const username = `rock&roll@${domain.name}`;
    for (const [version, , incoming, [[outgoing, identity]]] of codes) {
      t.is(version, 1);
      t.deepEqual(incoming.slice(5), [username, username, PASSWORD]);
      t.deepEqual(outgoing.slice(5), [username, PASSWORD]);
      t.is(identity[0], username);
    }
  }
);

test.serial('the settings file for K-9 Mail is valid XML', async (t) => {
  const { web, domain, alias } = t.context;
  const username = `rock&roll@${domain.name}`;
  const res = await web
    .get(`/c/${encodeURIComponent(username)}.k9s`)
    .query({
      a: shortID.longToShort(alias.id),
      p: encryptMobileConfigPassword(PASSWORD)
    })
    .buffer(true);
  t.is(res.status, 200);
  const { document } = new JSDOM(res.text, { contentType: 'text/xml' }).window;
  t.is(document.querySelector('email').textContent, username);
});
