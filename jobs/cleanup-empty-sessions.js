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
// was (see `session.ttl` in config/web.js): a session no one is signed in to
// is deleted once it is older than that, and expires at that age otherwise.
// Run by hand (`node jobs/cleanup-empty-sessions.js`); pass `--dry-run` to
// only count.  A page of keys is read and changed in one round trip each.
//
(async () => {
  await setupMongoose(logger);

  try {
    const isDryRun = process.argv.includes('--dry-run');
    const maxAge = config.anonymousSessionMaxAge;
    const stats = { scanned: 0, signedIn: 0, deleted: 0, shortened: 0 };
    let cursor = '0';
    do {
      const [next, keys] = await client.scan(
        cursor,
        'MATCH',
        'koa:sess:*',
        'COUNT',
        1000
      );
      cursor = next;
      if (keys.length === 0) continue;
      stats.scanned += keys.length;

      const values = await client.mget(keys);
      const anonymous = keys.filter((key, i) => {
        let session;
        try {
          session = JSON.parse(values[i]);
        } catch {}

        // (one that does not parse is left alone, as is a key that is gone)
        if (!session || typeof session !== 'object') return false;
        if (!session.passport?.user) return true;
        stats.signedIn++;
        return false;
      });
      if (anonymous.length === 0) continue;

      const ttls = await client
        .pipeline(anonymous.map((key) => ['pttl', key]))
        .exec();
      const pipeline = client.pipeline();
      for (const [i, [, ttl]] of ttls.entries()) {
        // (the age of a session is what is gone of the cookie's lifetime)
        if (ttl >= 0 && ttl <= maxAge) continue;
        if (ttl >= 0 && cookieOptions.maxAge - ttl < maxAge) {
          stats.shortened++;
          pipeline.pexpire(anonymous[i], maxAge - (cookieOptions.maxAge - ttl));
        } else {
          stats.deleted++;
          pipeline.unlink(anonymous[i]);
        }
      }

      if (!isDryRun) await pipeline.exec();
    } while (cursor !== '0');

    logger.info('anonymous session cleanup completed', { isDryRun, ...stats });
  } catch (err) {
    await logger.error(err);
  }

  if (parentPort) parentPort.postMessage('done');
  else process.exit(0);
})();
