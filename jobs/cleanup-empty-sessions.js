/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

// eslint-disable-next-line import/no-unassigned-import
require('#helpers/polyfill-towellformed');
// eslint-disable-next-line import/no-unassigned-import
require('#config/env');

const process = require('node:process');
const { parentPort } = require('node:worker_threads');

// eslint-disable-next-line import/no-unassigned-import
require('#config/mongoose');

const Graceful = require('@ladjs/graceful');
const Redis = require('@ladjs/redis');
const mongoose = require('mongoose');
const sharedConfig = require('@ladjs/shared-config');

const logger = require('#helpers/logger');
const config = require('#config');
const cookieOptions = require('#config/cookies');
const setupMongoose = require('#helpers/setup-mongoose');

const breeSharedConfig = sharedConfig('BREE');
const client = new Redis(breeSharedConfig.redis, logger);

const graceful = new Graceful({
  mongooses: [mongoose],
  redisClients: [client],
  logger
});

graceful.listen();

//
// Applies `config.anonymousSessionMaxAge` to the sessions stored before it
// was (see `session.ttl` in config/web.js).  Run by hand:
//
//   node jobs/cleanup-empty-sessions.js            (only counts)
//   node jobs/cleanup-empty-sessions.js --delete
//
// A session is signed in when it has `passport.user`, which is all that
// passport reads to authenticate a request; such a session is never
// touched, nor is a value that is not a session (every session has its
// `cookie`).  Any other session is deleted
// once it is older than a day (its age is what is gone of the cookie's
// lifetime), and expires at that age otherwise.
//
// Redis checks a page of keys itself, in one script: the values (16 GB of
// them when this was written) are not sent here to be looked at.
//
// KEYS: the sessions; ARGV: the age, the cookie's lifetime, "1" to delete;
// returns how many are signed in, to delete, to shorten, and kept as is
//
const CLEANUP = `
local maxAge = tonumber(ARGV[1])
local cookie = tonumber(ARGV[2])
local stats = {0, 0, 0, 0}
for _, key in ipairs(KEYS) do
  local ok, session = pcall(cjson.decode, redis.call('GET', key) or '')
  if ok and type(session) == 'table' and type(session.cookie) == 'table' then
    local passport = session.passport
    if type(passport) == 'table' and passport.user and passport.user ~= cjson.null then
      stats[1] = stats[1] + 1
    else
      local ttl = redis.call('PTTL', key)
      if ttl >= 0 and ttl <= maxAge then
        stats[4] = stats[4] + 1
      elseif ttl >= 0 and cookie - ttl < maxAge then
        stats[3] = stats[3] + 1
        if ARGV[3] == '1' then redis.call('PEXPIRE', key, maxAge - (cookie - ttl)) end
      else
        stats[2] = stats[2] + 1
        if ARGV[3] == '1' then redis.call('UNLINK', key) end
      end
    end
  end
end
return stats
`;

(async () => {
  await setupMongoose(logger);

  try {
    const isDelete = process.argv.includes('--delete');
    const stats = {
      scanned: 0,
      signedIn: 0,
      deleted: 0,
      shortened: 0,
      kept: 0
    };
    let cursor = '0';
    let pages = 0;
    do {
      const [next, keys] = await client.scan(
        cursor,
        'MATCH',
        'koa:sess:*',
        'COUNT',
        1000
      );
      cursor = next;
      // (run by hand: its progress is for whoever runs it)
      if (++pages % 5000 === 0) console.log(JSON.stringify(stats));
      if (keys.length === 0) continue;

      const [signedIn, deleted, shortened, kept] = await client.eval(
        CLEANUP,
        keys.length,
        ...keys,
        config.anonymousSessionMaxAge,
        cookieOptions.maxAge,
        isDelete ? '1' : '0'
      );
      stats.scanned += keys.length;
      stats.signedIn += signedIn;
      stats.deleted += deleted;
      stats.shortened += shortened;
      stats.kept += kept;
    } while (cursor !== '0');

    console.log(
      isDelete ? 'done' : 'only counted (pass --delete to apply)',
      JSON.stringify(stats)
    );
  } catch (err) {
    await logger.error(err);
  }

  if (parentPort) parentPort.postMessage('done');
  else process.exit(0);
})();
