/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// A log is stored once for what it is (its hash, see `getQueryHash` in
// `app/models/logs.js`): a duplicate costs no more than a lookup, and none
// at all in the process that stored it (see `helpers/logger.js`).
//

const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');

const pWaitFor = require('p-wait-for');
const test = require('ava');

const utils = require('../utils');

const Logs = require('#models/logs');
const logger = require('#helpers/logger');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);

// (an SMTP or MX refusal as the servers log it)
const refusal = ({ message, responseCode, to, user, level = 'error' }) => ({
  message,
  err: { name: 'Error', message, responseCode },
  meta: {
    level,
    session: {
      fingerprint: randomUUID(),
      ...(user ? { user: { id: user } } : {}),
      envelope: {
        mailFrom: { address: 'sender@sender.example' },
        rcptTo: [{ address: to }]
      }
    }
  }
});

test('one log an hour for what happened, not one for each message', (t) => {
  const hash = (options) => Logs.getQueryHash(refusal(options));
  const deferral = {
    message: 'The message was detected as spam by Spam Scanner',
    responseCode: 421,
    to: 'bob@customer.example'
  };

  // (another message, its own fingerprint, to the same domain)
  t.is(hash(deferral), hash({ ...deferral, to: 'alice@customer.example' }));
  // (to another domain, whose admins see their own)
  t.not(hash(deferral), hash({ ...deferral, to: 'bob@other.example' }));
  // (another code, message or level)
  t.not(hash(deferral), hash({ ...deferral, responseCode: 550 }));
  t.not(hash(deferral), hash({ ...deferral, message: 'Greylisted' }));
  t.not(hash(deferral), hash({ ...deferral, level: 'fatal' }));

  // (an authenticated sender's refusal is theirs: one, whoever they wrote to)
  const submission = {
    message: 'From header must be equal to noreply@sender.example',
    responseCode: 550,
    user: 'alias1'
  };
  t.is(
    hash({ ...submission, to: 'a@one.example' }),
    hash({ ...submission, to: 'b@two.example' })
  );
  t.not(
    hash({ ...submission, to: 'a@one.example' }),
    hash({ ...submission, to: 'a@one.example', user: 'alias2' })
  );

  // (in another hour, another)
  const later = refusal(deferral);
  later.created_at = new Date(Date.now() + 2 * 60 * 60 * 1000);
  t.not(hash(deferral), Logs.getQueryHash(later));
});

test.serial(
  'a duplicate is refused before the DNS and Domains lookups',
  async (t) => {
    const names = [];
    const resolver = {
      async resolveTxt(name) {
        names.push(name);
        return [];
      }
    };
    const message = `Refused ${randomUUID()}`;
    const make = (to) => {
      const log = new Logs(
        refusal({ message, responseCode: 550, to: `${to}@customer.example` })
      );
      log.resolver = resolver;
      return log;
    };

    await make('bob').save();
    t.true(names.length > 0);
    names.length = 0;

    // (another message to the domain in the hour)
    const err = await t.throwsAsync(make('alice').save());
    t.is(err.message, 'Hash is not unique.');
    t.deepEqual(names, []);
    t.is(await Logs.countDocuments({ message }), 1);
  }
);

test.serial(
  'a client sending the same refused message again and again is stored once, and saved once',
  async (t) => {
    const message = `From header must be equal to ${randomUUID()}@sender.example`;
    let saves = 0;
    const { save } = Logs.prototype;
    Logs.prototype.save = function (...args) {
      if (this.message === message) saves++;
      return save.apply(this, args);
    };

    t.teardown(() => {
      Logs.prototype.save = save;
    });

    for (let i = 0; i < 50; i++) {
      const { err, meta } = refusal({
        message,
        responseCode: 550,
        to: `user${i}@recipient${i}.example`,
        user: 'alias1'
      });
      logger.error(Object.assign(new Error(message), err), meta);
    }

    await pWaitFor(async () => (await Logs.countDocuments({ message })) === 1, {
      timeout: 10_000
    });
    await wait(500);
    t.is(await Logs.countDocuments({ message }), 1);
    t.is(saves, 1);
  }
);

test.serial(
  'at most 10 logs are saved at once, and 50 wait, while the logs database stalls',
  async (t) => {
    let calls = 0;
    let release;
    const stalled = new Promise((resolve) => {
      release = resolve;
    });
    const { save } = Logs.prototype;
    Logs.prototype.save = function () {
      calls++;
      return stalled;
    };

    try {
      const id = randomUUID();
      for (let i = 0; i < 200; i++)
        logger.error(new Error(`Stalled ${id} ${i}`), { level: 'error' });
      await wait(500);
      t.is(calls, 10);
    } finally {
      release();
    }

    // (then those waiting, and no more)
    await pWaitFor(() => calls === 60, { timeout: 5000 });
    await wait(200);
    t.is(calls, 60);
    Logs.prototype.save = save;
  }
);
