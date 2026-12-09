/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

// eslint-disable-next-line import/no-unassigned-import
require('#helpers/polyfill-towellformed');
// eslint-disable-next-line import/no-unassigned-import
require('#config/env');

const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const os = require('node:os');
const { parentPort, workerData } = require('node:worker_threads');

// eslint-disable-next-line import/no-unassigned-import
require('#config/mongoose');

const Graceful = require('@ladjs/graceful');
const Redis = require('@ladjs/redis');
const pMap = require('p-map');
const shortID = require('mongodb-short-id');
const sharedConfig = require('@ladjs/shared-config');
const mongoose = require('mongoose');
const _ = require('#helpers/lodash');

const config = require('#config');
const email = require('#helpers/email');
const env = require('#config/env');
const logger = require('#helpers/logger');
const setupMongoose = require('#helpers/setup-mongoose');
const { Users, Domains, Aliases } = require('#models');
const { encrypt } = require('#helpers/encrypt-decrypt');

const breeSharedConfig = sharedConfig('BREE');
const client = new Redis(breeSharedConfig.redis, logger);
const concurrency = os.cpus().length;

const graceful = new Graceful({
  mongooses: [mongoose],
  redisClients: [client],
  logger
});

// (see `longRunning` in jobs/index.js)
const { longRunning, interval } = workerData?.job ?? {};
const cancelled = new AbortController();

// store boolean if the job is cancelled
let isCancelled = false;

// handle cancellation (this is a very simple example)
if (parentPort)
  parentPort.once('message', (message) => {
    //
    // TODO: once we can manipulate concurrency option to p-map
    // we could make it `Number.MAX_VALUE` here to speed cancellation up
    // <https://github.com/sindresorhus/p-map/issues/28>
    //
    if (message !== 'cancel') return;
    isCancelled = true;
    cancelled.abort();
  });

graceful.listen();

function getEmailOptions(alias, to) {
  //
  // generate a link for verification
  // (uses cipher of domain.id + '/' + to)
  //
  const fromEmail = `${alias.name}@${alias.domain.name}`;
  const options = {
    template: 'recipient-verification',
    message: {
      to
    },
    locals: {
      fromEmail,
      toEmail: to,
      link: `${config.urls.web}/v/${encrypt(
        shortID.longToShort(alias.id) + '|' + to
      )}`
    }
  };

  //
  // allow template customization if admins allowed this domain to have such
  //
  if (alias.domain.has_custom_verification) {
    // name and email
    if (
      alias.domain.custom_verification.name &&
      !alias.domain.custom_verification.email
    )
      options.message.from = `${alias.domain.custom_verification.name} <${env.EMAIL_DEFAULT_FROM_EMAIL}>`;
    else if (
      alias.domain.custom_verification.name &&
      alias.domain.custom_verification.email
    )
      options.message.from = `${alias.domain.custom_verification.name} <${alias.domain.custom_verification.email}>`;
    else if (alias.domain.custom_verification.email)
      options.message.from = alias.domain.custom_verification.email;

    // subject
    if (alias.domain.custom_verification.subject)
      options.message.subject = alias.domain.custom_verification.subject;

    //
    // html and text (with interpolation)
    // (rewrite `VERIFICATION_LINK` with `locals.link`)
    // (rewrite `FROM_EMAIL` with `fromEmail`)
    // (rewrite `TO_EMAIL` with `to`)
    //
    if (alias.domain.custom_verification.html)
      options.message.html = alias.domain.custom_verification.html
        .replace(/VERIFICATION_LINK/g, options.locals.link)
        .replace(/FROM_EMAIL/g, fromEmail)
        .replace(/TO_EMAIL/g, to);
    if (alias.domain.custom_verification.text)
      options.message.text = alias.domain.custom_verification.text
        .replace(/VERIFICATION_LINK/g, options.locals.link)
        .replace(/FROM_EMAIL/g, fromEmail)
        .replace(/TO_EMAIL/g, to);
  }

  return options;
}

async function sendEmail(alias, to) {
  try {
    logger.info('sending email', { alias, to });
    await email(getEmailOptions(alias, to));
    return to;
  } catch (err) {
    // (a recipient that unsubscribed from our emails is not sent it, but is
    //  marked pending all the same, or it is tried again every 15 seconds)
    if (err.noRecipients) return to;
    logger.error(err);
  }
}

async function mapper(alias) {
  // return early if the job was already cancelled
  if (isCancelled) return;

  try {
    if (!alias.domain || !alias.domain.id)
      throw new Error('Alias domain did not exist');

    let pendingRecipients = await pMap(
      alias.emails,
      (to) => sendEmail(alias, to),
      {
        concurrency
      }
    );

    // remove null values
    pendingRecipients = _.compact(pendingRecipients);

    // store that we sent this email
    if (pendingRecipients.length > 0)
      await Aliases.findByIdAndUpdate(alias._id, {
        $addToSet: {
          pending_recipients: {
            $each: pendingRecipients
          }
        }
      });

    return pendingRecipients;
  } catch (err) {
    logger.error(err);
  }
}

async function run() {
  try {
    //
    // find all aliases that haven't been sent verification emails yet
    // also don't send emails to users that are banned
    // and don't send emails for non-paid plans just in case
    //

    logger.info('starting recipient verification emails');

    const bannedUserIdSet = await Users.getBannedUserIdSet(client);

    //
    // read the aliases from a cursor and send a batch at a time (aliases of
    // banned users are skipped and never marked, so they are found again on
    // every run; loading the whole result each time held all of them)
    //
    // only aliases with recipients still to email look up their domain, and
    // the lookup keeps the paid domains; this runs every 15 seconds, and it
    // sent every paid domain id in an `$in` (a 5 MB command) and looked up
    // the domain of every alias with recipient verification (17K+) each time
    //
    const cursor = Aliases.aggregate([
      {
        $match: {
          has_recipient_verification: true
        }
      },
      {
        $project: {
          id: 1,
          user: 1,
          domain: 1,
          name: 1,
          emails: {
            $setDifference: [
              { $ifNull: ['$recipients', []] },
              {
                $setUnion: [
                  { $ifNull: ['$verified_recipients', []] },
                  { $ifNull: ['$pending_recipients', []] }
                ]
              }
            ]
          }
        }
      },
      {
        $match: { $expr: { $gt: [{ $size: '$emails' }, 0] } }
      },
      {
        $lookup: {
          from: Domains.collection.name,
          as: 'domain',
          let: { domain_id: '$domain' },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$_id', '$$domain_id'] },
                plan: { $in: ['enhanced_protection', 'team'] },
                has_mx_record: true,
                has_txt_record: true
              }
            },
            {
              $project: {
                id: 1,
                name: 1,
                has_custom_verification: 1,
                custom_verification: 1
              }
            }
          ]
        }
      },
      {
        $unwind: '$domain'
      }
    ])
      .option({
        maxTimeMS: 60000
      })
      .cursor({ batchSize: 100 });

    const batch = [];
    const sendBatch = async () => {
      const pendingRecipients = await pMap(batch.splice(0), mapper, {
        concurrency
      });
      const sent = pendingRecipients.flat().filter(Boolean);
      if (sent.length > 0)
        logger.info('finished recipient verification emails', {
          pendingRecipients: sent
        });
    };

    for await (const alias of cursor) {
      if (!alias.user || bannedUserIdSet.has(alias.user.toString())) continue;
      batch.push(alias);
      if (batch.length >= 100) await sendBatch();
    }

    if (batch.length > 0) await sendBatch();
  } catch (err) {
    err.isCodeBug = true;
    await logger.error(err);
  }
}

(async () => {
  await setupMongoose(logger);

  for (;;) {
    await run();
    if (!longRunning || !Number.isFinite(interval) || isCancelled) break;
    // (a cancel ends the wait, so bree stops without waiting out the interval)
    await delay(interval, undefined, { signal: cancelled.signal }).catch(
      () => {}
    );
    if (isCancelled) break;
  }

  if (parentPort) parentPort.postMessage('done');
  else process.exit(0);
})().catch(async (err) => {
  // (otherwise the worker keeps running, holding its job slot, until bree
  // restarts)
  await Promise.race([logger.error(err), delay(10_000)]);
  process.exit(1);
});
