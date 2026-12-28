/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const sinon = require('sinon');
const test = require('ava');
const { SitemapStream } = require('sitemap');

const utils = require('../utils');

test.before(utils.setupMongoose);
test.before(utils.setupWebServer);
test.after.always(utils.teardownMongoose);
test.after.always(utils.teardownWebServer);

test('the sitemap of a locale is built once, whatever the path starts with', async (t) => {
  const end = sinon.spy(SitemapStream.prototype, 'end');
  t.teardown(() => end.restore());

  const bodies = new Set();
  for (const locale of ['aa', 'bb', 'en', 'aa']) {
    const res = await t.context.web.get(`/${locale}/sitemap.xml`);
    t.is(res.status, 200);
    bodies.add(res.text);
  }

  t.is(bodies.size, 1);
  t.is(end.callCount, 1);

  // (another locale has its own)
  const res = await t.context.web.get('/de/sitemap.xml');
  t.true(res.text.includes('/de/faq</loc>'));
  t.false(bodies.has(res.text));
});
