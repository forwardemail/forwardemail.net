/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const Boom = require('@hapi/boom');
const RE2 = require('re2');
const bytes = require('@forwardemail/bytes');
const isSANB = require('is-string-and-not-blank');
const paginate = require('koa-ctx-paginate');
const { boolean } = require('boolean');
const { getRevision } = require('./enterprise');
const _ = require('#helpers/lodash');

const assertAllowedMongoQuery = require('#helpers/assert-no-blocked-mongo-operators');
const isEmail = require('#helpers/is-email');
const getAllowedSort = require('#helpers/get-allowed-sort');
const { Domains, Payments, Users } = require('#models');
// Const { removeUserAliasBackups } = require('#helpers/remove-alias-backup');
const clearAliasQuotaCache = require('#helpers/clear-alias-quota-cache');
const config = require('#config');
const enterpriseBilling = require('#helpers/enterprise-billing');
const getUserSmtpLimit = require('#helpers/get-user-smtp-limit');
const stripe = require('#helpers/stripe');

const REGEX_BYTES = new RE2(/^((-|\+)?(\d+(?:\.\d+)?)) *(kb|mb|gb|tb|pb)$/i);

const USER_SORT_FIELDS = new Set([
  config.passport.fields.givenName,
  config.passport.fields.familyName,
  config.passport.fields.otpEnabled,
  'email',
  'domain_count',
  'alias_count',
  'plan',
  'group',
  'has_passed_kyc',
  'is_enterprise',
  'max_quota_per_alias',
  'smtp_limit',
  'smtp_reputation_tier',
  'created_at',
  'updated_at'
]);

const USER_SEARCH_PATHS = [
  'email',
  config.passport.fields.givenName,
  config.passport.fields.familyName
];

async function list(ctx) {
  let query = {};

  if (ctx.query.q) {
    query = { $or: [] };

    // literal substring search; the input is escaped so it can not be used
    // as a (slow or invalid) regular expression
    for (const field of USER_SEARCH_PATHS) {
      query.$or.push({
        [field]: { $regex: _.escapeRegExp(ctx.query.q), $options: 'i' }
      });
    }

    // Filter for non-banned and verified users
    query[config.userFields.isBanned] = false;
    query[config.userFields.hasVerifiedEmail] = true;
  }

  // FWD-01-010: mongodb_query is validated by assertAllowedMongoQuery() below,
  // which whitelists operators and caps size/depth regardless of transport, so
  // it is safe to accept from either the POST body (search form submit) or the
  // GET query string. Query-string support is required for pagination links,
  // sort headers, and cross-links (e.g. /admin/users?mongodb_query=...), which
  // are GET requests; without it those links reload the page but drop the
  // filter. The POST body takes precedence when both are present.
  const mongodbQueryRaw =
    ctx.request.body && isSANB(ctx.request.body.mongodb_query)
      ? ctx.request.body.mongodb_query
      : isSANB(ctx.query.mongodb_query)
      ? ctx.query.mongodb_query
      : null;

  if (mongodbQueryRaw) {
    try {
      query = JSON.parse(mongodbQueryRaw);
      if (
        !query ||
        typeof query !== 'object' ||
        Array.isArray(query) ||
        Object.keys(query).length === 0
      ) {
        throw new Error('Query was not parsed properly');
      }

      assertAllowedMongoQuery(query);
    } catch (err) {
      ctx.logger.warn(err);
      // (the message can repeat the query, and is shown as HTML)
      throw Boom.badRequest(_.escape(err.message));
    }
  }

  const [users, itemCount] = await Promise.all([
    // eslint-disable-next-line unicorn/no-array-callback-reference
    Users.find(query)
      .limit(ctx.query.limit)
      .skip(ctx.paginate.skip)
      .lean()
      .sort(getAllowedSort(ctx.query.sort, USER_SORT_FIELDS, '-created_at'))
      .exec(),
    Users.countDocuments(query)
  ]);

  // effective outbound SMTP threshold (earned tier, manual floor or restriction)
  for (const user of users) {
    user.smtp_effective_limit = getUserSmtpLimit(user);
    user.enterprise_next_due_at = enterpriseBilling.getNextDueAt(user);
  }

  const pageCount = Math.ceil(itemCount / ctx.query.limit);

  if (ctx.accepts('html')) {
    return ctx.render('admin/users', {
      users,
      pageCount,
      itemCount,
      pages: paginate.getArrayPages(ctx)(6, pageCount, ctx.query.page)
    });
  }

  const table = await ctx.render('admin/users/_table', {
    users,
    pageCount,
    itemCount,
    pages: paginate.getArrayPages(ctx)(6, pageCount, ctx.query.page)
  });

  ctx.body = { table };
}

async function retrieve(ctx) {
  ctx.state.result = await Users.findById(ctx.params.id);
  if (!ctx.state.result) {
    throw Boom.notFound(ctx.translateError('INVALID_USER'));
  }

  ctx.state.enterpriseNextDueAt = enterpriseBilling.getNextDueAt(
    ctx.state.result
  );
  ctx.state.enterpriseRev = getRevision(ctx.state.result);
  // (payments admins recorded for an enterprise account)
  ctx.state.enterprisePayments = await Payments.find({
    user: ctx.state.result._id,
    method: 'enterprise'
  })
    .sort({ invoice_at: -1 })
    .limit(500)
    .lean()
    .exec();

  return ctx.render('admin/users/retrieve');
}

async function update(ctx) {
  const user = await Users.findById(ctx.params.id);
  if (!user) {
    throw Boom.notFound(ctx.translateError('INVALID_USER'));
  }

  const { body } = ctx.request;

  if (body[config.passport.fields.givenName]) {
    user[config.passport.fields.givenName] =
      body[config.passport.fields.givenName];
  }

  if (body[config.passport.fields.familyName]) {
    user[config.passport.fields.familyName] =
      body[config.passport.fields.familyName];
  }

  // (the form sends "false", followed by "true" if the box is checked)
  if (body[config.passport.fields.otpEnabled] !== undefined) {
    const isOtpEnabled = boolean(
      [body[config.passport.fields.otpEnabled]].flat().pop()
    );
    user[config.passport.fields.otpEnabled] = isOtpEnabled;
    // (turning it off completes an account recovery the user asked for)
    if (!isOtpEnabled) user[config.userFields.pendingRecovery] = false;
  }

  if (isSANB(body.email)) {
    // (a new address is validated like every other way to set an email,
    // since the schema allows quotes and angle brackets, which are shown as
    // HTML in messages; an unchanged one is left as is)
    const email = body.email.trim();
    if (
      email.toLowerCase() !== String(user.email).toLowerCase() &&
      !isEmail(email)
    )
      throw Boom.badRequest(ctx.translateError('INVALID_EMAIL'));
    user.email = email;
  }

  if (body.group) {
    user.group = body.group;
  }

  if (isSANB(body.has_passed_kyc)) {
    user.has_passed_kyc = boolean(body.has_passed_kyc);
  }

  if (body.max_quota_per_alias) {
    // Validate `body.max_quota_per_alias_per_alias` if a value was passed
    if (
      typeof body.max_quota_per_alias !== 'undefined' &&
      typeof body.max_quota_per_alias !== 'string'
    ) {
      throw Boom.badRequest(ctx.translateError('INVALID_BYTES'));
    }

    // Indicates reset of the value
    if (body.max_quota_per_alias === '') {
      user.max_quota_per_alias = config.maxQuotaPerAlias;
    } else if (typeof body.max_quota_per_alias === 'string') {
      // Test against bytes regex
      if (!REGEX_BYTES.test(body.max_quota_per_alias)) {
        throw Boom.badRequest(ctx.translateError('INVALID_BYTES'));
      }

      // Otherwise convert the value
      user.max_quota_per_alias = bytes(body.max_quota_per_alias);
    }
  }

  //
  // manual SMTP limit (a floor at or above the first reputation tier,
  // a restriction below it, and an empty value resets it to the default)
  //
  if (typeof body.smtp_limit !== 'undefined') {
    const previous = user[config.userFields.smtpLimit];
    if (body.smtp_limit === '') {
      user[config.userFields.smtpLimit] = config.smtpLimitMessages;
    } else {
      const limit = /^\d+$/.test(String(body.smtp_limit))
        ? Number.parseInt(body.smtp_limit, 10)
        : Number.NaN;
      // (the same range the user model allows)
      if (!Number.isSafeInteger(limit) || limit < 10 || limit > 10_000_000)
        throw Boom.badRequest(ctx.translateError('SMTP_LIMIT_RANGE_INVALID'));
      user[config.userFields.smtpLimit] = limit;
    }

    // a new floor or restriction starts a new clean-day streak
    if (user[config.userFields.smtpLimit] !== previous)
      user[config.userFields.smtpReputationCleanDays] = 0;
  }

  // move a sender to a reputation tier (resets their clean-day
  // streak, and lifts a hold after spam or virus reports since an admin
  // reviewed the sender)
  if (typeof body.smtp_reputation_tier !== 'undefined') {
    if (!/^\d+$/.test(String(body.smtp_reputation_tier)))
      throw Boom.badRequest(ctx.translateError('INVALID_SMTP_REPUTATION_TIER'));
    const tier = Number.parseInt(body.smtp_reputation_tier, 10);
    if (tier >= config.smtpReputationTiers.length)
      throw Boom.badRequest(ctx.translateError('INVALID_SMTP_REPUTATION_TIER'));
    user[config.userFields.smtpReputationTier] = tier;
    user[config.userFields.smtpReputationCleanDays] = 0;
    user[config.userFields.smtpReputationHoldUntil] = undefined;
    user[config.userFields.smtpReputationHoldReason] = undefined;
    user[config.userFields.smtpReputationLendHoldUntil] = undefined;
    // (reports and suspensions from before the review no longer count)
    user[config.userFields.smtpReputationReviewedAt] = new Date();
  }

  await user.save();

  if (body.max_quota_per_alias) {
    Domains.distinct('_id', {
      members: {
        $elemMatch: {
          user: user._id,
          group: 'admin'
        }
      }
    })
      .then((domainIds) => {
        clearAliasQuotaCache(ctx.client, domainIds)
          .then()
          .catch((err) => ctx.logger.fatal(err));
      })
      .catch((err) => ctx.logger.fatal(err));
  }

  if (user.id === ctx.state.user.id) {
    await ctx.login(user);
  }

  ctx.flash('custom', {
    title: ctx.request.t('Success'),
    text: ctx.translate('REQUEST_OK'),
    type: 'success',
    toast: true,
    showConfirmButton: false,
    timer: 3000,
    position: 'top'
  });

  if (ctx.accepts('html')) {
    ctx.redirect('back');
  } else {
    ctx.body = { reloadPage: true };
  }
}

async function remove(ctx) {
  const user = await Users.findById(ctx.params.id);
  if (!user) {
    throw Boom.notFound(ctx.translateError('INVALID_USER'));
  }

  // NOTE: currently commented out until we're certain this works well
  // Clean up R2 backup files for all aliases belonging to this user
  // try {
  //   await removeUserAliasBackups(user);
  // } catch (err) {
  //   // Log error but don't fail the user ban/removal
  //   ctx.logger.error('Failed to remove R2 backup files for user', {
  //     error: err,
  //     userId: user._id
  //   });
  // }

  // cancel the user's Stripe subscription if they have one
  if (isSANB(user[config.userFields.stripeSubscriptionID])) {
    try {
      await stripe.subscriptions.del(
        user[config.userFields.stripeSubscriptionID]
      );
      ctx.logger.info(
        `Cancelled Stripe subscription ${
          user[config.userFields.stripeSubscriptionID]
        } for banned user ${user.email}`
      );
    } catch (err) {
      ctx.logger.error(err, {
        user_email: user.email,
        subscription_id: user[config.userFields.stripeSubscriptionID]
      });
    }

    user[config.userFields.stripeSubscriptionID] = undefined;
  }

  // Instead of removing the user entirely we just ban them
  user[config.userFields.isBanned] = true;
  await user.save();
  // Clear banned cache
  ctx.client
    .del('banned_user_ids')
    .then()
    .catch((err) => ctx.logger.fatal(err));
  ctx.flash('custom', {
    title: ctx.request.t('Success'),
    text: ctx.translate('REQUEST_OK'),
    type: 'success',
    toast: true,
    showConfirmButton: false,
    timer: 3000,
    position: 'top'
  });

  if (ctx.accepts('html')) {
    ctx.redirect('back');
  } else {
    ctx.body = { reloadPage: true };
  }
}

async function login(ctx) {
  const user = await Users.findById(ctx.params.id);
  if (!user) {
    throw Boom.notFound(ctx.translateError('INVALID_USER'));
  }

  // Store a reference to the session ID so we can clean it up on user model
  const { sessionId } = ctx;
  const userId = ctx.state.user._id;

  ctx.logout();

  await ctx.login(user);

  // Remove from the user session array the matching value
  // (from the admin's session list)
  Users.findByIdAndUpdate(userId, {
    $pullAll: {
      sessions: [sessionId]
    }
  })
    .then()
    .catch((err) => ctx.logger.fatal(err));

  // Mark session as admin impersonation so it's excluded from user's session list
  if (ctx.session) {
    ctx.session._admin_impersonation = true;
  }

  if (user[config.passport.fields.otpEnabled] && ctx.session) {
    ctx.session.otp_remember_me = false;
    ctx.session.otp = 'totp';
  }

  ctx.flash('custom', {
    title: ctx.request.t('Success'),
    text: ctx.translate('REQUEST_OK'),
    type: 'success',
    toast: true,
    showConfirmButton: false,
    timer: 3000,
    position: 'top'
  });

  if (ctx.accepts('html')) {
    ctx.redirect('/');
  } else {
    ctx.body = { redirectTo: '/' };
  }
}

module.exports = { list, retrieve, update, remove, login };
