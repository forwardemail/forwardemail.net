/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const dayjs = require('dayjs-with-plugins');
const humanize = require('humanize-string');
const memoize = require('memoizee');
const ms = require('ms');
const numeral = require('numeral');
const revHash = require('rev-hash');
const titleize = require('titleize');
const _ = require('#helpers/lodash');

const config = require('#config');
const locales = require('#config/locales');
const { Users, Domains, Aliases, Payments } = require('#models');
const { encoder } = require('#helpers/encoder-decoder');

// <https://stackoverflow.com/a/44096051>
const timezone = new Intl.DateTimeFormat().resolvedOptions().timeZone;

const models = { Users, Domains };
const loadedLocales = {};

// what the MRR of a user is read from (see `getUserMRR`)
const USER_MRR_FIELDS =
  'plan is_enterprise enterprise_billing_frequency enterprise_billing_amount';

// Plan pricing in dollars per month
const PLAN_PRICES = {
  enhanced_protection: 3,
  team: 9
};

for (const locale of locales) {
  try {
    loadedLocales[locale] = require(`apexcharts/dist/locales/${locale}`);
  } catch {}
}

//
// Get MRR for a user based on their plan (or for the plan of a payment)
//
function getUserMRR(user) {
  if (typeof user === 'string') return PLAN_PRICES[user] || 0;
  // (an enterprise account is billed by invoice, see below)
  if (user.is_enterprise) return getEnterpriseUserMRR(user);
  return PLAN_PRICES[user.plan] || 0;
}

//
// Enterprise accounts are billed by invoice (see `is_enterprise` in the user
// model).  The MRR of one is what it is billed per month (an annual amount
// over 12 months), not the price of the Team plan it is on, so they are
// left out of the counts of the plans below and added on their own.
//
// (their billing has no history: a past month counts the accounts that had
// started by then, at what they are billed now)
//
function getEnterpriseUserMRR(user) {
  if (!Number.isFinite(user.enterprise_billing_amount)) return 0;
  return (
    user.enterprise_billing_amount /
    100 /
    (user.enterprise_billing_frequency === 'annual' ? 12 : 1)
  );
}

async function getEnterpriseUsers(date) {
  return Users.find({
    is_enterprise: true,
    [config.userFields.isBanned]: { $ne: true },
    [config.userFields.isRemoved]: { $ne: true },
    enterprise_start_date: { $lte: date }
  })
    .select(
      'enterprise_start_date enterprise_billing_frequency enterprise_billing_amount'
    )
    .lean()
    .exec();
}

async function getEnterpriseMRR(date) {
  const users = await getEnterpriseUsers(date);
  return Math.round(_.sumBy(users, getEnterpriseUserMRR));
}

// Dollars received from enterprise accounts in each month (the payments an
// admin recorded for them)
async function getEnterpriseRevenue() {
  const docs = await Payments.aggregate([
    { $match: { method: 'enterprise' } },
    {
      $group: {
        _id: {
          $dateToString: { format: '%Y/%m', date: '$invoice_at', timezone }
        },
        total: { $sum: '$amount' }
      }
    },
    { $sort: { _id: 1 } }
  ]);
  return docs.map((doc) => [doc._id, Math.round(doc.total / 100)]);
}

//
// MRR at a date: of the accounts on each plan at its price, plus that of
// the enterprise accounts (`isCurrent` counts every plan that has not
// expired, whenever it started)
//
async function getMRR(date, isCurrent = false) {
  const query = {
    is_enterprise: { $ne: true },
    ...(isCurrent ? {} : { [config.userFields.planSetAt]: { $lte: date } }),
    [config.userFields.planExpiresAt]: { $gte: date }
  };
  const [enhancedCount, teamCount, enterprise] = await Promise.all([
    Users.countDocuments({ plan: 'enhanced_protection', ...query }),
    Users.countDocuments({ plan: 'team', ...query }),
    getEnterpriseMRR(date)
  ]);

  return {
    enterprise,
    total:
      enhancedCount * PLAN_PRICES.enhanced_protection +
      teamCount * PLAN_PRICES.team +
      enterprise
  };
}

//
// Calculate MRR breakdown (New, Expansion, Contraction, Churn)
//
async function getMRRBreakdown(startDate, endDate) {
  const start = dayjs(startDate).startOf('day').toDate();
  const end = dayjs(endDate).endOf('day').toDate();

  // Get new customers (first payment ever) with their plan info
  // (enterprise accounts are counted by their start date below)
  const newCustomerPayments = await Payments.aggregate([
    {
      $match: {
        invoice_at: { $gte: start, $lte: end },
        method: {
          $nin: ['free_beta_program', 'plan_conversion', 'enterprise']
        }
      }
    },
    {
      $group: {
        _id: '$user',
        firstPayment: { $min: '$invoice_at' },
        totalAmount: { $sum: '$amount' },
        duration: { $first: '$duration' },
        plan: { $first: '$plan' }
      }
    },
    {
      $lookup: {
        from: 'payments',
        let: { userId: '$_id' },
        pipeline: [
          {
            $match: {
              $expr: { $eq: ['$user', '$$userId'] },
              invoice_at: { $lt: start },
              method: { $nin: ['free_beta_program', 'plan_conversion'] }
            }
          },
          { $limit: 1 }
        ],
        as: 'previousPayments'
      }
    },
    {
      $match: {
        previousPayments: { $size: 0 }
      }
    }
  ]);

  let newMRR = 0;
  for (const payment of newCustomerPayments) {
    // Use actual plan price for accurate MRR
    newMRR += getUserMRR(payment.plan);
  }

  // Get churned customers with their actual plans
  const churnedUsers = await Users.find({
    plan: { $in: ['enhanced_protection', 'team'] },
    [config.userFields.planExpiresAt]: { $gte: start, $lte: end }
  })
    .select(USER_MRR_FIELDS)
    .lean();

  // Calculate actual churn MRR based on each user's plan
  let churnMRR = 0;
  for (const user of churnedUsers) {
    churnMRR += getUserMRR(user);
  }

  // Get upgrades (users who increased their plan)
  const upgrades = await Payments.aggregate([
    {
      $match: {
        invoice_at: { $gte: start, $lte: end },
        plan: 'team',
        // (an account that became enterprise is counted below)
        method: {
          $nin: ['free_beta_program', 'plan_conversion', 'enterprise']
        }
      }
    },
    {
      $lookup: {
        from: 'payments',
        let: { userId: '$user' },
        pipeline: [
          {
            $match: {
              $expr: { $eq: ['$user', '$$userId'] },
              invoice_at: { $lt: start },
              plan: 'enhanced_protection'
            }
          },
          { $limit: 1 }
        ],
        as: 'previousEnhanced'
      }
    },
    {
      $match: {
        previousEnhanced: { $ne: [] }
      }
    }
  ]);

  // Expansion MRR from upgrades (team price - enhanced_protection price)
  let expansionMRR =
    upgrades.length * (PLAN_PRICES.team - PLAN_PRICES.enhanced_protection);

  // Get downgrades
  const downgrades = await Payments.aggregate([
    {
      $match: {
        invoice_at: { $gte: start, $lte: end },
        plan: 'enhanced_protection',
        // (an account that became enterprise is counted below)
        method: {
          $nin: ['free_beta_program', 'plan_conversion', 'enterprise']
        }
      }
    },
    {
      $lookup: {
        from: 'payments',
        let: { userId: '$user' },
        pipeline: [
          {
            $match: {
              $expr: { $eq: ['$user', '$$userId'] },
              invoice_at: { $lt: start },
              plan: 'team'
            }
          },
          { $limit: 1 }
        ],
        as: 'previousTeam'
      }
    },
    {
      $match: {
        previousTeam: { $ne: [] }
      }
    }
  ]);

  // Contraction MRR from downgrades (team price - enhanced_protection price)
  const contractionMRR =
    downgrades.length * (PLAN_PRICES.team - PLAN_PRICES.enhanced_protection);

  //
  // Enterprise accounts that started in the period: new MRR for a customer
  // that had not paid before, and expansion over the plan they paid for
  // until then for one that had
  //
  const enterpriseUsers = await getEnterpriseUsers(end);
  for (const user of enterpriseUsers) {
    if (new Date(user.enterprise_start_date).getTime() < start.getTime())
      continue;
    const mrr = getEnterpriseUserMRR(user);

    const previous = await Payments.findOne({
      user: user._id,
      invoice_at: { $lt: start },
      method: { $nin: ['free_beta_program', 'plan_conversion', 'enterprise'] }
    })
      .sort({ invoice_at: -1 })
      .select('plan')
      .lean()
      .exec();
    if (previous) expansionMRR += Math.max(0, mrr - getUserMRR(previous.plan));
    else newMRR += mrr;
  }

  // (enterprise amounts are not whole dollars per month)
  newMRR = Math.round(newMRR);
  expansionMRR = Math.round(expansionMRR);

  return {
    newMRR,
    expansionMRR,
    contractionMRR,
    churnMRR,
    netMRR: newMRR + expansionMRR - contractionMRR - churnMRR
  };
}

//
// Get current MRR based on active paying users
//
async function getCurrentMRR() {
  const { total } = await getMRR(new Date(), true);
  return total;
}

//
// Calculate churn metrics with accurate per-plan pricing
//
async function getChurnMetrics() {
  const now = dayjs();
  const thirtyDaysAgo = now.subtract(30, 'day').toDate();

  // Get churned users with their plans
  const churnedUsers = await Users.find({
    plan: { $in: ['enhanced_protection', 'team'] },
    [config.userFields.planExpiresAt]: {
      $gte: thirtyDaysAgo,
      $lte: now.toDate()
    }
  })
    .select(USER_MRR_FIELDS)
    .lean();

  // Calculate actual churned revenue based on each user's plan
  let churnedRevenue = 0;
  for (const user of churnedUsers) {
    churnedRevenue += getUserMRR(user);
  }

  // Get active users 30 days ago with their plans
  const activeUsers30DaysAgo = await Users.find({
    plan: { $in: ['enhanced_protection', 'team'] },
    [config.userFields.planSetAt]: { $lte: thirtyDaysAgo },
    [config.userFields.planExpiresAt]: { $gte: thirtyDaysAgo }
  })
    .select(USER_MRR_FIELDS)
    .lean();

  // Calculate actual MRR 30 days ago
  let previousMRR = 0;
  for (const user of activeUsers30DaysAgo) {
    previousMRR += getUserMRR(user);
  }

  // Current active paying users
  const currentActiveUsers = await Users.countDocuments({
    plan: { $in: ['enhanced_protection', 'team'] },
    [config.userFields.planExpiresAt]: { $gte: now.toDate() }
  });

  // User churn rate
  const userChurnRate =
    activeUsers30DaysAgo.length > 0
      ? (churnedUsers.length / activeUsers30DaysAgo.length) * 100
      : 0;

  // Revenue churn rate based on actual MRR
  const revenueChurnRate =
    previousMRR > 0 ? (churnedRevenue / previousMRR) * 100 : 0;

  return {
    userChurnRate: Math.round(userChurnRate * 100) / 100,
    revenueChurnRate: Math.round(revenueChurnRate * 100) / 100,
    churnedCustomers: churnedUsers.length,
    activeCustomers: currentActiveUsers
  };
}

//
// Calculate LTV (Lifetime Value)
//
async function calculateLTV() {
  // Get average revenue per user
  const totalRevenue = await Payments.aggregate([
    {
      $match: {
        method: { $nin: ['free_beta_program', 'plan_conversion'] }
      }
    },
    {
      $group: {
        _id: null,
        total: { $sum: '$amount' },
        uniqueUsers: { $addToSet: '$user' }
      }
    }
  ]);

  if (!totalRevenue[0]) {
    return 0;
  }

  const revenue = totalRevenue[0].total / 100;
  const uniqueUsers = totalRevenue[0].uniqueUsers.length;

  // Simple LTV = Total Revenue / Total Customers
  return uniqueUsers > 0 ? Math.round(revenue / uniqueUsers) : 0;
}

//
// Calculate ARPU (Average Revenue Per User)
//
async function calculateARPU() {
  const now = new Date();

  // Get current active paying users
  const activeUsers = await Users.countDocuments({
    plan: { $in: ['enhanced_protection', 'team'] },
    [config.userFields.planExpiresAt]: { $gte: now }
  });

  if (activeUsers === 0) {
    return 0;
  }

  const currentMRR = await getCurrentMRR();
  return Math.round((currentMRR / activeUsers) * 100) / 100;
}

//
// Calculate Quick Ratio
// Quick Ratio = (New MRR + Expansion MRR) / (Churned MRR + Contraction MRR)
//
async function calculateQuickRatio() {
  const now = dayjs();
  const breakdown = await getMRRBreakdown(
    now.subtract(30, 'day').toDate(),
    now.toDate()
  );

  const numerator = breakdown.newMRR + breakdown.expansionMRR;
  const denominator = breakdown.churnMRR + breakdown.contractionMRR;

  if (denominator === 0) {
    // Cap at a reasonable maximum instead of an arbitrary large number;
    // a ratio > 4 is already considered "healthy" per SaaS benchmarks.
    return numerator > 0 ? 10 : 0;
  }

  return Math.round((numerator / denominator) * 100) / 100;
}

//
// Get forecasted MRR
// Uses actual historical MRR growth rate and accounts for expected
// one-time payment renewals to produce a realistic upward forecast.
//
async function getForecastedMRR(months = 12) {
  const now = dayjs();

  // Gather historical MRR for the past 6 months to compute real growth
  const historicalMRR = [];
  for (let i = 5; i >= 0; i--) {
    const monthEnd = i === 0 ? now : now.subtract(i, 'month').endOf('month');

    const { total } = await getMRR(monthEnd.toDate());
    historicalMRR.push(total);
  }

  const currentMRR = historicalMRR[historicalMRR.length - 1];

  // Calculate actual month-over-month growth rates from historical data
  const growthRates = [];
  for (let i = 1; i < historicalMRR.length; i++) {
    if (historicalMRR[i - 1] > 0) {
      growthRates.push(
        (historicalMRR[i] - historicalMRR[i - 1]) / historicalMRR[i - 1]
      );
    }
  }

  // Use average historical growth rate (default to 2% if no data)
  const avgGrowthRate =
    growthRates.length > 0
      ? growthRates.reduce((a, b) => a + b, 0) / growthRates.length
      : 0.02;

  // Estimate monthly MRR contribution from one-time payment renewals.
  // Look at one-time payments in the past 12 months and compute the
  // average monthly MRR they represent when users renew.
  const twelveMonthsAgo = now.subtract(12, 'month').toDate();
  const oneTimePayments = await Payments.aggregate([
    {
      $match: {
        kind: 'one-time',
        invoice_at: { $gte: twelveMonthsAgo, $lte: now.toDate() },
        // (enterprise accounts are in the MRR above at what they are billed)
        method: {
          $nin: ['free_beta_program', 'plan_conversion', 'enterprise']
        }
      }
    },
    {
      $group: {
        _id: '$user',
        payments: { $sum: 1 },
        plan: { $last: '$plan' },
        avgDuration: { $avg: '$duration' }
      }
    }
  ]);

  // For each one-time payer, estimate their monthly MRR contribution
  // based on their plan price and how often they renew.
  let oneTimeMonthlyMRR = 0;
  for (const payer of oneTimePayments) {
    const planPrice = getUserMRR(payer.plan);
    // Average duration in months (use 30 days as base)
    const durationMonths = payer.avgDuration / ms('30d');
    if (durationMonths > 0) {
      // A user paying every N months contributes planPrice each N months
      // so their monthly contribution is planPrice (they are active for
      // the duration they paid for). We count them as contributing their
      // plan price since they keep the service active.
      oneTimeMonthlyMRR += planPrice;
    }
  }

  // Fraction of current MRR attributable to expected one-time renewals
  // gives us a renewal boost that prevents the forecast from declining
  // when one-time payment durations expire.
  const oneTimeRenewalBoost =
    currentMRR > 0 ? oneTimeMonthlyMRR / currentMRR : 0;

  // Net growth rate combines actual organic growth with the expectation
  // that one-time payers will keep renewing (dampened by a conservative
  // 80% renewal probability).
  const oneTimeRenewalRate = oneTimeRenewalBoost * 0.8;

  // Use the higher of actual growth or a floor that accounts for
  // one-time renewal expectations, ensuring the forecast doesn't
  // decline when the business is healthy.
  const effectiveGrowthRate = Math.max(
    avgGrowthRate,
    oneTimeRenewalRate > 0 ? oneTimeRenewalRate * 0.01 : 0
  );

  // Ensure the net growth rate is at least 0 when we have one-time
  // payers who are expected to renew (prevents downward forecasts)
  const netGrowthRate =
    oneTimePayments.length > 0
      ? Math.max(effectiveGrowthRate, 0)
      : effectiveGrowthRate;

  const forecast = [];
  let projectedMRR = currentMRR;

  for (let i = 1; i <= months; i++) {
    const date = now.add(i, 'month').format('YYYY/MM');
    projectedMRR *= 1 + netGrowthRate;
    forecast.push([date, Math.round(projectedMRR)]);
  }

  return {
    currentMRR,
    forecastedMRR: Math.round(projectedMRR),
    forecast
  };
}

//
// Get reactivations count
//
async function getReactivations() {
  const now = dayjs();
  const thirtyDaysAgo = now.subtract(30, 'day').toDate();

  // Users who had expired plans but made a new payment
  const reactivations = await Payments.aggregate([
    {
      $match: {
        invoice_at: { $gte: thirtyDaysAgo },
        method: { $nin: ['free_beta_program', 'plan_conversion'] }
      }
    },
    {
      $lookup: {
        from: 'users',
        localField: 'user',
        foreignField: '_id',
        // (not the PDF of an enterprise account, see `enterprise_agreement` in
        // the user model: it is large and never needed here)
        pipeline: [{ $project: { 'enterprise_agreement.data': 0 } }],
        as: 'userInfo'
      }
    },
    { $unwind: '$userInfo' },
    {
      $lookup: {
        from: 'payments',
        let: { userId: '$user', currentInvoice: '$invoice_at' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ['$user', '$$userId'] },
                  { $lt: ['$invoice_at', '$$currentInvoice'] }
                ]
              }
            }
          },
          { $sort: { invoice_at: -1 } },
          { $limit: 1 }
        ],
        as: 'lastPayment'
      }
    },
    {
      $match: {
        lastPayment: { $ne: [] }
      }
    },
    {
      $addFields: {
        daysSinceLastPayment: {
          $divide: [
            {
              $subtract: [
                '$invoice_at',
                { $arrayElemAt: ['$lastPayment.invoice_at', 0] }
              ]
            },
            1000 * 60 * 60 * 24
          ]
        }
      }
    },
    {
      $match: {
        daysSinceLastPayment: { $gt: 60 } // Gap of more than 60 days = reactivation
      }
    },
    {
      $count: 'total'
    }
  ]);

  return reactivations[0]?.total || 0;
}

//
// Get new customers in period
//
async function getNewCustomers(days = 30) {
  const now = dayjs();
  const startDate = now.subtract(days, 'day').toDate();

  return Users.countDocuments({
    plan: { $in: ['enhanced_protection', 'team'] },
    [config.userFields.planSetAt]: { $gte: startDate }
  });
}

//
// Get upgrades and downgrades count
//
async function getUpgradesDowngrades(days = 30) {
  const now = dayjs();
  const startDate = now.subtract(days, 'day').toDate();

  // Upgrades: users who paid for 'team' in this period but previously
  // had an 'enhanced_protection' payment (indicating plan upgrade)
  const upgrades = await Payments.aggregate([
    {
      $match: {
        invoice_at: { $gte: startDate, $lte: now.toDate() },
        plan: 'team',
        method: { $nin: ['free_beta_program', 'plan_conversion'] }
      }
    },
    {
      $lookup: {
        from: 'payments',
        let: { userId: '$user' },
        pipeline: [
          {
            $match: {
              $expr: { $eq: ['$user', '$$userId'] },
              invoice_at: { $lt: startDate },
              plan: 'enhanced_protection'
            }
          },
          { $limit: 1 }
        ],
        as: 'previousEnhanced'
      }
    },
    {
      $match: {
        previousEnhanced: { $ne: [] }
      }
    },
    { $group: { _id: '$user' } },
    { $count: 'total' }
  ]);

  // Downgrades: users who paid for 'enhanced_protection' in this period
  // but previously had a 'team' payment (indicating plan downgrade)
  const downgrades = await Payments.aggregate([
    {
      $match: {
        invoice_at: { $gte: startDate, $lte: now.toDate() },
        plan: 'enhanced_protection',
        method: { $nin: ['free_beta_program', 'plan_conversion'] }
      }
    },
    {
      $lookup: {
        from: 'payments',
        let: { userId: '$user' },
        pipeline: [
          {
            $match: {
              $expr: { $eq: ['$user', '$$userId'] },
              invoice_at: { $lt: startDate },
              plan: 'team'
            }
          },
          { $limit: 1 }
        ],
        as: 'previousTeam'
      }
    },
    {
      $match: {
        previousTeam: { $ne: [] }
      }
    },
    { $group: { _id: '$user' } },
    { $count: 'total' }
  ]);

  return {
    upgrades: upgrades[0]?.total || 0,
    downgrades: downgrades[0]?.total || 0
  };
}

//
// Get refunds total
//
async function getRefunds(days = 30) {
  const now = dayjs();
  const startDate = now.subtract(days, 'day').toDate();

  const refunds = await Payments.aggregate([
    {
      $match: {
        amount_refunded: { $gt: 0 },
        method: { $nin: ['free_beta_program', 'plan_conversion'] },
        // Use refunded_at (preferred) or refund_receipt_sent_at (legacy fallback)
        // to determine when the refund actually occurred.
        // NOTE: updated_at was previously used here but it gets bumped by sync
        // jobs on every run, causing all historical refunds to be recounted.
        $or: [
          { refunded_at: { $gte: startDate } },
          {
            refunded_at: { $exists: false },
            refund_receipt_sent_at: { $gte: startDate }
          }
        ]
      }
    },
    {
      $group: {
        _id: null,
        total: { $sum: '$amount_refunded' },
        count: { $sum: 1 }
      }
    }
  ]);

  return {
    amount: refunds[0]?.total || 0,
    count: refunds[0]?.count || 0
  };
}

//
// Get Net Revenue Retention
//
async function getNetRevenueRetention() {
  const now = dayjs();
  const breakdown = await getMRRBreakdown(
    now.subtract(30, 'day').toDate(),
    now.toDate()
  );

  const currentMRR = await getCurrentMRR();
  const previousMRR = currentMRR - breakdown.netMRR;

  if (previousMRR === 0) {
    return 100;
  }

  // NRR = (Current MRR from existing customers) / (Previous MRR) * 100
  const existingCustomerMRR = currentMRR - breakdown.newMRR;
  return Math.round((existingCustomerMRR / previousMRR) * 100);
}

async function getGrowthChart() {
  const now = dayjs();
  const docs = await Users.aggregate([
    {
      $match: {
        plan: { $in: ['enhanced_protection', 'team'] },
        created_at: {
          $gte: now.subtract(11, 'month').startOf('month').toDate(),
          $lte: now.toDate()
        }
      }
    },
    {
      $group: {
        _id: {
          $dateToString: {
            format: '%Y/%m',
            date: '$created_at',
            timezone
          }
        },
        total: { $sum: 1 }
      }
    },
    {
      $sort: {
        _id: 1
      }
    }
  ]);

  const series = [
    {
      name: 'New Paying Customers',
      data: docs.map((doc) => [doc._id, doc.total])
    }
  ];

  return {
    series,
    chart: {
      type: 'area'
    },
    dataLabels: {
      enabled: true
    },
    xaxis: {
      type: 'datetime'
    },
    tooltip: {
      x: {
        format: 'y/M'
      }
    }
  };
}

async function getDeliverabilityChart(ctx) {
  const series = [];
  // Iterate over past 7 days (starting from oldest)
  // mail_accepted:2023-01-27
  // mail_rejected:2023-01-27
  // mail_error:2023-01-27
  if (ctx.client) {
    const dates = [];
    for (let i = 0; i < 7; i++) {
      dates.unshift(
        dayjs().subtract(1, 'day').subtract(i, 'days').format('YYYY-MM-DD')
      );
    }

    await Promise.all(
      [
        'mail_accepted',
        'mail_rejected',
        'bounce_prevented_restricted',
        'bounce_sent',
        'backscatter_prevented',
        'denylist_prevented'
      ].map(async (name) => {
        const results = await ctx.client.mget(
          dates.map((date) => `${name}:${date}`)
        );
        const data = [];
        for (const [i, date] of dates.entries()) {
          // Use slash format so browser parses as local time, not UTC
          data.push([
            date.replace(/-/g, '/'),
            results[i] ? Number.parseInt(results[i], 10) : 0
          ]);
        }

        series.push({
          name: titleize(humanize(name)),
          data
        });
      })
    );
  }

  return {
    series,
    chart: {
      type: 'area'
    },
    dataLabels: {
      enabled: true
    },
    xaxis: {
      type: 'datetime'
    },
    tooltip: {
      x: {
        format: 'y/M/d'
      }
    }
  };
}

//
// Get MRR chart with historical data
//
async function getMRRChart() {
  const now = dayjs();
  const data = [];
  const enterprise = [];

  // Get MRR for each of the past 12 months
  for (let i = 11; i >= 0; i--) {
    const monthEnd = i === 0 ? now : now.subtract(i, 'month').endOf('month');
    const dateString = monthEnd.format('YYYY/MM');

    // MRR at end of month (the first of the current month is `now`)

    const mrr = await getMRR(monthEnd.toDate());
    data.push([dateString, mrr.total]);
    enterprise.push([dateString, mrr.enterprise]);
  }

  return {
    // (the total first: the ARR, forecast and growth figures read it)
    series: [
      {
        name: 'MRR',
        data
      },
      {
        name: 'Enterprise',
        data: enterprise
      }
    ],
    chart: {
      type: 'area'
    },
    dataLabels: {
      enabled: true,
      formatter: (value) => `$${numeral(value).format('0,0')}`
    },
    xaxis: {
      type: 'datetime'
    },
    yaxis: {
      labels: {
        formatter: (value) => `$${numeral(value).format('0,0')}`
      }
    },
    tooltip: {
      x: {
        format: 'y/M'
      },
      y: {
        formatter: (value) => `$${numeral(value).format('0,0')}`
      }
    },
    colors: ['#20C1ED', '#6f42c1']
  };
}

//
// Get ARR chart
//
async function getARRChart() {
  const mrrChart = await getMRRChart();

  return {
    ...mrrChart,
    series: [
      {
        name: 'ARR',
        data: mrrChart.series[0].data.map(([date, mrr]) => [date, mrr * 12])
      },
      {
        name: 'Enterprise',
        data: mrrChart.series[1].data.map(([date, mrr]) => [date, mrr * 12])
      }
    ],
    colors: ['#8CC63F', '#6f42c1']
  };
}

//
// Get churn chart with accurate per-plan calculations
//
async function getChurnChart() {
  const now = dayjs();
  const userChurnData = [];
  const revenueChurnData = [];

  for (let i = 11; i >= 0; i--) {
    const monthStart = now.subtract(i, 'month').startOf('month');
    const monthEnd = i === 0 ? now : now.subtract(i, 'month').endOf('month');
    const dateString = monthStart.format('YYYY/MM');

    // Churned users in this month with their plans
    const churnedUsers = await Users.find({
      plan: { $in: ['enhanced_protection', 'team'] },
      [config.userFields.planExpiresAt]: {
        $gte: monthStart.toDate(),
        $lte: monthEnd.toDate()
      }
    })
      .select(USER_MRR_FIELDS)
      .lean();

    // Calculate churned MRR
    let churnedMRR = 0;
    for (const user of churnedUsers) {
      churnedMRR += getUserMRR(user);
    }

    // Active users at start of month with their plans
    const activeAtStart = await Users.find({
      plan: { $in: ['enhanced_protection', 'team'] },
      [config.userFields.planSetAt]: { $lte: monthStart.toDate() },
      [config.userFields.planExpiresAt]: { $gte: monthStart.toDate() }
    })
      .select(USER_MRR_FIELDS)
      .lean();

    // Calculate starting MRR
    let startMRR = 0;
    for (const user of activeAtStart) {
      startMRR += getUserMRR(user);
    }

    const userChurnRate =
      activeAtStart.length > 0
        ? (churnedUsers.length / activeAtStart.length) * 100
        : 0;
    const revenueChurnRate = startMRR > 0 ? (churnedMRR / startMRR) * 100 : 0;

    userChurnData.push([dateString, Math.round(userChurnRate * 100) / 100]);
    revenueChurnData.push([
      dateString,
      Math.round(revenueChurnRate * 100) / 100
    ]);
  }

  return {
    series: [
      { name: 'User Churn %', data: userChurnData },
      { name: 'Revenue Churn %', data: revenueChurnData }
    ],
    chart: {
      type: 'line'
    },
    dataLabels: {
      enabled: true,
      formatter: (value) => `${value}%`
    },
    xaxis: {
      type: 'datetime'
    },
    yaxis: {
      labels: {
        formatter: (value) => `${value}%`
      }
    },
    tooltip: {
      x: {
        format: 'y/M'
      },
      y: {
        formatter: (value) => `${value}%`
      }
    },
    colors: ['#FF6B6B', '#FFA94D']
  };
}

//
// Get forecast chart
//
async function getForecastChart() {
  const forecast = await getForecastedMRR(12);
  const mrrChart = await getMRRChart();

  return {
    series: [
      {
        name: 'Historical MRR',
        data: mrrChart.series[0].data
      },
      {
        name: 'Forecasted MRR',
        data: forecast.forecast
      }
    ],
    chart: {
      type: 'line'
    },
    stroke: {
      dashArray: [0, 5]
    },
    dataLabels: {
      enabled: false
    },
    xaxis: {
      type: 'datetime'
    },
    yaxis: {
      labels: {
        formatter: (value) => `$${numeral(value).format('0,0')}`
      }
    },
    tooltip: {
      x: {
        format: 'y/M'
      },
      y: {
        formatter: (value) => `$${numeral(value).format('0,0')}`
      }
    },
    colors: ['#20C1ED', '#8CC63F']
  };
}

//
// Get Quick Ratio chart
//
async function getQuickRatioChart() {
  const now = dayjs();
  const data = [];

  for (let i = 11; i >= 0; i--) {
    const monthStart = now.subtract(i, 'month').startOf('month');
    const monthEnd = i === 0 ? now : now.subtract(i, 'month').endOf('month');
    const dateString = monthStart.format('YYYY/MM');

    const breakdown = await getMRRBreakdown(
      monthStart.toDate(),
      monthEnd.toDate()
    );
    const numerator = breakdown.newMRR + breakdown.expansionMRR;
    const denominator = breakdown.churnMRR + breakdown.contractionMRR;
    const quickRatio =
      denominator > 0 ? numerator / denominator : numerator > 0 ? 10 : 0;

    data.push([dateString, Math.round(quickRatio * 100) / 100]);
  }

  return {
    series: [
      {
        name: 'Quick Ratio',
        data
      }
    ],
    chart: {
      type: 'bar'
    },
    dataLabels: {
      enabled: true
    },
    xaxis: {
      type: 'datetime'
    },
    yaxis: {
      min: 0,
      max: 5
    },
    tooltip: {
      x: {
        format: 'y/M'
      }
    },
    colors: ['#9B59B6'],
    annotations: {
      yaxis: [
        {
          y: 4,
          borderColor: '#00E396',
          label: {
            text: 'Healthy (>4)',
            style: {
              color: '#fff',
              background: '#00E396'
            }
          }
        }
      ]
    }
  };
}

//
// Get LTV chart
//
async function getLTVChart() {
  const now = dayjs();
  const data = [];

  // Calculate LTV trend over past 12 months
  for (let i = 11; i >= 0; i--) {
    const monthEnd = i === 0 ? now : now.subtract(i, 'month').endOf('month');
    const dateString = monthEnd.format('YYYY/MM');

    // Get total revenue up to this point
    const totalRevenue = await Payments.aggregate([
      {
        $match: {
          invoice_at: { $lte: monthEnd.toDate() },
          method: { $nin: ['free_beta_program', 'plan_conversion'] }
        }
      },
      {
        $group: {
          _id: null,
          total: { $sum: '$amount' },
          uniqueUsers: { $addToSet: '$user' }
        }
      }
    ]);

    const revenue = (totalRevenue[0]?.total || 0) / 100;
    const users = totalRevenue[0]?.uniqueUsers?.length || 1;
    const ltv = Math.round(revenue / users);

    data.push([dateString, ltv]);
  }

  return {
    series: [
      {
        name: 'LTV',
        data
      }
    ],
    chart: {
      type: 'area'
    },
    dataLabels: {
      enabled: true,
      formatter: (value) => `$${numeral(value).format('0,0')}`
    },
    xaxis: {
      type: 'datetime'
    },
    yaxis: {
      labels: {
        formatter: (value) => `$${numeral(value).format('0,0')}`
      }
    },
    tooltip: {
      x: {
        format: 'y/M'
      },
      y: {
        formatter: (value) => `$${numeral(value).format('0,0')}`
      }
    },
    colors: ['#E74C3C']
  };
}

//
// Get ARPU chart
//
async function getARPUChart() {
  const now = dayjs();
  const data = [];

  for (let i = 11; i >= 0; i--) {
    const monthEnd = i === 0 ? now : now.subtract(i, 'month').endOf('month');
    const dateString = monthEnd.format('YYYY/MM');

    // Get active users at end of month
    const activeUsers = await Users.countDocuments({
      plan: { $in: ['enhanced_protection', 'team'] },
      [config.userFields.planSetAt]: { $lte: monthEnd.toDate() },
      [config.userFields.planExpiresAt]: { $gte: monthEnd.toDate() }
    });

    // Get MRR at end of month

    const { total: mrr } = await getMRR(monthEnd.toDate());
    const arpu = activeUsers > 0 ? mrr / activeUsers : 0;

    data.push([dateString, Math.round(arpu * 100) / 100]);
  }

  return {
    series: [
      {
        name: 'ARPU',
        data
      }
    ],
    chart: {
      type: 'line'
    },
    dataLabels: {
      enabled: true,
      formatter: (value) => `$${value}`
    },
    xaxis: {
      type: 'datetime'
    },
    yaxis: {
      labels: {
        formatter: (value) => `$${value}`
      }
    },
    tooltip: {
      x: {
        format: 'y/M'
      },
      y: {
        formatter: (value) => `$${value}`
      }
    },
    colors: ['#3498DB']
  };
}

//
// Get Net Revenue Retention chart
//
async function getNRRChart() {
  const now = dayjs();
  const data = [];

  for (let i = 11; i >= 0; i--) {
    const monthStart = now.subtract(i, 'month').startOf('month');
    const monthEnd = i === 0 ? now : now.subtract(i, 'month').endOf('month');
    const dateString = monthStart.format('YYYY/MM');

    // Simplified NRR calculation
    const breakdown = await getMRRBreakdown(
      monthStart.toDate(),
      monthEnd.toDate()
    );

    // Get MRR at start of month

    const { total: startMRR } = await getMRR(monthStart.toDate());
    const endMRR =
      startMRR +
      breakdown.expansionMRR -
      breakdown.contractionMRR -
      breakdown.churnMRR;
    const nrr = startMRR > 0 ? (endMRR / startMRR) * 100 : 100;

    data.push([dateString, Math.round(nrr)]);
  }

  return {
    series: [
      {
        name: 'Net Revenue Retention %',
        data
      }
    ],
    chart: {
      type: 'bar'
    },
    dataLabels: {
      enabled: true,
      formatter: (value) => `${value}%`
    },
    xaxis: {
      type: 'datetime'
    },
    yaxis: {
      min: 0,
      max: 150,
      labels: {
        formatter: (value) => `${value}%`
      }
    },
    tooltip: {
      x: {
        format: 'y/M'
      },
      y: {
        formatter: (value) => `${value}%`
      }
    },
    colors: ['#27AE60'],
    annotations: {
      yaxis: [
        {
          y: 100,
          borderColor: '#E74C3C',
          label: {
            text: 'Break-even',
            style: {
              color: '#fff',
              background: '#E74C3C'
            }
          }
        }
      ]
    }
  };
}

async function getBody(ctx) {
  const bannedUserIds = await Users.distinct('_id', {
    [config.userFields.isBanned]: true
  });

  // Get all SaaS metrics
  const [
    totalUsers,
    totalDomains,
    totalAliases,
    totalSubscriptions,
    currentMRR,
    churnMetrics,
    ltv,
    arpu,
    quickRatio,
    nrr,
    newCustomers,
    upgradesDowngrades,
    refunds,
    reactivations,
    oneTimeRevenueChart,
    subscriptionRevenueChart,
    revenueChart,
    growthChart,
    deliverabilityChart,
    lineChart,
    pieChart,
    localeChart,
    mrrChart,
    arrayChart,
    churnChart,
    forecastChart,
    quickRatioChart,
    ltvChart,
    arpuChart,
    nrrChart,
    enterpriseUsers
  ] = await Promise.all([
    Users.countDocuments({ [config.userFields.hasVerifiedEmail]: true }),
    Domains.countDocuments({
      'members.user': { $nin: bannedUserIds },
      has_mx_record: true
    }),
    Aliases.estimatedDocumentCount(),
    Users.countDocuments({
      $or: [
        { [config.userFields.stripeSubscriptionID]: { $exists: true } },
        { [config.userFields.paypalSubscriptionID]: { $exists: true } }
      ]
    }),
    getCurrentMRR(),
    getChurnMetrics(),
    calculateLTV(),
    calculateARPU(),
    calculateQuickRatio(),
    getNetRevenueRetention(),
    getNewCustomers(30),
    getUpgradesDowngrades(30),
    getRefunds(30),
    getReactivations(),
    (async () => {
      // (payments of enterprise accounts are one-time payments: they are in
      // the total, and on a line of their own)
      const enterprise = await getEnterpriseRevenue();
      const docs = await Payments.aggregate([
        {
          $match: {
            kind: 'one-time',
            method: { $nin: ['free_beta_program', 'plan_conversion'] }
          }
        },
        {
          $group: {
            _id: {
              $dateToString: { format: '%Y/%m', date: '$invoice_at', timezone }
            },
            total: { $sum: '$amount' }
          }
        },
        {
          $sort: {
            _id: 1
          }
        }
      ]);
      const series = [
        {
          name: 'Total',
          data: docs.map((doc) => [doc._id, Math.round(doc.total / 100)])
        },
        {
          name: 'Enterprise',
          data: enterprise
        }
      ];
      return {
        series,
        chart: {
          type: 'area'
        },
        dataLabels: {
          enabled: true
        },
        stroke: {
          curve: 'smooth'
        },
        xaxis: {
          type: 'datetime'
        },
        tooltip: {
          x: {
            format: 'y/M'
          }
        },
        colors: ['#20C1ED', '#6f42c1']
      };
    })(),
    (async () => {
      const docs = await Payments.aggregate([
        {
          $match: {
            kind: 'subscription',
            method: { $nin: ['free_beta_program', 'plan_conversion'] }
          }
        },
        {
          $group: {
            _id: {
              $dateToString: { format: '%Y/%m', date: '$invoice_at', timezone }
            },
            total: { $sum: '$amount' }
          }
        },
        {
          $sort: {
            _id: 1
          }
        }
      ]);
      const series = [
        {
          name: 'Total',
          data: docs.map((doc) => [doc._id, Math.round(doc.total / 100)])
        }
      ];
      return {
        series,
        chart: {
          type: 'area'
        },
        dataLabels: {
          enabled: true
        },
        stroke: {
          curve: 'smooth'
        },
        xaxis: {
          type: 'datetime'
        },
        tooltip: {
          x: {
            format: 'y/M'
          }
        },
        colors: ['#20C1ED']
      };
    })(),
    (async () => {
      // Revenue chart (payments over time grouped by invoice_at)
      const [docs, stripe, paypal, enterprise] = await Promise.all([
        Payments.aggregate([
          {
            $match: {
              method: {
                $nin: ['free_beta_program', 'plan_conversion']
              }
            }
          },
          {
            $group: {
              _id: {
                $dateToString: {
                  format: '%Y/%m',
                  date: '$invoice_at',
                  timezone
                }
              },
              total: { $sum: '$amount' }
            }
          },
          {
            $sort: {
              _id: 1
            }
          }
        ]),
        // Stripe
        Payments.aggregate([
          {
            $match: {
              method: {
                $nin: [
                  'unknown',
                  'paypal',
                  'free_beta_program',
                  'plan_conversion',
                  'enterprise'
                ]
              }
            }
          },
          {
            $group: {
              _id: {
                $dateToString: {
                  format: '%Y/%m',
                  date: '$invoice_at',
                  timezone
                }
              },
              total: { $sum: '$amount' }
            }
          },
          {
            $sort: {
              _id: 1
            }
          }
        ]),
        // Paypal
        Payments.aggregate([
          {
            $match: {
              method: 'paypal'
            }
          },
          {
            $group: {
              _id: {
                $dateToString: {
                  format: '%Y/%m',
                  date: '$invoice_at',
                  timezone
                }
              },
              total: { $sum: '$amount' }
            }
          },
          {
            $sort: {
              _id: 1
            }
          }
        ]),
        // Enterprise (billed by invoice)
        getEnterpriseRevenue()
      ]);

      const series = [
        {
          name: 'Total',
          data: docs.map((doc) => [doc._id, Math.round(doc.total / 100)])
        },
        {
          name: 'Stripe',
          data: stripe.map((doc) => [doc._id, Math.round(doc.total / 100)])
        },
        {
          name: 'PayPal',
          data: paypal.map((doc) => [doc._id, Math.round(doc.total / 100)])
        },
        {
          name: 'Enterprise',
          data: enterprise
        }
      ];

      return {
        series,
        chart: {
          type: 'area'
        },
        dataLabels: {
          enabled: true
        },
        stroke: {
          curve: 'smooth'
        },
        xaxis: {
          type: 'datetime'
        },
        tooltip: {
          x: {
            format: 'y/M'
          }
        },
        colors: ['#20C1ED', '#269C32', '#ffc107', '#6f42c1']
      };
    })(),
    // Growth chart
    getGrowthChart(),
    // Deliverability chart
    getDeliverabilityChart(ctx),
    // Line chart
    (async () => {
      const series = [];
      await Promise.all(
        Object.keys(models).map(async (name) => {
          const docs = await models[name].aggregate([
            {
              $match: {
                ...(name === 'Users'
                  ? {
                      [config.userFields.hasVerifiedEmail]: true,
                      [config.userFields.isBanned]: false
                    }
                  : name === 'Domains'
                  ? { 'members.user': { $nin: bannedUserIds } }
                  : {})
              }
            },
            {
              $group: {
                _id: {
                  $dateToString: {
                    format: '%Y/%m',
                    date: '$created_at',
                    timezone
                  }
                },
                count: { $sum: 1 }
              }
            },
            {
              $sort: {
                _id: 1
              }
            }
          ]);

          series.push({
            name,
            data: docs.map((doc) => [doc._id, Math.round(doc.count)])
          });
        })
      );

      return {
        series,
        chart: {
          type: 'area'
        },
        dataLabels: {
          enabled: true
        },
        stroke: {
          curve: 'smooth'
        },
        xaxis: {
          type: 'datetime'
        },
        tooltip: {
          x: {
            format: 'y/M'
          }
        },
        colors: ['#20C1ED', '#269C32', '#ffc107']
      };
    })(),
    // Pie chart
    (async () => {
      const [free, enhancedProtection, team] = await Promise.all([
        Domains.countDocuments({
          plan: 'free',
          has_mx_record: true,
          'members.user': { $nin: bannedUserIds }
        }),
        Domains.countDocuments({
          plan: 'enhanced_protection',
          has_mx_record: true,
          'members.user': { $nin: bannedUserIds }
        }),
        Domains.countDocuments({
          plan: 'team',
          has_mx_record: true,
          'members.user': { $nin: bannedUserIds }
        })
      ]);
      return {
        series: [free, enhancedProtection, team],
        labels: ['Free', 'Enhanced Protection', 'Team'],
        chart: {
          type: 'pie'
        },
        legend: {
          position: 'bottom'
        },
        colors: ['#20C1ED', '#8CC63F', '#ffc107']
      };
    })(),
    // Locale chart
    (async () => {
      const labels = await Users.distinct(config.lastLocaleField, {
        [config.userFields.hasVerifiedEmail]: true,
        [config.userFields.isBanned]: false,
        plan: { $in: ['enhanced_protection', 'team'] }
      });
      const series = await Promise.all(
        labels.map((label) =>
          Users.countDocuments({
            [config.lastLocaleField]: label,
            [config.userFields.hasVerifiedEmail]: true,
            [config.userFields.isBanned]: false,
            plan: { $in: ['enhanced_protection', 'team'] }
          })
        )
      );
      return {
        series,
        labels,
        chart: { type: 'pie' },
        legend: { position: 'bottom' }
      };
    })(),
    // New SaaS metrics charts
    getMRRChart(),
    getARRChart(),
    getChurnChart(),
    getForecastChart(),
    getQuickRatioChart(),
    getLTVChart(),
    getARPUChart(),
    getNRRChart(),
    getEnterpriseUsers(new Date())
  ]);

  // (of the MRR above)
  const enterpriseMRR = Math.round(
    _.sumBy(enterpriseUsers, getEnterpriseUserMRR)
  );

  // Calculate ARR
  const array = currentMRR * 12;

  // Calculate MRR growth rate (compare to previous month)
  const previousMonthMRR =
    mrrChart.series[0].data.length >= 2
      ? mrrChart.series[0].data[mrrChart.series[0].data.length - 2][1]
      : currentMRR;
  const mrrGrowthRate =
    previousMonthMRR > 0
      ? ((currentMRR - previousMonthMRR) / previousMonthMRR) * 100
      : 0;

  // Localize line chart
  if (lineChart) {
    lineChart.series = lineChart.series.map((s) => ({
      ...s,
      name: ctx.translate(s.name.toUpperCase())
    }));
  }

  const options = {
    dataLabels: {
      enabled: true
    },
    chart: {
      height: 300,
      toolbar: {
        show: true
      },
      zoom: {
        enabled: true
      }
    }
  };

  if (loadedLocales[ctx.locale]) {
    options.chart.defaultLocale = ctx.locale;
    options.chart.locales = [loadedLocales[ctx.locale]];
  }

  const body = {
    metrics: [
      // Original metrics
      {
        selector: '#metrics-total-users',
        value: totalUsers ? numeral(totalUsers).format('0,0') : '-'
      },
      {
        selector: '#metrics-total-domains',
        value: totalDomains ? numeral(totalDomains).format('0,0') : '-'
      },
      {
        selector: '#metrics-total-aliases',
        value: totalAliases ? numeral(totalAliases).format('0,0') : '-'
      },
      {
        selector: '#metrics-total-subscriptions',
        value: totalSubscriptions
          ? numeral(totalSubscriptions).format('0,0')
          : '-'
      },
      {
        selector: '#metrics-platform-subscriptions',
        value: totalSubscriptions
          ? numeral(totalSubscriptions).format('0,0')
          : '-'
      },
      // New SaaS metrics
      {
        selector: '#metrics-mrr',
        value: currentMRR ? numeral(currentMRR).format('$0,0') : '-'
      },
      {
        selector: '#metrics-enterprise-mrr',
        value: enterpriseMRR ? numeral(enterpriseMRR).format('$0,0') : '-'
      },
      {
        selector: '#metrics-enterprise-arr',
        value: enterpriseMRR ? numeral(enterpriseMRR * 12).format('$0,0') : '-'
      },
      {
        selector: '#metrics-enterprise-customers',
        value:
          enterpriseUsers.length > 0
            ? numeral(enterpriseUsers.length).format('0,0')
            : '-'
      },
      {
        selector: '#metrics-arr',
        value: array ? numeral(array).format('$0,0') : '-'
      },
      {
        selector: '#metrics-mrr-growth',
        value: mrrGrowthRate ? `${numeral(mrrGrowthRate).format('0.0')}%` : '-'
      },
      {
        selector: '#metrics-user-churn',
        value: churnMetrics.userChurnRate
          ? `${numeral(churnMetrics.userChurnRate).format('0.00')}%`
          : '-'
      },
      {
        selector: '#metrics-revenue-churn',
        value: churnMetrics.revenueChurnRate
          ? `${numeral(churnMetrics.revenueChurnRate).format('0.00')}%`
          : '-'
      },
      {
        selector: '#metrics-ltv',
        value: ltv ? numeral(ltv).format('$0,0') : '-'
      },
      {
        selector: '#metrics-arpu',
        value: arpu ? numeral(arpu).format('$0.00') : '-'
      },
      {
        selector: '#metrics-quick-ratio',
        value: quickRatio ? numeral(quickRatio).format('0.00') : '-'
      },
      {
        selector: '#metrics-nrr',
        value: nrr ? `${numeral(nrr).format('0')}%` : '-'
      },
      {
        selector: '#metrics-active-customers',
        value: churnMetrics.activeCustomers
          ? numeral(churnMetrics.activeCustomers).format('0,0')
          : '-'
      },
      {
        selector: '#metrics-new-customers',
        value: newCustomers ? numeral(newCustomers).format('0,0') : '-'
      },
      {
        selector: '#metrics-churned-customers',
        value: churnMetrics.churnedCustomers
          ? numeral(churnMetrics.churnedCustomers).format('0,0')
          : '-'
      },
      {
        selector: '#metrics-reactivations',
        value: reactivations ? numeral(reactivations).format('0,0') : '-'
      },
      {
        selector: '#metrics-upgrades',
        value: upgradesDowngrades.upgrades
          ? numeral(upgradesDowngrades.upgrades).format('0,0')
          : '-'
      },
      {
        selector: '#metrics-downgrades',
        value: upgradesDowngrades.downgrades
          ? numeral(upgradesDowngrades.downgrades).format('0,0')
          : '-'
      },
      {
        selector: '#metrics-refunds',
        value: refunds.amount
          ? numeral(refunds.amount / 100).format('$0,0')
          : '-'
      }
    ],
    charts: [
      // New SaaS metrics charts (prioritized at top)
      {
        selector: '#mrr-chart',
        options: _.merge({}, options, mrrChart || {})
      },
      {
        selector: '#arr-chart',
        options: _.merge({}, options, arrayChart || {})
      },
      {
        selector: '#forecast-chart',
        options: _.merge({}, options, forecastChart || {})
      },
      {
        selector: '#churn-chart',
        options: _.merge({}, options, churnChart || {})
      },
      {
        selector: '#quick-ratio-chart',
        options: _.merge({}, options, quickRatioChart || {})
      },
      {
        selector: '#ltv-chart',
        options: _.merge({}, options, ltvChart || {})
      },
      {
        selector: '#arpu-chart',
        options: _.merge({}, options, arpuChart || {})
      },
      {
        selector: '#nrr-chart',
        options: _.merge({}, options, nrrChart || {})
      },
      // Original charts
      {
        selector: '#revenue-chart',
        options: _.merge({}, options, revenueChart || {})
      },
      {
        selector: '#one-time-revenue-chart',
        options: _.merge({}, options, oneTimeRevenueChart || {})
      },
      {
        selector: '#subscription-revenue-chart',
        options: _.merge({}, options, subscriptionRevenueChart || {})
      },
      {
        selector: '#growth-chart',
        options: _.merge({}, options, growthChart || {})
      },
      {
        selector: '#deliverability-chart',
        options: _.merge({}, options, deliverabilityChart || {})
      },
      {
        selector: '#line-chart',
        options: _.merge({}, options, lineChart || {})
      },
      { selector: '#pie-chart', options: _.merge({}, options, pieChart || {}) },
      {
        selector: '#locale-chart',
        options: _.merge({}, options, localeChart || {})
      }
    ]
  };

  // Store a hash so we know if data changes to refresh
  body.hash = revHash(encoder.pack(body));

  return body;
}

// (cached by locale, the only part of `ctx` the body depends on; a failed
// load is not cached; keyed by `ctx`, it was never read back, so admins saw
// live numbers, and five minutes keeps them close)
const getBodyMemoized = memoize(getBody, {
  length: 1,
  maxAge: ms('5m'),
  promise: true,
  normalizer: (args) => args[0].locale
});

async function dashboard(ctx) {
  if (ctx.accepts('html')) {
    return ctx.render('admin');
  }

  ctx.body = await getBodyMemoized(ctx);
}

module.exports = dashboard;
