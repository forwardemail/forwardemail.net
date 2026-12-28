/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const process = require('node:process');
const { randomUUID } = require('node:crypto');

const Redis = require('ioredis-mock');
const test = require('ava');

// Replace these BEFORE anything loads the script: it would close the
// connections of this process
require.cache[require.resolve('@ladjs/graceful')] = {
  exports: class {
    listen() {}
    async stopRedisClients() {}
    async stopMongooses() {}
  }
};
// (and no mail is sent)
require.cache[require.resolve('#helpers/email')] = { async exports() {} };

const utils = require('../utils');

const config = require('#config');
const createTangerine = require('#helpers/create-tangerine');
const isValidPassword = require('#helpers/is-valid-password');
const logger = require('#helpers/logger');
const { Aliases } = require('#models');

const redisPath = require.resolve('@ladjs/redis');
const scriptPath = require.resolve('../../scripts/selfhost-provision.js');

test.before(utils.setupMongoose);
test.before(() => {
  config.isSelfHosted = true;
});
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupFactories);

// runs the script in this process and returns what it prints with `--json`
async function provision(args) {
  const { argv, exit } = process;
  const { log } = console;
  const redis = require.cache[redisPath];
  const lines = [];
  try {
    require.cache[redisPath] = { exports: Redis };
    process.argv = [...argv.slice(0, 2), '--json', ...args];
    console.log = (line) => lines.push(line);
    await new Promise((resolve) => {
      process.exit = resolve;
      delete require.cache[scriptPath];
      require(scriptPath);
    });
  } finally {
    process.argv = argv;
    process.exit = exit;
    console.log = log;
    if (redis) require.cache[redisPath] = redis;
    else delete require.cache[redisPath];
  }

  return JSON.parse(lines.pop());
}

test('running it again keeps the password of a mailbox that exists', async (t) => {
  const user = await t.context.userFactory
    .withState({ plan: 'team', [config.userFields.hasVerifiedEmail]: true })
    .create();
  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: 'team',
      resolver: createTangerine(new Redis({ keyPrefix: randomUUID() }), logger)
    })
    .create();
  const args = [
    '--email',
    user.email,
    '--domain',
    domain.name,
    '--mailbox',
    'me'
  ];
  const getTokens = async () => {
    const alias = await Aliases.findOne({ name: 'me', domain: domain._id })
      .select('+tokens.hash +tokens.salt')
      .lean();
    return alias.tokens;
  };

  const first = await provision(args);
  t.true(first.ok);
  t.true(first.mailbox.created);
  const tokens = await getTokens();
  t.is(tokens.length, 1);
  const { hash } = tokens[0];
  t.true(await isValidPassword(tokens, first.mailbox.password));

  const second = await provision(args);
  t.true(second.ok);
  t.false(second.mailbox.created);
  t.is(second.mailbox.password, null);
  const after = await getTokens();
  t.deepEqual(
    after.map((token) => token.hash),
    [hash]
  );
});
