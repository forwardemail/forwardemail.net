/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const test = require('ava');
const { JSDOM } = require('jsdom');

const utils = require('../utils');
const config = require('#config');

test.before(utils.setupMongoose);
test.before(utils.setupWebServer);
test.after.always(utils.teardownMongoose);
test.after.always(utils.teardownWebServer);

async function getPage(t, path) {
  const res = await t.context.web.get(path).set({ Accept: 'text/html' });
  t.is(res.status, 200);
  const { window } = new JSDOM(res.text);
  t.teardown(() => window.close());
  return window;
}

// each service has one badge list, in the same order as the services
function badgeLists(window) {
  return [...window.document.querySelectorAll('ul.list-unstyled')].filter(
    (ul) => ul.querySelector('img[alt="Hardenize Test"]')
  );
}

// the Privacy Ratings badge leads each list, links to that service's own
// rating page, and is unique to that service
function assertBadges(t, window, names) {
  const lists = badgeLists(window);
  t.is(lists.length, names.length);
  const sources = new Set();
  for (const [i, ul] of lists.entries()) {
    const alternative = config.alternatives.find((a) => a.name === names[i]);
    const [first, second] = ul.children;
    if (!alternative.privacy_ratings) {
      t.is(first.querySelector('img').getAttribute('alt'), 'Hardenize Test');
      continue;
    }

    const link = first.querySelector('a');
    t.is(
      link.getAttribute('href'),
      `https://privacyratings.com/${alternative.privacy_ratings}/`
    );
    t.is(link.getAttribute('target'), '_blank');
    t.is(link.getAttribute('rel'), 'noopener noreferrer');

    const img = first.querySelector('img');
    t.is(img.getAttribute('alt'), 'Privacy Ratings');
    t.is(
      img.getAttribute('src'),
      `https://img.shields.io/endpoint?url=${encodeURIComponent(
        `https://privacyratings.com/badge/${alternative.privacy_ratings}.json`
      )}`
    );
    t.false(sources.has(img.getAttribute('src')));
    sources.add(img.getAttribute('src'));

    t.is(second.querySelector('img').getAttribute('alt'), 'Hardenize Test');
  }

  return sources.size;
}

const tableNames = (window) =>
  [...window.document.querySelectorAll('tbody tr td:first-child h3 a')].map(
    (a) => a.textContent
  );

for (const path of [
  '/en/blog/best-email-service',
  '/en/blog/best-open-source-email-service',
  '/en/blog/best-private-email-service',
  '/en/blog/best-transactional-email-service',
  '/en/blog/best-email-spam-filtering-service'
]) {
  test(`${path} leads every service with its Privacy Ratings badge`, async (t) => {
    const window = await getPage(t, path);
    const names = tableNames(window);
    t.true(names.length > 0);
    t.true(assertBadges(t, window, names) > 0);
  });
}

test('every alternatives page leads with Privacy Ratings badges', async (t) => {
  const window = await getPage(t, '/en/blog/best-gmail-alternative');
  const names = tableNames(window);
  t.is(names.length, config.alternatives.length);
  t.is(
    assertBadges(t, window, names),
    config.alternatives.filter((a) => a.privacy_ratings).length
  );
});

test('a vs comparison shows each side its own Privacy Ratings badge', async (t) => {
  const window = await getPage(
    t,
    '/en/blog/forward-email-vs-gmail-email-service-comparison'
  );
  t.is(assertBadges(t, window, ['Forward Email', 'Gmail']), 2);
});

test('every service names a Privacy Ratings entry or opts out', (t) => {
  for (const a of config.alternatives) {
    if (a.privacy_ratings === false) continue;
    t.regex(a.privacy_ratings, /^[a-z\d-]+\/[a-z\d-]+$/);
  }

  // one rating page per service
  const paths = config.alternatives
    .map((a) => a.privacy_ratings)
    .filter(Boolean);
  t.is(new Set(paths).size, paths.length);
});

test('every service has a scored Internet.nl website and email report', (t) => {
  for (const a of config.alternatives) {
    for (const [kind, href, value] of [
      ['site', a.internetnl_site_href, a.internetnl_site_value],
      ['mail', a.internetnl_mail_href, a.internetnl_mail_value]
    ]) {
      t.regex(
        href,
        new RegExp(`^https://batch\\.internet\\.nl/${kind}/[^/]+/\\d+/$`),
        `${a.name} ${kind}`
      );
      t.true(
        Number.isInteger(value) && value >= 0 && value <= 100,
        `${a.name} ${kind}`
      );
    }
  }
});

test('WEB.DE can be compared with Forward Email', async (t) => {
  const webde = config.alternatives.find((a) => a.name === 'WEB.DE');
  t.truthy(webde);

  const window = await getPage(
    t,
    '/en/blog/forward-email-vs-web-de-email-service-comparison'
  );
  const hrefs = new Set(
    [...window.document.querySelectorAll('a')].map((a) =>
      a.getAttribute('href')
    )
  );
  t.true(hrefs.has(webde.internetnl_site_href));
  t.true(hrefs.has(webde.internetnl_mail_href));
  t.true(window.document.body.textContent.includes('WEB.DE'));
});

test('the title of a list counts the services it lists', async (t) => {
  for (const path of [
    'best-private-email-service',
    'best-open-source-email-service',
    'best-transactional-email-service',
    'best-email-api-developer-service',
    'best-email-spam-filtering-service'
  ]) {
    const window = await getPage(t, `/en/blog/${path}`);
    const [count] = window.document
      .querySelector('h1')
      .textContent.match(/\d+/);
    t.is(Number(count), tableNames(window).length, `${path}`);
  }
});

test('the links of the reports are complete addresses', (t) => {
  for (const a of config.alternatives) {
    for (const key of Object.keys(a)) {
      if (!key.endsWith('_href') || !a[key]) continue;
      t.regex(a[key], /^https:\/\/[^\s<>"]+$/, `${a.name} ${key}`);
    }
  }
});
