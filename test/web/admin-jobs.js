/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { randomUUID } = require('node:crypto');

const falso = require('@ngneat/falso');
const mongoose = require('mongoose');
const test = require('ava');
const { JSDOM } = require('jsdom');

const utils = require('../utils');
const config = require('#config');
const { Logs, Users } = require('#models');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupFactories);
test.beforeEach(async (t) => {
  const password = falso.randPassword();
  let admin = await t.context.userFactory.make();
  admin = await Users.register(admin, password);
  admin.group = 'admin';
  admin[config.userFields.hasVerifiedEmail] = true;
  admin = await admin.save();
  t.context.user = admin;
  t.context.password = password;
  t.context.webConfig = { turnstileEnabled: false };
  // (the page names the indexes to use, which have to be built by then)
  await Logs.init();
  await Logs.deleteMany({});
  await utils.setupWebServer(t);
  await utils.loginUser(t);
});
test.afterEach.always(utils.teardownWebServer);

// a job log as bree.js writes it (its error is in `meta.err`)
async function createJobLog(message, job, err) {
  const _id = new mongoose.Types.ObjectId();
  await Logs.collection.insertOne({
    _id,
    id: _id.toString(),
    hash: randomUUID(),
    message,
    created_at: new Date(),
    updated_at: new Date(),
    meta: { level: err ? 'error' : 'info', job, ...(err ? { err } : {}) }
  });
}

test.serial(
  'shows why a job failed and leaves cancelled runs out of the success rate',
  async (t) => {
    const job = { name: 'example-job', breeInstance: 'bree' };
    // four runs: one completed, one failed, one cut short by a stop
    // and one still running
    for (let i = 0; i < 4; i++) await createJobLog('job:start', job);
    await createJobLog('job:complete', { ...job, exitCode: 0 });
    await createJobLog('job:cancelled', {
      ...job,
      exitCode: 0,
      reason: 'bree stopped'
    });
    await createJobLog(
      'job:error',
      { ...job, exitCode: 1 },
      {
        message: 'Job exited with code 1',
        code: 1,
        output:
          '[error] example connection failure\n    at example (job.js:1:1)'
      }
    );

    const res = await t.context.web
      .get('/en/admin/jobs')
      .set('Accept', 'text/html');
    t.is(res.status, 200);
    const { document } = new JSDOM(res.text).window;

    const alert = [...document.querySelectorAll('.alert-danger')].find((el) =>
      el.textContent.includes('example-job')
    );
    t.truthy(alert);
    t.true(alert.textContent.includes('Job exited with code 1'));
    t.true(alert.textContent.includes('example connection failure'));

    // one completed of the two runs that ended
    const row = [...document.querySelectorAll('tr')].find((tr) =>
      tr.textContent.includes('example-job')
    );
    t.truthy(row);
    t.true(row.textContent.includes('50.0%'));
  }
);

test.serial('links the other pages of the job logs', async (t) => {
  for (let i = 0; i < 11; i++)
    await createJobLog('job:start', {
      name: 'example-job',
      breeInstance: 'bree'
    });
  const res = await t.context.web
    .get('/en/admin/jobs')
    .set('Accept', 'text/html');
  t.is(res.status, 200);
  const { document } = new JSDOM(res.text).window;
  const link = document.querySelector(
    '#table-jobs .pagination a[data-page="2"]'
  );
  t.truthy(link);
  t.is(link.dataset.table, '#table-jobs');
});
