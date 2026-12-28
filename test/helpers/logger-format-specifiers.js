/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const http = require('node:http');
const { once } = require('node:events');

const test = require('ava');
const undici = require('undici');

// (`undici.fetch` needs it on Node 18, as every entry point loads it)
// eslint-disable-next-line import/no-unassigned-import
require('#helpers/polyfill-towellformed');

const logger = require('#helpers/logger');

// what the logger hands to its post hooks (the message and `meta` that the
// Mongo log hook stores)
const captured = [];
for (const level of ['debug', 'info', 'warn', 'error']) {
  logger.post(level, (err, message, meta) => {
    captured.push({ err, message, meta });
  });
}

async function capture(fn) {
  const before = captured.length;
  fn();
  for (let i = 0; i < 50 && captured.length === before; i++) {
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }

  return captured.at(-1);
}

// (do not persist these test logs to Mongo)
const meta = () => ({ ignore_hook: true, request: { url: '/no/%o' } });

for (const message of [
  'GET /no/%o HTTP/1.1 500',
  'GET /pt/%s HTTP/1.1 500',
  'GET /ru/%d0%bf HTTP/1.1 200',
  'GET /en/%f0%9f HTTP/1.1 404',
  'GET /en/100%%25 HTTP/1.1 404'
]) {
  test(`a message with "${message}" in it keeps its text and its metadata`, async (t) => {
    for (const level of ['info', 'warn', 'error']) {
      const log = await capture(() => logger[level](message, meta()));
      t.is(log.message, message);
      t.is(log.meta.request.url, '/no/%o');
      t.is(log.meta.level, level);
    }

    const log = await capture(() => logger.log(message, meta()));
    t.is(log.message, message);
    t.is(log.meta.request.url, '/no/%o');
  });
}

test('a format string with a number or a string is still formatted', async (t) => {
  const count = await capture(() =>
    logger.info('%d emails pending in queue', 5)
  );
  t.is(count.message, '5 emails pending in queue');
  const name = await capture(() =>
    logger.debug('processing %s', 'example.com')
  );
  t.is(name.message, 'processing example.com');
});

test('a request to a server that does not answer is not logged as a code bug', async (t) => {
  // (a port that was just closed refuses the connection)
  const server = http.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');

  const err = await t.throwsAsync(undici.fetch(`http://127.0.0.1:${port}`), {
    instanceOf: TypeError,
    message: 'fetch failed'
  });
  const failed = await capture(() => logger.error(err, meta()));
  t.is(failed.err.isCodeBug, false);

  // (one that failed for what we asked of it still is a bug of ours)
  const invalid = new TypeError('fetch failed');
  invalid.cause = Object.assign(new Error('invalid header'), {
    code: 'UND_ERR_INVALID_ARG'
  });
  const refused = await capture(() => logger.error(invalid, meta()));
  t.is(refused.err.isCodeBug, true);

  // while a bug of ours still is
  const bug = await capture(() =>
    logger.error(new TypeError('x is not a function'), meta())
  );
  t.is(bug.err.isCodeBug, true);
});
