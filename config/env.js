/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

// (first, so that it is in place before anything connects anywhere; see
//  `helpers/harden-node`)
// eslint-disable-next-line import/no-unassigned-import
require('#helpers/harden-node');
// (and so that every Redis client made is covered)
// eslint-disable-next-line import/no-unassigned-import
require('#helpers/guard-redis-client');

// NOTE: DO NOT CHANGE THIS
// eslint-disable-next-line unicorn/prefer-node-protocol
const fs = require('fs');
// eslint-disable-next-line unicorn/prefer-node-protocol
const path = require('path');

const errors = require('@zone-eu/wildduck/lib/errors');

// eslint-disable-next-line n/prefer-global/process
const test = process.env.NODE_ENV === 'test';

// note that we had to specify absolute paths here bc
// otherwise tests run from the root folder wont work
let env;
try {
  env = require('@ladjs/env')({
    path: path.join(__dirname, '..', test ? '.env.test' : '.env'),
    defaults: path.join(__dirname, '..', '.env.defaults'),
    schema: path.join(__dirname, '..', '.env.schema')
  });
} catch (err) {
  // (a new clone has no .env yet: say how to make one)
  // (no optional chaining here: this file is in the browser bundle too,
  //  whose build reads older syntax only)
  if (String(err && err.message).startsWith('MISSING CONFIG VALUES'))
    err.message += ` (add them to ${
      test ? '.env.test' : '.env'
    }: see "Local settings" in README.md)`;
  throw err;
}

//
// `@ladjs/passport` reads APPLE_KEY_PATH whenever a web or API server starts
// (even with Apple sign-in off), so in tests a key that is only on one
// developer's machine (e.g. from a shared .env.test) would stop every server
// test elsewhere (push notification tests configure their own key path)
//
if (test && env.APPLE_KEY_PATH && !fs.existsSync(env.APPLE_KEY_PATH)) {
  env.APPLE_KEY_PATH = '';
  // eslint-disable-next-line n/prefer-global/process
  delete process.env.APPLE_KEY_PATH;
}

//
// NOTE: every configured secret is accepted by `helpers/api-secrets` (e.g. for
//       the restricted internal endpoints), so one strong secret is not
//       enough: a leftover weak value (such as the "secret" default) next to
//       it would stay valid; in production every non-empty secret must be at
//       least 32 bytes (empty entries are ignored the same way they are there)
//
if (env.NODE_ENV === 'production') {
  const apiSecrets = (
    Array.isArray(env.API_SECRETS)
      ? env.API_SECRETS
      : typeof env.API_SECRETS === 'string'
      ? env.API_SECRETS.split(',')
      : []
  ).filter((secret) => typeof secret === 'string' && secret);

  if (
    apiSecrets.length === 0 ||
    !apiSecrets.every(
      // eslint-disable-next-line n/prefer-global/buffer
      (secret) => Buffer.byteLength(secret) >= 32
    )
  ) {
    throw new TypeError(
      'API_SECRETS must contain only 32-byte (or longer) secrets in production'
    );
  }
}

//
// One value is read as a string and several as an array; on a string
// `includes` matches any part of it, so a connection from a forward-confirmed
// "email.net" would have been trusted with "webmail.example.net" set, and
// could then give any client IP it liked (see `helpers/on-connect.js`)
//
env.CLIENT_IP_PASSTHROUGH_HOSTS = (
  Array.isArray(env.CLIENT_IP_PASSTHROUGH_HOSTS)
    ? env.CLIENT_IP_PASSTHROUGH_HOSTS
    : String(env.CLIENT_IP_PASSTHROUGH_HOSTS || '').split(',')
)
  .map((host) => String(host).trim().toLowerCase())
  .filter(Boolean);

// always show full stack traces for debugging
Error.stackTraceLimit = Number.POSITIVE_INFINITY;

// https://github.com/zone-eu/wildduck/issues/768
// (errors is shimmed to {} in browser bundles via the package.json `browser`
// field, so guard against the missing setGelf method to avoid TypeError)
if (errors && typeof errors.setGelf === 'function')
  errors.setGelf({
    // emit(...args) {
    emit() {
      // do nothing (noop)
      // TODO: we may want to `logger.debug(...args)` here
    }
  });

module.exports = env;
