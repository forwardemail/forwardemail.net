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

test('passes the Redis password to each server as it was set', (t) => {
  // (the characters that `openssl rand | openssl base64` puts in one)
  const password = 'ab/cd+ef==';
  for (const file of ['ansible/playbooks/templates/env', '.env.defaults']) {
    const result = spawnSync(
      process.execPath,
      [
        '-e',
        `const env = require('@ladjs/env')({ path: ${JSON.stringify(
          file
        )}, errorOnMissing: false });
        process.stdout.write(JSON.stringify(env));`
      ],
      {
        cwd: root,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, REDIS_PASSWORD: password }
      }
    );
    const passwords = Object.entries(JSON.parse(result.stdout)).filter(
      ([key]) => key.endsWith('_REDIS_PASSWORD')
    );
    t.true(passwords.length >= 3);
    for (const [key, value] of passwords)
      t.is(value, password, `${key} in ${file}`);
  }
});
