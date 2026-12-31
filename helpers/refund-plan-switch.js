/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const dayjs = require('dayjs-with-plugins');
const pMapSeries = require('p-map-series');

const config = require('#config');
const refund = require('#helpers/refund');
const { Payments } = require('#models');

const PAID_PLANS = ['enhanced_protection', 'team'];

// what was charged and has not been refunded
// (see app/controllers/web/my-account/set-conversion-and-refund-state-helpers.js)
const CHARGED = {
  method: { $nin: ['free_beta_program', 'plan_conversion', 'enterprise'] },
  $or: [{ amount_refunded: 0 }, { amount_refunded: { $exists: false } }]
};

//
// A new customer who pays for one plan and switches to the other within 30
// days is refunded what they paid for the first one (the Billing page says
// so before they switch).
//
// The page that Stripe or PayPal returns the customer to did that, but only
// when it was the first to learn of the payment. The webhook of the payment
// usually is, and it switches the plan itself: the page then found the
// customer on the new plan already, saw no switch, and refunded nothing.
//
// So what is owed is read from the payments, whoever switched the plan:
//
// - the account is on a paid plan and has paid for it
// - its first payment ever is no more than 30 days old (a new customer)
// - it paid for the other plan before that, and was not refunded
//
// When in doubt nothing is owed: not to an account that was given credit
// for a switch already (a plan conversion), not for a payment that was
// refunded in part, and not for one made for the other plan after the last
// payment for the plan the account is on.
//
// Returns the ids of the payments to refund.
//
async function getPlanSwitchRefunds(user) {
  if (!user || !PAID_PLANS.includes(user.plan)) return [];
  if (user[config.userFields.hasDenylistRequests]) return [];
  // (an enterprise account is billed by invoice)
  if (user.is_enterprise) return [];

  const [converted, first, current] = await Promise.all([
    Payments.exists({ user: user._id, method: 'plan_conversion' }),
    Payments.findOne({ user: user._id })
      .sort({ invoice_at: 1 })
      .select('invoice_at')
      .lean()
      .exec(),
    Payments.findOne({ user: user._id, plan: user.plan, ...CHARGED })
      .sort({ invoice_at: -1 })
      .select('invoice_at')
      .lean()
      .exec()
  ]);
  if (converted || !first || !current) return [];
  if (dayjs(first.invoice_at).isBefore(dayjs().subtract(30, 'days'))) return [];

  return Payments.distinct('_id', {
    user: user._id,
    plan: { $in: PAID_PLANS.filter((plan) => plan !== user.plan) },
    invoice_at: { $lte: current.invoice_at },
    ...CHARGED
  });
}

// refunds them (in series due to PayPal API rate limitations)
// and returns the payments that were refunded
async function refundPlanSwitch(user) {
  const ids = await getPlanSwitchRefunds(user);
  const refunded = await pMapSeries(ids, refund);
  return refunded.filter(Boolean);
}

module.exports = refundPlanSwitch;
module.exports.getPlanSwitchRefunds = getPlanSwitchRefunds;
