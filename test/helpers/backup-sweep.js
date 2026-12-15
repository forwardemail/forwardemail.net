/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The daily sweep of an IMAP server asks the SQLite server for the backup of
// every connected alias.  Which of them run is decided there: the SQLite
// server refuses an alias backed up within a day (`imap_backup_at`), and the
// sqlite-worker runs one job at a time and drops the others.
//
// The sweep does not go through the claim a sign in takes for the day
// (helpers/acquire-backup-dedup.js).  A sign in keeps that claim for a day
// when its backup fails, or was not due yet, and the sweep is what asks
// again for such an alias.
//

const Redis = require('ioredis-mock');
const test = require('ava');

// (the IMAP server loads the models, which need their connection to exist;
//  nothing here queries it)
// eslint-disable-next-line import/no-unassigned-import
require('#config/mongoose');

const IMAP = require('../../imap-server');

const config = require('#config');
const acquireBackupDedup = require('#helpers/acquire-backup-dedup');

test('the daily sweep asks for the backup of every connected alias', async (t) => {
  const client = new Redis();
  t.teardown(() => client.disconnect());

  // an alias whose sign in claimed the day, one without a claim, and a
  // sqlite-worker that is busy
  t.true(await acquireBackupDedup(client, 'sweep-claimed'));
  await client.set(`sqlite_worker_busy:${config.env}`, '1');

  const requests = [];
  const server = {
    client,
    logger: { debug() {}, fatal() {} },
    server: {
      // (two connections of one alias are asked for once)
      connections: new Set(
        ['sweep-claimed', 'sweep-unclaimed', 'sweep-claimed'].map(
          (alias_id) => ({ session: { user: { alias_id } } })
        )
      )
    },
    wsp: {
      async request(payload) {
        requests.push(payload);
        return {};
      }
    }
  };

  await IMAP.prototype.backupConnections.call(server);
  // (a sweep schedules the next one)
  clearTimeout(server._backupTimer);

  t.deepEqual(
    requests.map((request) => [request.action, request.session.user.alias_id]),
    [
      ['backup', 'sweep-claimed'],
      ['backup', 'sweep-unclaimed']
    ]
  );
});
