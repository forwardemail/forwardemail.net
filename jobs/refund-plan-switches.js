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
const { parentPort } = require('node:worker_threads');

// eslint-disable-next-line import/no-unassigned-import
require('#config/mongoose');

const Graceful = require('@ladjs/graceful');
const dayjs = require('dayjs-with-plugins');
const mongoose = require('mongoose');
const parseErr = require('parse-err');
const safeStringify = require('fast-safe-stringify');
const { encode } = require('html-entities');

const Payments = require('#models/payments');
const Users = require('#models/users');
const config = require('#config');
const emailHelper = require('#helpers/email');
const logger = require('#helpers/logger');
const refundPlanSwitch = require('#helpers/refund-plan-switch');
const setupMongoose = require('#helpers/setup-mongoose');

const graceful = new Graceful({
  mongooses: [mongoose],
  logger
});
let isCancelled = false;
if (parentPort)
  parentPort.once('message', (message) => {
    if (message === 'cancel') isCancelled = true;
  });

graceful.listen();

//
// A new customer who switches between the paid plans within 30 days is
// refunded what they paid for the first one (helpers/refund-plan-switch.js).
// The Billing page does that when the customer comes back to it from the
// checkout; this does it for those who did not (a closed tab, a payment
// that completed later), and for a refund that failed there.
//
(async () => {
  await setupMongoose(logger);
  try {
    // those who were charged in the last 30 days
    const ids = await Payments.distinct('user', {
      invoice_at: { $gte: dayjs().subtract(30, 'days').toDate() },
      plan: { $in: ['enhanced_protection', 'team'] },
      method: { $nin: ['free_beta_program', 'plan_conversion', 'enterprise'] }
    });

    // what was refunded, for the admins to see
    const summary = [];
    for (const id of ids) {
      if (isCancelled) break;

      const user = await Users.findOne({
        _id: id,
        plan: { $in: ['enhanced_protection', 'team'] },
        [config.userFields.isBanned]: false
      });
      if (!user) continue;
      try {
        const refunded = await refundPlanSwitch(user);
        //
        // (the customer gets the receipt of each refund from
        // jobs/payment-email.js, which BCC's the support inbox)
        //
        if (refunded.length > 0) {
          logger.info('refunded the other plan after a plan switch', {
            user: user._id,
            payments: refunded.map((payment) => payment._id)
          });
          for (const payment of refunded)
            summary.push(
              `${user.email}: ${payment.plan}, ${(
                payment.amount_refunded / 100
              ).toFixed(2)} (payment ${payment._id})`
            );
        }
      } catch (err) {
        logger.fatal(err, { user: user._id });

        await emailHelper({
          template: 'alert',
          message: {
            to: config.alertsEmail,
            subject: `A refund error occurred for ${user.email}`
          },
          locals: {
            message: `<pre><code>${encode(
              safeStringify(parseErr(err), null, 2)
            )}</code></pre>`
          }
        }).catch((err) => logger.fatal(err));
      }
    }

    if (summary.length > 0)
      await emailHelper({
        template: 'alert',
        message: {
          to: config.alertsEmail,
          subject: `Refunded the first plan of ${summary.length} payment(s) after a plan switch`
        },
        locals: {
          message: `<ul><li>${summary
            .map((line) => encode(line))
            .join('</li><li>')}</li></ul>`
        }
      });
  } catch (err) {
    await logger.error(err);
  }

  if (parentPort) parentPort.postMessage('done');
  else process.exit(0);
})().catch(async (err) => {
  // (otherwise the worker keeps running, holding its job slot, until bree
  // restarts)
  await Promise.race([logger.error(err), delay(10_000)]);
  process.exit(1);
});
