/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const test = require('ava');

const getMongoQuery = require('#helpers/get-mongo-query');

const search = (q) => getMongoQuery({ query: { q }, request: {} }).$and[0];

test('only a whole number is searched as a number', (t) => {
  t.deepEqual(search('err.responseCode=550'), { 'err.responseCode': 550 });

  for (const [key, value, $regex] of [
    ['meta.session.remoteAddress', '192.0.2.7', '192\\.0\\.2\\.7'],
    ['id', '65a1b2c3d4e5f60718293a4b', '65a1b2c3d4e5f60718293a4b'],
    ['envelope.to', '123abc@example.com', '123abc@example\\.com']
  ])
    t.deepEqual(search(`${key}=${value}`), {
      [key]: { $regex, $options: 'i' }
    });
});
