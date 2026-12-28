/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The email about a past due account is laid out in the user's language
//

const dayjs = require('dayjs-with-plugins');
const test = require('ava');

// (the emails are recorded instead of sent; first, so that the middleware
// loaded below gets this)
const sent = [];
const emailPath = require.resolve('#helpers/email');
require.cache[emailPath] = {
  id: emailPath,
  filename: emailPath,
  loaded: true,
  async exports(options) {
    sent.push(options);
  }
};

const config = require('#config');
const ensurePaidToDate = require('#controllers/web/my-account/ensure-paid-to-date');

test('the past due email of an API request is in the user’s language', async (t) => {
  let called = false;
  await ensurePaidToDate(
    {
      api: true,
      method: 'GET',
      pathWithoutLocale: '/v1/domains',
      state: {
        l: (string) => string,
        user: {
          email: 'user@example.com',
          plan: 'team',
          [config.userFields.planExpiresAt]: dayjs()
            .subtract(20, 'days')
            .toDate(),
          [config.lastLocaleField]: 'es',
          async save() {}
        }
      },
      translate: (string) => string,
      logger: {
        fatal(err) {
          throw err;
        }
      }
    },
    () => {
      called = true;
    }
  );
  t.true(called);
  t.is(sent.length, 1);
  t.is(sent[0].locals.locale, 'es');
});
