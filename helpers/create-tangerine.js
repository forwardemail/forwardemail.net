/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const commands = require('@ioredis/commands');
const Tangerine = require('tangerine');

// modern approach inspired by `refix` package
// <https://github.com/luin/ioredis/issues/983#issuecomment-1448839874>
// <https://github.com/luin/ioredis/issues/983#issuecomment-1536728696>
function refix(client, prefix) {
  const proxy = {};
  Object.setPrototypeOf(proxy, client);
  for (const command of commands.list) {
    proxy[command] = function (...args) {
      const keyIndexes = commands.getKeyIndexes(command, args);
      for (const index of keyIndexes) {
        if (args[index] instanceof Map) {
          const map = new Map();
          for (const [key, value] of args[index]) {
            map.set(prefix + key, value);
          }

          args[index] = map;
        } else if (
          typeof args[index] === 'object' &&
          !Array.isArray(args[index])
        ) {
          const obj = {};
          for (const key of Object.keys(args[index])) {
            obj[prefix + key] = args[index][key];
          }

          args[index] = obj;
        } else {
          args[index] = prefix + args[index];
        }
      }

      return client[command](...args);
    };
  }

  return proxy;
}

//
// The DNS servers of our resolvers: Cloudflare and Google in turn, each
// lookup starting with the next pair of them, so lookups are spread evenly
// over both providers and each starts with Cloudflare (and goes on to Google
// when it does not answer)
//
const SERVERS = ['1.1.1.1', '8.8.8.8', '1.0.0.1', '8.8.4.4'];

// (the servers, listed from the next pair each time a lookup lists them)
class RoundRobinServers extends Set {
  #start = 0;

  *[Symbol.iterator]() {
    const servers = [...super.values()];
    if (servers.length === 0) return;
    const start = this.#start % servers.length;
    this.#start = start + 2;
    for (let i = 0; i < servers.length; i++)
      yield servers[(start + i) % servers.length];
  }
}

// a resolver whose servers are taken in turn (see `SERVERS`), and kept in
// that order: one that fails is not moved to the end, so Cloudflare stays
// first
function roundRobin(tangerine) {
  tangerine.options.smartRotate = false;
  tangerine.options.servers = new RoundRobinServers(
    tangerine.options.servers.values()
  );
  return tangerine;
}

//
// A DNS-over-HTTPS request that failed (timed out, was refused, or was
// answered with an HTTP error such as 429) or was slow is printed to the
// console, so that a resolver that keeps mail waiting can be seen: only the
// resolver, what happened and how long it took, never the name looked up
// (which the request's URL holds, and may be a customer's).  At most
// `DNS_LOG_MAX` lines a minute per process: the next minute's first line says
// how many were left out.
//
const DNS_SLOW = 1000;
const DNS_LOG_MAX = 30;
const dnsLog = { minute: 0, lines: 0, suppressed: 0 };

function logDns(fields) {
  const minute = Math.floor(Date.now() / 60_000);
  if (minute !== dnsLog.minute) {
    dnsLog.minute = minute;
    dnsLog.lines = 0;
  }

  if (dnsLog.lines >= DNS_LOG_MAX) {
    dnsLog.suppressed++;
    return;
  }

  dnsLog.lines++;
  console.error(
    '[DNS]',
    JSON.stringify({
      ...fields,
      ...(dnsLog.suppressed > 0 ? { suppressed: dnsLog.suppressed } : {})
    })
  );
  dnsLog.suppressed = 0;
}

async function timeRequest(request, url, options) {
  const started = Date.now();
  // (the host alone: the query is in the rest of the URL)
  const server = String(url).split('/')[2];
  try {
    const response = await request(url, options);
    const took = Date.now() - started;
    if (response?.statusCode >= 400)
      logDns({ server, outcome: `HTTP ${response.statusCode}`, ms: took });
    else if (took >= DNS_SLOW) logDns({ server, outcome: 'slow', ms: took });
    return response;
  } catch (err) {
    // (not a request its caller gave up on for another reason, e.g. a
    //  lookup that is no longer needed)
    const timedOut = options?.signal?.reason === 'ETIMEOUT';
    if (timedOut || !options?.signal?.aborted)
      logDns({
        server,
        outcome: timedOut
          ? 'ETIMEOUT'
          : String(err?.code || err?.name || 'error'),
        ms: Date.now() - started
      });
    throw err;
  }
}

function createTangerine(
  client,
  logger = require('./logger'),
  options = false
) {
  if (!client) throw new Error('Client required');

  // (a resolver with other servers keeps its answers apart from the default
  // ones, e.g. one whose answers are filtered, see `create-family-resolver`)
  let prefix = 'tangerine:';
  if (options && typeof options === 'object' && options.cachePrefix) {
    ({ cachePrefix: prefix, ...options } = options);
  }

  const isDefault = !options || typeof options !== 'object';
  if (isDefault)
    options = {
      // (each try waits twice as long as the one before, so a server that
      //  does not answer is given up on after 15 seconds and the next one is
      //  asked; at most a minute for all four)
      timeout: 5000,
      tries: 2,
      servers: new Set(SERVERS),
      setCacheArgs(key, result) {
        return ['PX', Math.round(result.ttl * 1000)];
      }
    };

  // <https://github.com/forwardemail/tangerine#cache>
  const cache = refix(client, prefix);
  const { set } = cache;
  cache.set = (...args) => {
    if (typeof args[1] === 'object') args[1] = JSON.stringify(args[1]);
    return set(...args);
  };

  const { get } = cache;
  cache.get = async (...args) => {
    let value = await get(...args);
    if (value && typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {}
    }

    return value;
  };

  const tangerine = new Tangerine({
    logger,
    cache,
    ...options
  });

  // (every request is timed, see `timeRequest`, also one made by a function
  //  set in place of Tangerine's own later)
  let { request } = tangerine;
  Object.defineProperty(tangerine, 'request', {
    get: () => (url, options) => timeRequest(request, url, options),
    set(fn) {
      request = fn;
    }
  });

  return isDefault ? roundRobin(tangerine) : tangerine;
}

module.exports = createTangerine;
module.exports.SERVERS = SERVERS;
module.exports.roundRobin = roundRobin;
module.exports.logDns = logDns;
