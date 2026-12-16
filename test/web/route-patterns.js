/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const test = require('ava');

const utils = require('../utils');

test.before(utils.setupMongoose);
test.before(utils.setupWebServer);
test.after.always(utils.teardownMongoose);
test.after.always(utils.teardownWebServer);

//
// The routes whose paths take more than one segment or end in an extension:
// each must still reach its own handler (and not fall through to "not found")
//

test('a verification link whose token has slashes in it reaches the verification page', async (t) => {
  const res = await t.context.web.get('/en/v/abc/def/ghi');
  // the token is not one of ours, which the page says without naming why
  t.not(res.status, 404);
  t.true(res.status === 200 || res.status === 400);
});

test('an alias password link in the previous format says it has expired', async (t) => {
  const res = await t.context.web
    .get('/en/ap/domain/alias/part-one/part-two')
    .set('Accept', 'application/json');
  t.is(res.status, 400);
  t.regex(res.body.message, /has expired/i);
});

test('the Open Graph image of a locale home page and of a nested page', async (t) => {
  t.timeout(60_000);
  for (const url of ['/en.svg', '/en/faq.svg', '/EN/FAQ.SVG']) {
    const res = await t.context.web
      .get(url)
      .redirects(0)
      .ok(() => true);
    t.log(url, res.status);
    t.true([200, 301, 302].includes(res.status));
  }
});

test('a path that matches no route is not found', async (t) => {
  const res = await t.context.web.get('/en/no/such/page/here');
  t.is(res.status, 404);
});
