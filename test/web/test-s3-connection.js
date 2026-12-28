/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { randomUUID } = require('node:crypto');

const dayjs = require('dayjs-with-plugins');
const falso = require('@ngneat/falso');
const ms = require('ms');
const sinon = require('sinon');
const test = require('ava');

const utils = require('../utils');

const config = require('#config');
const { Users } = require('#models');

const { NodeHttpHandler } = require(require.resolve(
  '@smithy/node-http-handler',
  { paths: [require.resolve('@aws-sdk/client-s3')] }
));

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupFactories);
test.beforeEach(utils.setupWebServer);
test.afterEach.always(utils.teardownWebServer);

test('a refused S3 key is reported as access denied', async (t) => {
  t.context.password = falso.randPassword();
  let user = await t.context.userFactory.make();
  user = await Users.register(user, t.context.password);
  user[config.userFields.hasSetPassword] = true;
  user[config.userFields.hasVerifiedEmail] = true;
  user.plan = 'enhanced_protection';
  user[config.userFields.planSetAt] = dayjs().startOf('day').toDate();
  t.context.user = await user.save();
  await t.context.paymentFactory
    .withState({
      user: user._id,
      amount: 300,
      invoice_at: dayjs().startOf('day').toDate(),
      method: 'free_beta_program',
      duration: ms('30d'),
      plan: 'enhanced_protection',
      kind: 'one-time'
    })
    .create();
  await t.context.user.save();
  const domain = await t.context.domainFactory
    .withState({
      name: `test-${randomUUID()}.example.com`,
      members: [{ user: user._id, group: 'admin' }],
      plan: 'enhanced_protection',
      skip_verification: true
    })
    .create();
  await utils.loginUser(t);

  // the storage answers the HEAD request with a status and no body
  const handle = sinon
    .stub(NodeHttpHandler.prototype, 'handle')
    .callsFake(async () => ({
      response: { statusCode: 403, headers: {}, body: undefined }
    }));
  t.teardown(() => handle.restore());

  await t.context.web
    .post(
      `/en/my-account/domains/${domain.name}/advanced-settings/test-s3-connection`
    )
    .set('Accept', 'application/json')
    .send({
      s3_endpoint: 'https://1.1.1.1',
      s3_region: 'auto',
      s3_bucket: 'example-bucket',
      s3_access_key_id: 'example',
      s3_secret_access_key: 'example'
    });
  t.is(handle.callCount, 1);

  const page = await t.context.web
    .get(`/en/my-account/domains/${domain.name}/advanced-settings`)
    .set('Accept', 'text/html');
  t.true(page.text.includes('Access denied'));
  t.false(page.text.includes('Connection test failed'));
});
