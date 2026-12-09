/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const os = require('node:os');
const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const { parentPort } = require('node:worker_threads');

// eslint-disable-next-line import/no-unassigned-import
require('#helpers/polyfill-towellformed');
// eslint-disable-next-line import/no-unassigned-import
require('#config/mongoose');

const Graceful = require('@ladjs/graceful');
const pMap = require('p-map');
const parseErr = require('parse-err');
const mongoose = require('mongoose');
const safeStringify = require('fast-safe-stringify');
const { encode } = require('html-entities');

const syncStripePayments = require('./sync-stripe-payments');
const fraudCheck = require('./fraud-check');
const checkSubscriptionAccuracy = require('./check-subscription-accuracy');
const _ = require('#helpers/lodash');

const config = require('#config');
const emailHelper = require('#helpers/email');
const logger = require('#helpers/logger');
const setupMongoose = require('#helpers/setup-mongoose');
const { Users, Payments } = require('#models');
const stripe = require('#helpers/stripe');

const concurrency = os.cpus().length;

const graceful = new Graceful({
  mongooses: [mongoose],
  logger
});

graceful.listen();

(async () => {
  await setupMongoose(logger);

  // check for stripe fraud
  try {
    await fraudCheck();
  } catch (err) {
    await logger.error(err);
    // (an alert that cannot be sent is logged by the email helper, and does
    //  not end the run: it skipped the steps after it and exited with code 1)
    await emailHelper({
      template: 'alert',
      message: {
        to: config.alertsEmail,
        subject: 'Error with job for Stripe fraud check'
      },
      locals: {
        message: `<pre><code>${encode(
          safeStringify(parseErr(err), null, 2)
        )}</code></pre>`
      }
    }).catch(() => {});
  }

  //
  // get all stripe customers and check for
  // users with multiple active subscriptions
  // (this also syncs emails, subscription ids, and resolves duplicate subscriptions)
  // (and it also extends trial for customers that were awarded free credit)
  //
  try {
    await checkSubscriptionAccuracy();
  } catch (err) {
    await logger.error(err);
    await emailHelper({
      template: 'alert',
      message: {
        to: config.alertsEmail,
        subject: 'Error with job for Stripe checking subscription accuracy'
      },
      locals: {
        message: `<pre><code>${encode(
          safeStringify(parseErr(err), null, 2)
        )}</code></pre>`
      }
    }).catch(() => {});
  }

  //
  // we should iterate over all users with stripeSubscriptionID
  // and if the subscription is canceled or cancelled then remove it
  // or if the user is banned then remove it
  //
  try {
    const subscriptionIds = await Users.distinct(
      config.userFields.stripeSubscriptionID,
      {}
    );
    await pMap(
      // remove null values
      _.compact(subscriptionIds),
      async function (id) {
        const subscription = await stripe.subscriptions.retrieve(id);
        if (!subscription)
          throw new Error(`Stripe subscription does not exist with ID ${id}`);
        if (['canceled', 'cancelled'].includes(subscription.status)) {
          await Users.findOneAndUpdate(
            {
              [config.userFields.stripeSubscriptionID]: subscription.id
            },
            {
              $unset: {
                [config.userFields.stripeSubscriptionID]: 1
              }
            }
          );
        } else {
          const exists = await Users.findOne({
            [config.userFields.stripeSubscriptionID]: id,
            is_banned: true
          });
          if (exists) {
            // cancel subscription and delete from user
            await stripe.subscriptions.del(id);
            await Users.findOneAndUpdate(
              {
                [config.userFields.stripeSubscriptionID]: subscription.id
              },
              {
                $unset: {
                  [config.userFields.stripeSubscriptionID]: 1
                }
              }
            );
          }
        }
        // TODO: if user subscription was past due then email them
      },
      { concurrency }
    );
  } catch (err) {
    await logger.error(err);
    await emailHelper({
      template: 'alert',
      message: {
        to: config.alertsEmail,
        subject: 'Error with job for Stripe syncing of deleted subscriptions'
      },
      locals: {
        message: `<pre><code>${encode(
          safeStringify(parseErr(err), null, 2)
        )}</code></pre>`
      }
    }).catch(() => {});
  }

  //
  // we should check for duplicate stripe_payment_intent_id in payments model
  //
  try {
    // (one query: every payment intent id ever recorded was read and then
    // counted with a query of its own, every run)
    const duplicates = await Payments.aggregate([
      {
        $match: {
          stripe_payment_intent_id: { $exists: true, $nin: [null, ''] }
        }
      },
      { $group: { _id: '$stripe_payment_intent_id', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } }
    ]).allowDiskUse(true);
    for (const { _id: id } of duplicates) {
      await emailHelper({
        template: 'alert',
        message: {
          to: config.alertsEmail,
          subject: `Duplicate Stripe Payment Intent ID detected (${id})`
        },
        locals: {
          message: `Duplicate Stripe payment intent ID detected with ID ${id}`
        }
      });
    }
  } catch (err) {
    await logger.error(err);
    await emailHelper({
      template: 'alert',
      message: {
        to: config.alertsEmail,
        subject:
          'Error with job for Stripe checking of duplicate payment intent IDs'
      },
      locals: {
        message: `<pre><code>${encode(
          safeStringify(parseErr(err), null, 2)
        )}</code></pre>`
      }
    }).catch(() => {});
  }

  // set an amount of errors that causes the script to bail out completely.
  // ex... if errorTolerance = 50, and there are 50 stripe error emails sent, the stripe function will stop looping and
  // send a final email that the script needs work or that the service is down - so as to not flood inboxes with thousands of emails
  // note that the tolerance applies to each payment provider not to the entire script
  try {
    await syncStripePayments();
  } catch (err) {
    await logger.error(err);
    await emailHelper({
      template: 'alert',
      message: {
        to: config.alertsEmail,
        subject: 'Error with job for Stripe syncing of payments'
      },
      locals: {
        message: `<pre><code>${encode(
          safeStringify(parseErr(err), null, 2)
        )}</code></pre>`
      }
    }).catch(() => {});
  }

  if (parentPort) parentPort.postMessage('done');
  else process.exit(0);
})().catch(async (err) => {
  // (otherwise the worker keeps running, holding its job slot, until bree
  // restarts)
  await Promise.race([logger.error(err), delay(10_000)]);
  process.exit(1);
});
