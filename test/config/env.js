/*
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { spawnSync } = require('node:child_process');
const path = require('node:path');
const process = require('node:process');

const test = require('ava');

const root = path.join(__dirname, '..', '..');

function passthroughHosts(value) {
  const result = spawnSync(
    process.execPath,
    [
      '-e',
      "process.stdout.write(JSON.stringify(require('./config/env').CLIENT_IP_PASSTHROUGH_HOSTS))"
    ],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, CLIENT_IP_PASSTHROUGH_HOSTS: value }
    }
  );
  return JSON.parse(result.stdout);
}

test('reads trusted passthrough hosts as a list of whole names', (t) => {
  // (one name is a list of one: "email.net" is not part of it)
  const one = passthroughHosts('Webmail.Example.net');
  t.deepEqual(one, ['webmail.example.net']);
  t.false(one.includes('email.net'));
  t.deepEqual(passthroughHosts('192.0.2.1, webmail.example.net,'), [
    '192.0.2.1',
    'webmail.example.net'
  ]);
  t.deepEqual(passthroughHosts(''), []);
});
