/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The daily backup sweep (imap-server.js backupConnections) must go through
// the same gate on-auth uses (helpers/acquire-backup-dedup.js): skip when the
// shared SQLite worker is busy (`sqlite_worker_busy` > 0) and back up each
// alias at most once a day.  Before this gate the sweep dispatched a backup
// for every connected alias on every server at once, flooding the one worker
// pool and holding each alias's swap lock, which blocked live IMAP/POP3
// opens with SQLITE_BUSY.
//
// These drive the real IMAP.prototype.backupConnections against ioredis-mock
// with a stub `wsp` that records the backup requests, so no mongo, sqlite or
// native module is needed.
//

const Redis = require('ioredis-mock');
const test = require('ava');

const IMAP = require('../../imap-server');
const config = require('#config');
const acquireBackupDedup = require('#helpers/acquire-backup-dedup');

const BUSY_KEY = `sqlite_worker_busy:${config.env}`;

// a minimal `this` for backupConnections: a real redis client, a wsp that
// records each request, and a set of fake connections
function makeServer(client, aliasIds) {
  const requests = [];
  const connections = new Set(
    aliasIds.map((alias_id) => ({
      id: alias_id,
      session: { user: { alias_id, alias_has_imap: true } }
    }))
  );
  const server = {
    _isClosing: false,
    _backupTimer: null,
    client,
    logger: { debug() {}, fatal() {} },
    wsp: {
      request(payload) {
        requests.push(payload);
        return Promise.resolve({});
      }
    },
    server: { connections },
    backupConnections: IMAP.prototype.backupConnections
  };
  return { server, requests };
}

async function runSweep(server) {
  await server.backupConnections();
  // backupConnections reschedules itself a day out; clear it so ava can exit
  if (server._backupTimer) clearTimeout(server._backupTimer);
}

let client;

test.before(() => {
  client = new Redis();
});

test.after.always(() => {
  client.disconnect();
});

test.serial(
  'sweep dispatches a backup per connected alias when idle',
  async (t) => {
    const aliasIds = ['sweep-idle-a', 'sweep-idle-b'];
    await client.del(
      BUSY_KEY,
      ...aliasIds.map((id) => acquireBackupDedup.getBackupDedupKey(id))
    );

    const { server, requests } = makeServer(client, aliasIds);
    await runSweep(server);

    t.is(requests.length, 2, 'one backup per alias');
    t.true(requests.every((r) => r.action === 'backup'));
    t.deepEqual(
      requests.map((r) => r.session.user.alias_id).sort(),
      [...aliasIds].sort()
    );
  }
);

test.serial('sweep dispatches nothing while the worker is busy', async (t) => {
  const aliasIds = ['sweep-busy-a', 'sweep-busy-b'];
  await client.del(
    ...aliasIds.map((id) => acquireBackupDedup.getBackupDedupKey(id))
  );
  // worker has active jobs -> every alias must be skipped
  await client.set(BUSY_KEY, '2');

  const { server, requests } = makeServer(client, aliasIds);
  await runSweep(server);

  t.is(requests.length, 0, 'no backups dispatched while busy');

  // and no daily claim was taken, so a later idle sweep still backs them up
  await client.del(BUSY_KEY);
  const { server: server2, requests: requests2 } = makeServer(client, aliasIds);
  await runSweep(server2);
  t.is(
    requests2.length,
    2,
    'skipped aliases are retried once the worker is idle'
  );

  await client.del(
    ...aliasIds.map((id) => acquireBackupDedup.getBackupDedupKey(id))
  );
});

test.serial('sweep backs up an alias at most once a day', async (t) => {
  const aliasIds = ['sweep-dedup-a'];
  await client.del(BUSY_KEY, acquireBackupDedup.getBackupDedupKey(aliasIds[0]));

  const first = makeServer(client, aliasIds);
  await runSweep(first.server);
  t.is(first.requests.length, 1, 'first sweep backs it up');

  // a second sweep the same day finds the claim and skips it
  const second = makeServer(client, aliasIds);
  await runSweep(second.server);
  t.is(second.requests.length, 0, 'second sweep the same day is a no-op');

  await client.del(acquireBackupDedup.getBackupDedupKey(aliasIds[0]));
});
