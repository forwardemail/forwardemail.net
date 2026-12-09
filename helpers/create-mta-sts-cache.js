/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const safeStringify = require('fast-safe-stringify');

const logger = require('./logger');

const ONE_DAY = 24 * 60 * 60 * 1000;

//
// Whether a cached policy is fetched again before it expires: a day after it
// was fetched (as RFC 8461 section 3.3 suggests), or halfway to its expiry if
// that is sooner.  (One without `maxAge` records a fetch that failed, which
// is not tried again until it expires.)
//
function isRefreshDue(policy) {
  if (!(policy.maxAge > 0)) return false;
  const maxAge = policy.maxAge * 1000;
  const fetchedAt = new Date(policy.expires).getTime() - maxAge;
  return Date.now() - fetchedAt >= Math.min(ONE_DAY, maxAge / 2);
}

// <https://github.com/zone-eu/zone-mta/blob/5daa48eea4aa05e724eb2ab80fd3a957e6cc8c6c/lib/sender.js#L64-L110>
function createMtaStsCache(client) {
  return {
    async set(domain, policy) {
      try {
        // (a policy read from the cache is already stored, with the expiry
        //  it was fetched with, see `get`)
        if (policy.cachedExpires) return;

        const expires = policy.expires ? new Date(policy.expires) : false;
        let ttl =
          expires && expires.toString() !== 'Invalid Date'
            ? expires.getTime() - Date.now()
            : 0;
        if (!ttl || ttl <= 0) {
          ttl = 60 * 1000;
        }

        const json = safeStringify(policy);

        logger.debug('MTA-STS', {
          domain,
          ttl: Math.round(ttl / 1000),
          policy: json
        });
        await client.set(`sts:${domain}`, json, 'PX', ttl);
      } catch (err) {
        logger.error(err, {
          domain
        });
      }
    },

    async get(domain) {
      try {
        const policy = await client.get(`sts:${domain}`);
        if (policy) {
          logger.debug('MTA-STS', {
            domain,
            policy
          });
          const json = JSON.parse(policy);
          //
          // mailauth fetches the policy over HTTPS again, for every
          // delivery, when the known policy has an `expires` in the future,
          // and reuses a known policy without one while the id in DNS is
          // the same.  The key expires with the policy, so a policy read
          // here has not expired: its expiry is kept aside (`set` leaves
          // the stored policy and its expiry as they are), until the
          // policy is due for a refresh, when mailauth fetches it again
          // and still has this one if that fails
          //
          if (json && json.expires && !isRefreshDue(json)) {
            json.cachedExpires = json.expires;
            delete json.expires;
          }

          return json;
        }
      } catch (err) {
        logger.error(err, { domain });
      }
    }
  };
}

module.exports = createMtaStsCache;
