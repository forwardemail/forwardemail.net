/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const test = require('ava');

const utils = require('../utils');
const { SearchResults } = require('#models');

test.before(utils.setupMongoose);
test.before(utils.setupWebServer);
test.after.always(utils.teardownMongoose);
test.after.always(utils.teardownWebServer);

test('finds words of any script and with accents', async (t) => {
  await SearchResults.init();
  await SearchResults.create([
    {
      href: 'https://forwardemail.net/ru/security',
      title: 'Безопасность почты',
      content: 'Текст',
      locale: 'ru'
    },
    {
      href: 'https://forwardemail.net/fr/security',
      title: 'La sécurité des e-mails',
      content: 'Texte',
      locale: 'fr'
    }
  ]);

  for (const [locale, q, title] of [
    ['ru', 'безопасность', 'Безопасность почты'],
    // (and markup and regular expression characters are left out)
    ['fr', '<b>(sécurité', 'La sécurité des e-mails']
  ]) {
    const res = await t.context.web
      .get(`/${locale}/search`)
      .query({ q })
      .set('Accept', 'application/json');
    t.is(res.status, 200);
    t.deepEqual(
      res.body.map((result) => result.title),
      [title]
    );
    const page = await t.context.web
      .get(`/${locale}/search`)
      .query({ q })
      .set('Accept', 'text/html');
    t.is(page.status, 200);
    t.true(page.text.includes(`/${locale}/security`));
    t.false(page.text.includes('<b>('));
  }
});
