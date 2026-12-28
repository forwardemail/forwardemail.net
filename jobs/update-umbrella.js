/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

// eslint-disable-next-line import/no-unassigned-import
require('#helpers/polyfill-towellformed');
// eslint-disable-next-line import/no-unassigned-import
require('#config/env');

const os = require('node:os');
const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const { parentPort } = require('node:worker_threads');

const AdmZip = require('adm-zip');
const Graceful = require('@ladjs/graceful');
const Redis = require('@ladjs/redis');
const Tangerine = require('tangerine');
const dayjs = require('dayjs-with-plugins');
const got = require('got');
const isFQDN = require('is-fqdn');
const isSANB = require('is-string-and-not-blank');
const ms = require('ms');
const pFilter = require('p-filter');
const pMap = require('p-map');
const parseErr = require('parse-err');
const safeStringify = require('fast-safe-stringify');
const { encode } = require('html-entities');
const sharedConfig = require('@ladjs/shared-config');
const splitLines = require('split-lines');
const { boolean } = require('boolean');
const { fromUrl, parseDomain, ParseResultType } = require('parse-domain');
const _ = require('#helpers/lodash');

const BoundedMap = require('#helpers/bounded-map');
const CappedList = require('#helpers/capped-list');
const config = require('#config');
const {
  FAMILY_SERVERS,
  isBlockedAnswer
} = require('#helpers/create-family-resolver');
const setupMongoose = require('#helpers/setup-mongoose');
const emailHelper = require('#helpers/email');
const { isTemporaryDnsError } = require('#helpers/is-retryable-error');
const logger = require('#helpers/logger');

const concurrency = os.cpus().length;
//
// Daily lists downloaded and parsed at once: each one is held as the ZIP,
// its text (tens of MB) and an array of its million lines while it is parsed
//
const LIST_CONCURRENCY = 2;
const breeSharedConfig = sharedConfig('BREE');
const client = new Redis(breeSharedConfig.redis, logger);
const graceful = new Graceful({
  redisClients: [client],
  logger
});
// only parse 100K root domains from each list
const MAX_ROOT_DOMAINS_PER_LIST = 100000;
const MAX_RESULTS = process.env.MAX_RESULTS
  ? Number.parseInt(process.env.MAX_RESULTS, 10)
  : 50000;
const DAYS = process.env.DAYS ? Number.parseInt(process.env.DAYS, 10) : 7;
// this helps root out spammers that appear less than 50% of the time over past 7 days
const REQUIRED_FREQUENCY = Math.round(DAYS / 2); // (7 / 2 = 3.5 => 4)
const ALLOWLIST_PX_MS = ms(`${DAYS}d`);
const countByDomain = new Map();
const filteredDomains = new Set();
const badDomains = new Map();

graceful.listen();

const dates = [];
for (let i = 1; i <= DAYS; i++) {
  dates.unshift(dayjs().subtract(i, 'days').format('YYYY-MM-DD'));
}

// this uses an in-memory cache for optimization, bounded so the answers for
// every name the run resolves (several per domain) are not all kept
const resolver = new Tangerine({
  logger,
  // (Cloudflare Family DNS: a domain it blocks is not allowlisted)
  servers: FAMILY_SERVERS,
  cache: new BoundedMap(10_000)
});

// criteria for allowlist:
// - [X] must be within top 100K results from Umbrella Popularity List ("UPL")
// - [X] must be within top 25K results from domains appearing in at least 4 of past 7 days of UPL's
// - [X] must not be categorized as adult-content or malware by Cloudflare
//       <https://radar.cloudflare.com/categorization-feedback/>
// - [X] must have either A or MX records
// - [X} if criteria met, then cached for 7 days (job runs daily)

// (throws when a lookup it needs got no answer, e.g. it timed out)
async function isBadDomain(name, remember = true) {
  // check if adult content or malware domain
  if (badDomains.has(name)) return badDomains.get(name);
  let isBad = false;
  let answer;
  let temporaryError;
  try {
    answer = await resolver.resolve(name);
  } catch (err) {
    if (isTemporaryDnsError(err)) temporaryError = err;
  }

  // cloudflare answers 0.0.0.0 for adult content or malware
  isBad = isBlockedAnswer(answer);

  const hasARecords = answer && Array.isArray(answer) && answer.length > 0;

  // domain must have A or MX records (AAAA alone isn't useful)
  if (!isBad && !hasARecords) {
    try {
      const exchanges = await resolver.resolveMx(name);
      if (!Array.isArray(exchanges) || exchanges.length === 0) isBad = true;
    } catch (err) {
      if (isTemporaryDnsError(err)) temporaryError = err;
      isBad = true;
    }

    if (isBad && temporaryError) throw temporaryError;
  }

  if (isBad) logger.debug(`${name} was bad`, { hide_meta: true });

  // cache value for future lookups
  if (remember) badDomains.set(name, isBad);

  return isBad;
}

async function checkDate(date) {
  // (over HTTPS, since the domains in the list are added to the allowlist)
  const list = `https://s3-us-west-1.amazonaws.com/umbrella-static/top-1m-${date}.csv.zip`;
  logger.info('updating list', { list });
  const res = await got(list, {
    responseType: 'buffer',
    // (a stalled download otherwise holds the job, which never runs again)
    timeout: { request: ms('5m') },
    // <https://github.com/sindresorhus/got/discussions/1813#discussioncomment-3249169>
    retry: {
      statusCodes: [...got.defaults.options.retry.statusCodes, 403, 404]
    }
  });

  const zip = new AdmZip(res.body);
  const zipEntries = zip.getEntries();

  let data;
  for (const entry of zipEntries) {
    if (entry.name === `top-1m.csv`) {
      data = zip.readAsText(entry);
      break;
    }
  }

  if (!data) throw new Error(`top-1m.csv was not in ZIP file`);

  const domains = new Set();
  const lines = splitLines(data);
  for (const line of lines) {
    const [, domain] = line.trim().split(',');
    // Ignore Microsoft Outlook and Outlook Address Book File (olk)
    // And also things like "internal" which shouldn't be in the Umbrella list
    if (!isFQDN(domain)) continue;

    const parseResult = parseDomain(fromUrl(domain));

    if (
      parseResult.type !== ParseResultType.Listed ||
      !_.isObject(parseResult.icann) ||
      !isSANB(parseResult.icann.domain) ||
      !_.isArray(parseResult.icann.topLevelDomains) ||
      _.isEmpty(parseResult.icann.topLevelDomains)
    )
      continue;

    // if the domain did not end with one of our
    // allowlisted domain name extensions then ignore it
    //
    // NOTE: we already allowlist through pure logic any restricted domain
    //       (e.g. if a domain ends in ".edu" it's considered allowlisted)
    //
    const tld = parseResult.icann.topLevelDomains.at(-1);
    if (
      !config.restrictedDomains.includes(tld) &&
      !config.goodDomains.includes(tld) &&
      !parseResult.icann.topLevelDomains.includes('edu') &&
      !parseResult.icann.topLevelDomains.includes('mil') &&
      !parseResult.icann.topLevelDomains.includes('gov') &&
      tld !== 'biz' &&
      tld !== 'info'
    )
      continue;

    const rootDomain = `${
      parseResult.icann.domain
    }.${parseResult.icann.topLevelDomains.join('.')}`.toLowerCase();

    // Add it to the set if it doesn't exist
    // Else if it does exist (and wasn't already parsed)
    // then increase the count by +1
    if (!domains.has(rootDomain)) {
      domains.add(rootDomain);
      if (countByDomain.has(rootDomain)) {
        countByDomain.set(rootDomain, countByDomain.get(rootDomain) + 1);
      } else {
        countByDomain.set(rootDomain, 1);
      }
    }

    if (domains.size >= MAX_ROOT_DOMAINS_PER_LIST) break;
  }

  if (domains.size === 0) throw new Error(`No domains were found for ${date}`);
}

(async () => {
  try {
    await setupMongoose(logger);

    // <http://s3-us-west-1.amazonaws.com/umbrella-static/index.html>
    await pMap(dates, checkDate, { concurrency: LIST_CONCURRENCY });

    logger.info(`domains over past ${DAYS} days`, {
      count: countByDomain.size
    });

    // NOTE: we have to do this in order to preserve ranking
    for (const [domain, count] of countByDomain) {
      if (filteredDomains.size >= MAX_RESULTS) break;
      if (count >= REQUIRED_FREQUENCY) {
        // only add it to filtered domains if it passed checklist above

        // (nor is a domain added whose lookup got no answer)
        const isBad = await isBadDomain(domain).catch(() => true);
        if (!isBad) filteredDomains.add(domain);
      }
    }

    // log how many we're adding
    logger.info('filtered domains', { count: filteredDomains.size });

    // delete any allowlisted values that were on the denylist
    const denylistRemoved = await pFilter(
      [...filteredDomains],
      async (domain) => {
        const result = await client.get(`denylist:${domain}`);
        return boolean(result);
      },
      { concurrency }
    );

    // add to the cache for 7d
    const p = client.pipeline();
    for (const domain of filteredDomains) {
      p.set(`allowlist:${domain}`, 'true', 'PX', ALLOWLIST_PX_MS);
    }

    for (const domain of denylistRemoved) {
      p.del(`denylist:${domain}`);
    }

    // for (const key of specificDenylistKeys) {
    //   p.del(key);
    // }

    await p.exec();

    logger.info('successfully added domains to list', {
      count: filteredDomains.size
    });
    await emailHelper({
      template: 'alert',
      message: {
        to: config.alertsEmail,
        subject: 'Update Umbrella Successful'
      },
      locals: {
        message: `
          <p class="text-center">(${
            filteredDomains.size
          }) domains were added to the allowlist:</p>
          <p class="text-center">The following (${
            denylistRemoved.length
          }) domains were removed from the denylist:</p>
          <ul class="list-inline">
            <li class="list-inline-item"><code>${
              denylistRemoved.length === 0
                ? 'No domains were removed'
                : denylistRemoved.join('</code></li><li><code>')
            }</code></li>
          </ul>
        `
      }
    });
  } catch (err) {
    await logger.error(err);
    await emailHelper({
      template: 'alert',
      message: {
        to: config.alertsEmail,
        subject: 'Update Umbrella had an error'
      },
      locals: {
        message: `<pre><code>${encode(
          safeStringify(parseErr(err), null, 2)
        )}</code></pre>`
      }
    });
  }

  //
  // this should be moved to its own job but we're leaving it here for now
  //
  try {
    //
    // Check the existing allowlist one page of the scan at a time. Collecting
    // every allowlist key first (millions, written by sync-paid-alias-allowlist)
    // kept all of them, plus a result for each, in memory at once.
    //
    // <https://github.com/redis/ioredis?tab=readme-ov-file#streamify-scanning>
    let allowlistKeyCount = 0;
    let domainCount = 0;
    const MAX_LISTED_DOMAINS = 1000;
    const badDomains = new CappedList(MAX_LISTED_DOMAINS);
    let ttlSetCount = 0;
    for await (const keys of client.scanStream({
      match: 'allowlist:*',
      count: 10000,
      type: 'string',
      // hold one page at a time (a readable stream buffers 16 by default)
      highWaterMark: 1
    })) {
      allowlistKeyCount += keys.length;
      const domains = new Set();
      for (const key of keys) {
        const domain = key.replace('allowlist:', '');
        if (isFQDN(domain)) domains.add(domain);
      }

      domainCount += domains.size;

      const p = client.pipeline();
      await pMap(
        domains,
        async (domain) => {
          // results of this check are not kept for the rest of the run
          let isBad = false;
          try {
            isBad = await isBadDomain(domain, false);
          } catch {
            // the lookup got no answer: the entry is kept until it expires
          }

          if (isBad) {
            badDomains.push(domain);
            p.del(`allowlist:${domain}`);
            return;
          }

          // pttl
          // <https://redis.io/commands/pttl/>
          // >= redis v2.8 returns -2 if key does not exist or -1 if key exists but without expire
          // <= redis v2.6 returns -1 if key does not exist or if no associated expire
          const result = await client.pttl(`allowlist:${domain}`);
          if (result < 0 || result > ALLOWLIST_PX_MS) {
            ttlSetCount++;
            p.set(`allowlist:${domain}`, 'true', 'PX', ALLOWLIST_PX_MS);
          }
        },
        { concurrency }
      );
      await p.exec();
    }

    logger.info('found existing allowlist keys', {
      count: allowlistKeyCount
    });
    logger.info('found existing FQDN allowlist keys', {
      count: domainCount
    });
    logger.info('found existing FQDN allowlist keys that were bad domains', {
      count: badDomains.count
    });

    logger.info('removed previously allowlisted domains that were bad', {
      count: badDomains.count
    });

    await emailHelper({
      template: 'alert',
      message: {
        to: config.alertsEmail,
        subject: 'Allowlist cleanup report'
      },
      locals: {
        message: `
          <p class="text-center">The following (${
            badDomains.count
          }) domains were removed from the allowlist as they did not meet the criteria:</p>
          <ul class="list-inline">
            <li class="list-inline-item"><code>${
              badDomains.count === 0
                ? 'No domains were removed'
                : badDomains.items.join('</code></li><li><code>')
            }</code></li>
          </ul>${
            badDomains.omitted > 0
              ? `
          <p class="text-center">(${badDomains.omitted} more are not listed.)</p>`
              : ''
          }
          <p class="text-center">(${ttlSetCount}) previously allowlisted domains had TTL set (as they were missing TTL value).</p>
        `
      }
    });
  } catch (err) {
    await logger.error(err);
    await emailHelper({
      template: 'alert',
      message: {
        to: config.alertsEmail,
        subject: 'Allowlist cleanup had an error'
      },
      locals: {
        message: `<pre><code>${encode(
          safeStringify(parseErr(err), null, 2)
        )}</code></pre>`
      }
    });
  }

  if (parentPort) parentPort.postMessage('done');
  else process.exit(0);
})().catch(async (err) => {
  // (otherwise the worker keeps running, holding its job slot, until bree
  // restarts)
  await Promise.race([logger.error(err), delay(10_000)]);
  process.exit(1);
});
