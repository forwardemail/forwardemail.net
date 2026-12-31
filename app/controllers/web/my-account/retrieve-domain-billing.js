/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const punycode = require('node:punycode');
const timers = require('node:timers/promises');

const Boom = require('@hapi/boom');
const numeral = require('numeral');
const dayjs = require('dayjs-with-plugins');
const isFQDN = require('is-fqdn');
const isSANB = require('is-string-and-not-blank');
const ms = require('ms');
const pMapSeries = require('p-map-series');
const pWaitFor = require('p-wait-for');
const parseErr = require('parse-err');
const safeStringify = require('fast-safe-stringify');
const { encode } = require('html-entities');
const striptags = require('striptags');
const {
  shouldAskToDowngradeAccount,
  flashAskToDowngradeAccount
} = require('./ask-to-downgrade-account');
const _ = require('#helpers/lodash');

const config = require('#config');
const stripe = require('#helpers/stripe');
const claimPayPalSubscription = require('#helpers/claim-paypal-subscription');
const emailHelper = require('#helpers/email');
const logger = require('#helpers/logger');
const refundHelper = require('#helpers/refund');
const { getPlanSwitchRefunds } = require('#helpers/refund-plan-switch');
const { Aliases, Domains, Payments, Users } = require('#models');
const { paypalAgent } = require('#helpers/paypal');
const retryPayPalRequest = require('#helpers/retry-paypal-request');
const getPayPalOrderCapture = require('#helpers/get-paypal-order-capture');

// (between looking up a subscription that is not active yet, see below)
const ACTIVATION_DELAY = config.env === 'test' ? 10 : ms('2s');

const { STRIPE_MAPPING, STRIPE_PRODUCTS, PAYPAL_MAPPING, PAYPAL_PLAN_MAPPING } =
  config.payments;

// (marked so the error is told apart from failures that are only reported)
function invalidPaymentIntent(ctx) {
  const err = ctx.translateError('INVALID_PAYMENT_INTENT');
  err.code = 'INVALID_PAYMENT_INTENT';
  return err;
}

//
// plan changes on this GET route (downgrades, conversions, cancelling the
// subscription) must come from a click on this site, since session cookies
// are also sent with a top-level GET from another site; returns from Stripe
// and PayPal carry their own ids and are verified against the provider
// (browsers without `Sec-Fetch-Site` are checked by the Referer instead)
//
// A link opened while signed out is stored and followed once the user signs
// in, from the sign-in page itself (same-origin), so a request whose Referer
// is a sign-in page counts as coming from elsewhere too (a plan change is
// never a click on one of those pages).
//
const SIGN_IN_PAGE = new RegExp(
  `^/(?:(?:${config.i18n.locales.join(
    '|'
  )})/)?(?:login|register|verify|otp|forgot-password|reset-password)(?:/|$)`,
  'i'
);

//
// a whole number of days, months or years in the words of a locale
// (e.g. "a month" or "11 months"); these are the words dayjs uses for
// relative time, without its rounding (which says "a year" for 11 months)
//
function getUnitWords(locale, unit, count) {
  const words =
    dayjs().locale(locale).$locale().relativeTime || dayjs.en.relativeTime;
  const key = count === 1 ? unit : unit + unit;
  const format = words[key];
  return typeof format === 'string'
    ? format.replace('%d', count)
    : format(count, true, key, false);
}

//
// how long the user's plan has been past due, in words
// (e.g. "20 days", "a month", or "a year and 6 months")
//
// NOTE: this counts whole years and months instead of using `fromNow`,
//       which rounds to the nearest unit: a year and 6 months past due read
//       "2 years and 6 months", and a year and 11 months "2 years and a year"
//       (a month is not counted until it is complete, and under a month it
//       is the number of days)
//
function getPastDueDuration(ctx) {
  const expiresAt = dayjs(ctx.state.user[config.userFields.planExpiresAt]);
  const now = dayjs();
  const years = now.diff(expiresAt, 'year');
  const months = now.diff(expiresAt.add(years, 'year'), 'month');

  if (years > 0) {
    const str = getUnitWords(ctx.locale, 'y', years);
    return months > 0
      ? `${str} ${ctx.translate('AND')} ${getUnitWords(
          ctx.locale,
          'M',
          months
        )}`
      : str;
  }

  if (months > 0) return getUnitWords(ctx.locale, 'M', months);

  const days = now.diff(expiresAt, 'day', true);
  if (days >= 1) return getUnitWords(ctx.locale, 'd', Math.round(days));

  // under a day (e.g. "3 hours")
  return expiresAt.locale(ctx.locale).fromNow(true);
}

const BILLING_PAGE = new RegExp(
  `^/(?:(?:${config.i18n.locales.join('|')})/)?my-account/billing/?$`,
  'i'
);

function isFromBillingPage(ctx) {
  const referrer = ctx.get('Referrer');
  if (!referrer) return false;
  try {
    const url = new URL(referrer);
    return (
      url.origin === new URL(config.urls.web).origin &&
      BILLING_PAGE.test(url.pathname)
    );
  } catch {
    return false;
  }
}

function isCrossSiteRequest(ctx) {
  const site = ctx.get('Sec-Fetch-Site');
  const referrer = ctx.get('Referrer');
  let url;
  if (referrer) {
    try {
      url = new URL(referrer);
    } catch {
      return true;
    }
  }

  if (
    url &&
    url.origin === new URL(config.urls.web).origin &&
    SIGN_IN_PAGE.test(url.pathname)
  )
    return true;

  if (site) return ['cross-site', 'same-site'].includes(site);
  if (!url) return false;
  return url.origin !== new URL(config.urls.web).origin;
}

const PLAN_NAMES = {
  free: 'Free',
  enhanced_protection: 'Enhanced Protection',
  team: 'Team'
};

const PLAN_RANKS = {
  free: 0,
  enhanced_protection: 1,
  team: 2
};

//
// a plan change from another site (e.g. a link in an email opened in
// webmail) is not made, but asked about: the button is a link on this site,
// so the change is made once the user clicks it
//
function askToConfirmPlanChange(ctx, redirectTo) {
  if (ctx.accepts('html')) {
    ctx.flash('custom', {
      title: ctx.request.t('Are you sure?'),
      html: `${ctx.request.t(
        'Change plan to:'
      )} <a class="btn btn-dark btn-sm ml-1" href="${_.escape(
        ctx.originalUrl
      )}">${_.escape(ctx.request.t(PLAN_NAMES[ctx.query.plan]))}</a>`,
      type: 'question',
      showConfirmButton: false,
      showCloseButton: true
    });
    ctx.redirect(redirectTo);
  } else {
    ctx.body = { redirectTo };
  }
}

//
// A checkout (Stripe session, PayPal order or subscription) is only credited
// when it is new. The link back from checkout carries its id, and it could be
// opened again any time later: after the plan had changed since (e.g. to
// Enhanced Protection, with the remaining time converted), it moved the plan
// start back to that checkout's payment, counted that payment again, and the
// conversion credit was given again, so each round about doubled the time.
//
// A payment recorded for the checkout before this request, with the plan
// changed after that payment, is such a replay; the webhook that recorded
// it first (the usual race) started the plan at that payment instead.
//
async function isReplayedCheckout(ctx, conditions, originalPlanSetAt) {
  const $or = conditions
    .filter(Boolean)
    .map((condition) => ({ user: ctx.state.user._id, ...condition }));
  if ($or.length === 0 || Number.isNaN(originalPlanSetAt.getTime()))
    return false;
  const payment = await Payments.findOne({ $or })
    .sort({ invoice_at: 1 })
    .select('invoice_at')
    .lean();
  return Boolean(
    payment &&
      new Date(payment.invoice_at).getTime() < originalPlanSetAt.getTime()
  );
}

function leaveReplayedCheckout(ctx, redirectTo) {
  ctx.logger.warn('checkout opened again after the plan changed', {
    user: ctx.state.user.id,
    query: _.pick(ctx.query, [
      'plan',
      'session_id',
      'paypal_order_id',
      'paypal_subscription_id'
    ])
  });
  if (ctx.accepts('html')) ctx.redirect(redirectTo);
  else ctx.body = { redirectTo };
}

// refunds the payments and tells the user the total (or that it failed,
// which the admins are emailed about)
async function refundPayments(ctx, ids) {
  try {
    //
    // this helper function will simply return early if the payment was already refunded
    // note that we iterate in series due to PayPal API rate limitations
    //
    const refundedPayments = await pMapSeries(ids, refundHelper);

    // (a payment that cannot be refunded here is passed over, e.g. one of
    // the legacy PayPal account: nothing was refunded then)
    if (!refundedPayments.some(Boolean)) return;

    // flash a message with a total of how much was refunded
    ctx.flash(
      'success',
      ctx.translate(
        'REFUND_SUCCESSFUL',
        numeral(
          Math.round(_.sumBy(refundedPayments, 'amount_refunded') / 100)
        ).format('$0,0,0.00')
      )
    );

    //
    // users will automatically get PDF receipts in the background
    // (thanks to the logic in `jobs/payment-email.js` to detect refunds)
    // (note that we BCC support@ inbox in order to monitor refund abusers)
    //
  } catch (err) {
    ctx.logger.fatal(err);
    // flash an error message to users that
    // an error occurred while refunding payments
    // and we will follow-up by email
    ctx.flash('error', ctx.translate('REFUND_ERROR_OCCURRED'));
    // email admins here (in the background)
    emailHelper({
      template: 'alert',
      message: {
        to: config.alertsEmail,
        subject: `A refund error occurred for ${ctx.state.user.email}`
      },
      locals: {
        message: `<pre><code>${encode(
          safeStringify(parseErr(err), null, 2)
        )}</code></pre>`
      }
    })
      .then()
      .catch((err) => ctx.logger.fatal(err));
  }
}

async function retrieveDomainBilling(ctx) {
  const isAccountUpgrade =
    ctx.pathWithoutLocale === '/my-account/billing/upgrade';
  const isMakePayment =
    ctx.pathWithoutLocale === '/my-account/billing/make-payment';
  const isEnableAutoRenew =
    ctx.pathWithoutLocale === '/my-account/billing/enable-auto-renew';

  //
  // an enterprise account is billed by invoice and is always on the Team
  // plan: it cannot change its plan, pay or subscribe here, and a checkout
  // from before it became one is not applied (its domains can still be
  // changed to any plan, since the Team plan covers them all)
  //
  if (
    ctx.state.user.is_enterprise &&
    (isAccountUpgrade ||
      isMakePayment ||
      isEnableAutoRenew ||
      isSANB(ctx.query.session_id) ||
      isSANB(ctx.query.paypal_order_id) ||
      isSANB(ctx.query.paypal_subscription_id))
  )
    throw Boom.badRequest(ctx.translateError('ENTERPRISE_BILLING'));

  let redirectTo = ctx.state.l(
    isAccountUpgrade ||
      isMakePayment ||
      isEnableAutoRenew ||
      // a domain changed from a link in the error on the Billing page (an
      // account plan change that needs its domains changed first) goes back
      // there, so the next domain or the account change is one click away
      isFromBillingPage(ctx)
      ? '/my-account/billing'
      : `/my-account/domains/${punycode.toASCII(ctx.state.domain.name)}`
  );
  const originalPlanSetAt = new Date(
    ctx.state.user[config.userFields.planSetAt]
  );
  const originalPlan = `${ctx.state.user.plan}`;

  //
  // if `domain` querystring was provided this was mainly because
  // certain tlds require the user to be on a paid plan to create them
  // (so we validate that this is the case and then render hidden input and alert)
  //
  if (ctx.state.domain && ctx.state.domain.name) {
    const { isGood, isDisposable, isRestricted } = Domains.getNameRestrictions(
      ctx.state.domain.name
    );
    ctx.state.isGood = isGood;
    ctx.state.isDisposable = isDisposable;
    ctx.state.isRestricted = isRestricted;
  }

  if (
    isAccountUpgrade &&
    ctx.accepts('html') &&
    ctx.state.user.plan === 'free' &&
    isSANB(ctx.query.domain) &&
    isFQDN(ctx.query.domain)
  )
    ctx.state.bad_domain = ctx.query.domain.toLowerCase();

  //
  // denylist support (redirects user after upgrade)
  //
  if (isSANB(ctx.query.denylist))
    ctx.state.denylist = ctx.query.denylist.toLowerCase().trim();

  if (isMakePayment) {
    if (ctx.state.user.plan === 'free')
      throw Boom.badRequest(ctx.translateError('INVALID_PLAN'));
    else ctx.query.plan = ctx.state.user.plan;
  } else if (isAccountUpgrade && ctx.query.plan === ctx.state.user.plan) {
    //
    // The webhook of a payment usually switches the plan before the
    // customer is back here from the checkout, and this page then has no
    // switch to make. What a new customer paid for the other plan is still
    // refunded (see helpers/refund-plan-switch.js): it was not, as the
    // refund further below is only reached when the plan is switched here.
    //
    const ids = await getPlanSwitchRefunds(ctx.state.user);
    if (ids.length > 0) await refundPayments(ctx, ids);
    if (ctx.accepts('html')) ctx.redirect(redirectTo);
    else ctx.body = { redirectTo };
    return;
  } else if (isEnableAutoRenew) {
    if (ctx.state.user.plan === 'free') {
      throw Boom.badRequest(ctx.translateError('INVALID_PLAN'));
    } else if (
      isSANB(ctx.state.user[config.userFields.stripeSubscriptionID]) ||
      isSANB(ctx.state.user[config.userFields.paypalSubscriptionID])
    ) {
      if (ctx.accepts('html')) ctx.redirect(redirectTo);
      else ctx.body = { redirectTo };
      return;
    } else if (_.isDate(ctx.state.user[config.userFields.planExpiresAt])) {
      if (
        dayjs(ctx.state.user[config.userFields.planExpiresAt]).isAfter(dayjs())
      ) {
        //
        // NOTE: this same logic is in create-domain-billing
        //
        // if it's more than 48 hours out then we can use `trial_ends`
        // otherwise we need to use `trial_period_days` in order for accuracy
        const hours = dayjs(
          ctx.state.user[config.userFields.planExpiresAt]
        ).diff(dayjs(), 'hours');
        //
        // NOTE: maximum number of trial period days is 730 (2 years)
        //       so we have a safeguard here (since 730 * 24 = 17520 hours)
        //       (we also have this same safeguard on the route itself to load the form)
        //       (but this is in place in case the user has two tabs open)
        //
        if (hours >= 17520) {
          ctx.flash(
            'warning',
            ctx.translate(
              'PLAN_MORE_THAN_TWO_YEARS_FROM_EXPIRY',
              dayjs(ctx.state.user[config.userFields.planExpiresAt]).format(
                'M/D/YY'
              ),
              dayjs(ctx.state.user[config.userFields.planExpiresAt])
                .subtract(2, 'years')
                .locale(ctx.locale)
                .fromNow()
            )
          );
          const redirectTo = ctx.state.l('/my-account/billing');

          if (ctx.accepts('html')) ctx.redirect(redirectTo);
          else ctx.body = { redirectTo };
          return;
        }
      } else if (
        new Date(ctx.state.user[config.userFields.planExpiresAt]).getTime() <
          Date.now() &&
        // and the user must have at least one domain still on a paid plan
        ctx.state.domains.some(
          (domain) =>
            domain.plan !== 'free' &&
            domain.members.some(
              (member) =>
                member.user &&
                member.user.id === ctx.state.user.id &&
                member.group === 'admin'
            )
        )
      ) {
        ctx.flash(
          'warning',
          ctx.translate('PAST_DUE_REQUIRED_ONE_TIME', getPastDueDuration(ctx))
        );
        const redirectTo = ctx.state.l('/my-account/billing/make-payment');
        if (ctx.accepts('html')) ctx.redirect(redirectTo);
        else ctx.body = { redirectTo };
        return;
      }

      ctx.query.plan = ctx.state.user.plan;
    } else {
      ctx.query.plan = ctx.state.user.plan;
    }
  }

  try {
    if (
      !isSANB(ctx.query.plan) ||
      !['free', 'enhanced_protection', 'team'].includes(ctx.query.plan)
    )
      throw Boom.badRequest(ctx.translateError('INVALID_PLAN'));

    let domain;
    let askToDowngradeAccount = false;
    if (!isAccountUpgrade && !isMakePayment && !isEnableAutoRenew) {
      if (!ctx.state.domain)
        throw Boom.badRequest(ctx.translateError('DOMAIN_DOES_NOT_EXIST'));

      domain = await Domains.findById(ctx.state.domain._id);

      if (!domain)
        throw Boom.badRequest(ctx.translateError('DOMAIN_DOES_NOT_EXIST'));

      // set locale on domain for translation
      domain.locale = ctx.locale;

      // handle edge case if user had multiple tabs open and already upgraded
      if (ctx.query.plan === domain.plan)
        throw Boom.badRequest(ctx.translateError('PLAN_ALREADY_ACTIVE'));
    }

    //
    // validate that the user can actually downgrade to the desired plan
    //
    if (isAccountUpgrade) {
      // do not allow users to switch plans if they are behind on payments
      if (
        ctx.state.user.plan !== ctx.query.plan &&
        ctx.state.user.plan !== 'free' &&
        new Date(ctx.state.user[config.userFields.planExpiresAt]).getTime() <
          Date.now()
      ) {
        // (a whole number of months read "0 months" when under a month)
        ctx.flash(
          'warning',
          ctx.translate('PAST_DUE_CANNOT_SWITCH', getPastDueDuration(ctx))
        );
        const redirectTo = ctx.state.l('/my-account/billing/make-payment');
        if (ctx.accepts('html')) ctx.redirect(redirectTo);
        else ctx.body = { redirectTo };
        return;
      }

      const adminDomains = ctx.state.domains.filter((domain) =>
        domain.members.some(
          (member) =>
            member.user &&
            member.user.id === ctx.state.user.id &&
            member.group === 'admin'
        )
      );

      const errors = [];

      for (const domain of adminDomains) {
        if (domain.plan === 'free') continue;

        // determine what plans are required
        const validPlans =
          domain.plan === 'team' ? ['team'] : ['enhanced_protection', 'team'];
        let isValid = false;

        for (const member of domain.members) {
          // return early if the member is not an admin (irrelevant)
          if (member.group !== 'admin') continue;

          // if the user did not exist then return early
          if (!member.user || !member.user.id) {
            logger.error(
              new Error(`Member in ${domain.name} no longer exists`)
            );
            continue;
          }

          // use the new/latest plan passed in the `user` argument (as opposed to what exists)
          // (e.g. this method `ensureUserHasValidPlan` is called before saving a user's plan change)
          const memberPlan =
            member.user.id === ctx.state.user.id
              ? ctx.query.plan
              : member.user.plan;

          if (validPlans.includes(memberPlan)) {
            isValid = true;
            break;
          }
        }

        //
        // the link changes the domain to the plan the user is switching to
        // (e.g. a Team domain to Enhanced Protection when downgrading the
        // account from Team to Enhanced Protection), since a link without
        // a plan was refused as an invalid plan
        //
        if (!isValid)
          errors.push(
            ctx.translateError(
              'DOMAIN_PLAN_DOWNGRADE_REQUIRED',
              _.escape(domain.name),
              ctx.translate(domain.plan.toUpperCase()),
              ctx.state.l(
                `/my-account/domains/${punycode.toASCII(
                  domain.name
                )}/billing?plan=${ctx.query.plan}`
              )
            )
          );
      }

      if (errors.length > 0) {
        if (errors.length === 1) throw Boom.badRequest(errors[0].message);

        throw Boom.badRequest(`
          <p class="font-weight-bold text-danger">${ctx.translate(
            'ERRORS_OCCURRED'
          )}</p>
          <ul class="mb-0 text-left"><li>${errors
            .map((e) => e.message)
            .join('</li><li>')}</li></ul>
        `);
      }
    }

    // render a page where user can select from a dropdown how long they want to pay for
    if (
      // TODO: when user downgrades plans, e.g. to free or to e.p.
      //       then we need to cancel their existing subscription
      ctx.query.plan !== 'free' &&
      !isSANB(ctx.query.session_id) &&
      !isSANB(ctx.query.paypal_order_id) &&
      !isSANB(ctx.query.paypal_subscription_id) &&
      (isEnableAutoRenew ||
        isAccountUpgrade ||
        isMakePayment ||
        (ctx.query.plan === 'team' && ctx.state.user.plan !== 'team') ||
        (ctx.query.plan === 'enhanced_protection' &&
          !['team', 'enhanced_protection'].includes(ctx.state.user.plan)))
    ) {
      //
      // if the user is switching between plans and had conversion credit
      // then automatically convert the user and give them the free credit
      // (but not if we were going to give them a full refund)
      //
      if (
        isAccountUpgrade &&
        originalPlan !== ctx.query.plan &&
        ctx.state.conversion[ctx.query.plan].length > 0 &&
        (ctx.state.paymentCount !== 0 || ctx.state.paymentIds.length === 0)
      ) {
        if (isCrossSiteRequest(ctx)) {
          askToConfirmPlanChange(ctx, redirectTo);
          return;
        }

        const now = new Date();
        ctx.state.user.plan = ctx.query.plan;
        await Domains.ensureUserHasValidPlan(ctx.state.user, ctx.locale);
        ctx.state.user[config.userFields.planSetAt] = now;
        // initial save to lock user (prevent duplicate free credits)
        await ctx.state.user.save();
        await Payments.create(
          ctx.state.conversion[ctx.query.plan].map((payment) => ({
            ...payment,
            stack: new Error('stack').stack,
            invoice_at: now
          }))
        );
        ctx.flash(
          'success',
          ctx.translate(
            'CONVERSION_SUCCESS',
            dayjs()
              .add(
                _.sumBy(ctx.state.conversion[ctx.query.plan], 'duration'),
                'ms'
              )
              .locale(ctx.locale)
              .fromNow(true)
          )
        );
        // final save to update expiration date
        await ctx.state.user.save();
        if (ctx.accepts('html')) ctx.redirect(redirectTo);
        else ctx.body = { redirectTo };
        return;
      }

      ctx.state.breadcrumbHeaderCentered = true;
      if (isAccountUpgrade) {
        ctx.state.breadcrumbs.pop();
        ctx.state.breadcrumbs.push({
          name: ctx.translate('UPGRADE'),
          header: ctx.translate('BILLING')
        });
      } else if (isMakePayment) {
        ctx.state.breadcrumbs.pop();
        ctx.state.breadcrumbs.push({
          name: ctx.translate('MAKE_PAYMENT'),
          header: ctx.translate('BILLING')
        });
      } else if (isEnableAutoRenew) {
        ctx.state.breadcrumbs.pop();
        ctx.state.breadcrumbs.push({
          name: ctx.translate('ENABLE_AUTO_RENEW'),
          header: ctx.translate('BILLING')
        });
      }

      // (the page says how long the plan has been past due)
      ctx.state.pastDueDuration = getPastDueDuration(ctx);

      return ctx.render('my-account/domains/billing');
    }

    if (
      isCrossSiteRequest(ctx) &&
      !isSANB(ctx.query.session_id) &&
      !isSANB(ctx.query.paypal_order_id) &&
      !isSANB(ctx.query.paypal_subscription_id)
    ) {
      askToConfirmPlanChange(ctx, redirectTo);
      return;
    }

    // set/upgrade the user or domain's plan
    if (isAccountUpgrade) {
      ctx.state.user.plan = ctx.query.plan;
      try {
        await Domains.ensureUserHasValidPlan(ctx.state.user, ctx.locale);
      } catch (err) {
        // if it was a redirect from stripe or paypal
        // otherwise if it wasn't then flash and error
        if (
          isSANB(ctx.query.session_id) ||
          isSANB(ctx.query.paypal_order_id) ||
          isSANB(ctx.query.paypal_subscription_id)
        ) {
          ctx.logger.fatal(err);
          ctx.flash('error', err.message);
        } else {
          throw err;
        }
      }
    } else if (!isMakePayment && !isEnableAutoRenew) {
      domain.plan = ctx.query.plan;
    }

    //
    // stripe
    //
    // NOTE: we don't refund the user since we can catch errors as they happen
    //       and stripe doesn't refund transaction fees, so it's better to
    //       handle this manually since it's such a rare edge case rather than
    //       have an automated refund here if some error were to occur
    //
    if (isSANB(ctx.query.session_id)) {
      // if the querystring contained a Stripe checkout session ID then verify it and upgrade user
      const session = await stripe.checkout.sessions.retrieve(
        ctx.query.session_id
      );

      // validate session exists
      if (!session) throw ctx.translateError('UNKNOWN_ERROR');

      // checkout sessions are always created for the user's own Stripe
      // customer, so a session of any other customer (e.g. one paid by
      // another account) is refused and nothing on the user is changed
      if (
        !isSANB(ctx.state.user[config.userFields.stripeCustomerID]) ||
        session.customer !== ctx.state.user[config.userFields.stripeCustomerID]
      )
        throw ctx.translateError('UNKNOWN_ERROR');

      // <https://github.com/stripe/stripe-node/issues/1796>
      // ctx.logger.info('stripe.checkout.sessions.retrieve', { session });

      // if the session was still in setup mode then it's an obvious error
      if (
        !['paid', 'unpaid', 'no_payment_required'].includes(
          session.payment_status
        )
      )
        throw ctx.translateError('UNKNOWN_ERROR');

      if (session.payment_status === 'no_payment_required')
        throw ctx.translateError('UNKNOWN_ERROR');

      // if payment status was not paid then then it must be an async payment (e.g. bank debit)
      // and we will email them once the payment has been processed and their plan is upgraded
      if (session.payment_status === 'unpaid') {
        const err = ctx.translateError('ASYNC_PAYMENT');
        err.is_success = true;
        throw err;
      }

      if (
        await isReplayedCheckout(
          ctx,
          [
            { stripe_session_id: session.id },
            isSANB(session.payment_intent) && {
              stripe_payment_intent_id: session.payment_intent
            },
            isSANB(session.subscription) && {
              [config.userFields.stripeSubscriptionID]: session.subscription
            },
            isSANB(session.client_reference_id) && {
              reference: session.client_reference_id
            }
          ],
          originalPlanSetAt
        )
      ) {
        leaveReplayedCheckout(ctx, redirectTo);
        return;
      }

      // if they upgraded their plan then store it on the user object
      if (!isMakePayment && !isEnableAutoRenew)
        ctx.state.user.plan = ctx.query.plan;

      // look at the line items
      const lineItems = await stripe.checkout.sessions.listLineItems(
        session.id
      );

      if (!Array.isArray(lineItems.data) || lineItems.data.length !== 1)
        throw ctx.translateError('UNKNOWN_ERROR');

      // look up the product associated with the line item
      // (it should match ctx.query.plan but this is a safeguard)
      const productToPlan = STRIPE_PRODUCTS[lineItems.data[0].price.product];

      if (
        !isSANB(productToPlan) ||
        !['team', 'enhanced_protection'].includes(productToPlan)
      )
        throw ctx.translateError('UNKNOWN_ERROR');

      // if the plan doesn't match the querystring throw an error (safeguard)
      if (productToPlan !== ctx.query.plan)
        throw ctx.translateError('UNKNOWN_ERROR');

      const type =
        session.mode === 'subscription' ? 'subscription' : 'one-time';
      const mapping = STRIPE_MAPPING[ctx.query.plan][type];
      const key = _.keys(mapping).find(
        (key) =>
          STRIPE_MAPPING[ctx.query.plan][type][key] ===
          lineItems.data[0].price.id
      );
      if (!isSANB(key)) throw ctx.translateError('UNKNOWN_ERROR');

      const now = new Date();

      let paymentIntent;
      let method = 'unknown';
      let expMonth;
      let expYear;
      let last4;
      let paymentIntentId;
      let invoiceId;
      let isApplePay = false;
      let isGooglePay = false;
      let subscription;

      try {
        if (session.payment_intent) {
          paymentIntentId = session.payment_intent;
          paymentIntent = await stripe.paymentIntents.retrieve(
            session.payment_intent
          );

          if (!paymentIntent) throw ctx.translateError('UNKNOWN_ERROR');

          // check payment intent status (must be successful)
          if (paymentIntent.status !== 'succeeded') {
            // remove the Payment on our side if any that corresponds to this intent
            const payment = await Payments.findOne({
              user: ctx.state.user._id,
              stripe_payment_intent_id: paymentIntent.id
            });
            if (payment) {
              // remove the payment from our side
              await payment.remove();
              // find and save the associated user
              // so that their plan_expires_at gets updated
              await ctx.state.user.save();
            }

            throw invalidPaymentIntent(ctx);
          }

          if (paymentIntent.invoice) invoiceId = paymentIntent.invoice;

          const paymentMethod = await stripe.paymentMethods.retrieve(
            paymentIntent.payment_method
          );

          if (!paymentMethod) throw ctx.translateError('UNKNOWN_ERROR');

          if (paymentMethod.type === 'card') {
            ({
              brand: method,
              exp_month: expMonth,
              exp_year: expYear,
              last4
            } = paymentMethod.card);
            if (_.isObject(paymentMethod.card.wallet)) {
              if (paymentMethod.card.wallet.type === 'apple_pay')
                isApplePay = true;
              else if (paymentMethod.card.wallet.type === 'google_pay')
                isGooglePay = true;
            }
          } else {
            method = paymentMethod.type;
          }
        } else if (session.subscription) {
          subscription = await stripe.subscriptions.retrieve(
            session.subscription
          );

          if (!subscription) throw ctx.translateError('UNKNOWN_ERROR');

          // if there is no payment_intent then that must mean it
          // was a subscription that starts in the future and we
          // can also validate that this is the case by the status
          // `subscription.status` will be equal to "trialing"
          if (subscription.status !== 'trialing') {
            //
            // NOTE: subscription has a `latest_invoice` property we could also use
            //       (but this is most likely the most accurate way to do this)
            //

            const invoices = await stripe.invoices.list({
              limit: 100, // it'd be impossible for a customer to hit this (at least right now)
              customer: session.customer,
              subscription: subscription.id
            });

            // never would happen but just having it here
            if (invoices.has_more) {
              // <https://github.com/stripe/stripe-node/issues/1796>
              // ctx.logger.fatal(new Error('Invoices had more', { session }));
            } else {
              invoices.data = _.sortBy(invoices.data, 'created');

              if (
                !invoices ||
                !invoices.data ||
                !invoices.data[0] ||
                !invoices.data[0].id ||
                !invoices.data[0].payment_intent
              )
                throw ctx.translateError('UNKNOWN_ERROR');

              invoiceId = invoices.data[0].id;
              paymentIntentId = invoices.data[0].payment_intent;

              paymentIntent = await stripe.paymentIntents.retrieve(
                invoices.data[0].payment_intent
              );

              if (!paymentIntent) throw ctx.translateError('UNKNOWN_ERROR');

              // check payment intent status (must be successful)
              if (paymentIntent.status !== 'succeeded') {
                // remove the Payment on our side if any that corresponds to this intent
                const payment = await Payments.findOne({
                  user: ctx.state.user._id,
                  stripe_payment_intent_id: paymentIntent.id
                });
                if (payment) {
                  // remove the payment from our side
                  await payment.remove();
                  // find and save the associated user
                  // so that their plan_expires_at gets updated
                  await ctx.state.user.save();
                }

                throw invalidPaymentIntent(ctx);
              }

              const paymentMethod = await stripe.paymentMethods.retrieve(
                paymentIntent.payment_method
              );

              if (!paymentMethod) throw ctx.translateError('UNKNOWN_ERROR');

              if (paymentMethod.type === 'card') {
                ({
                  brand: method,
                  exp_month: expMonth,
                  exp_year: expYear,
                  last4
                } = paymentMethod.card);
                if (_.isObject(paymentMethod.card.wallet)) {
                  if (paymentMethod.card.wallet.type === 'apple_pay')
                    isApplePay = true;
                  else if (paymentMethod.card.wallet.type === 'google_pay')
                    isGooglePay = true;
                }
              } else {
                method = paymentMethod.type;
              }
            }
          }
        }
      } catch (err) {
        // a payment that did not succeed is refused (not only reported to
        // admins), otherwise the plan below would still be credited
        if (err.code === 'INVALID_PAYMENT_INTENT') throw err;
        ctx.logger.fatal(err);
        // email admins here
        emailHelper({
          template: 'alert',
          message: {
            to: config.alertsEmail,
            subject: paymentIntent
              ? `Error retrieving Stripe Payment Method ID ${paymentIntent.payment_method} for ${ctx.state.user.email}`
              : `Stripe Payment Intent/Method Error for ${ctx.state.user.email}`
          },
          locals: {
            message: `<pre><code>${encode(
              safeStringify(parseErr(err), null, 2)
            )}</code></pre>`
          }
        })
          .then()
          .catch((err) => ctx.logger.fatal(err));
      }

      // if for whatever reason they never had a plan set at date then set one
      if (!_.isDate(ctx.state.user[config.userFields.planSetAt]))
        ctx.state.user[config.userFields.planSetAt] = paymentIntent
          ? dayjs.unix(paymentIntent.created).toDate()
          : now;

      // if they're just making a one time payment we want to simply add to their account
      if (!isMakePayment && !isEnableAutoRenew) {
        // set planSetAt (since we're changing plans or making an upgrade/change to the plan)
        ctx.state.user[config.userFields.planSetAt] = paymentIntent
          ? dayjs.unix(paymentIntent.created).toDate()
          : now;
      }

      if (subscription) {
        // if user already has a subscription then switch them and cancel the old one
        // (in case webhook ran faster than redirect)
        if (
          isSANB(ctx.state.user[config.userFields.stripeSubscriptionID]) &&
          ctx.state.user[config.userFields.stripeSubscriptionID] !==
            subscription.id
        ) {
          try {
            await stripe.subscriptions.del(
              ctx.state.user[config.userFields.stripeSubscriptionID]
            );
          } catch (err) {
            ctx.logger.fatal(err);
            // email admins here
            emailHelper({
              template: 'alert',
              message: {
                to: config.alertsEmail,
                subject: `Error deleting Stripe subscription ID ${
                  ctx.state.user[config.userFields.stripeSubscriptionID]
                } for ${ctx.state.user.email}`
              },
              locals: {
                message: `<pre><code>${encode(
                  safeStringify(parseErr(err), null, 2)
                )}</code></pre>`
              }
            })
              .then()
              .catch((err) => ctx.logger.fatal(err));
          }
        }

        // save the new subscription ID to their account (so they can 1-click cancel subscriptions)
        ctx.state.user[config.userFields.stripeSubscriptionID] =
          subscription.id;
      }

      //
      // we only want to create or find an existing payment
      // if it was not a subscription
      // OR not a subscription trial
      //
      if (!subscription || subscription.status !== 'trialing') {
        try {
          //
          // NOTE: we don't want to re-create the payment if the stripe webhook already did
          //
          const $or = [
            {
              user: ctx.state.user._id,
              stripe_session_id: session.id
            }
          ];
          if (invoiceId)
            $or.push({
              user: ctx.state.user._id,
              stripe_invoice_id: invoiceId
            });
          if (paymentIntentId)
            $or.push({
              user: ctx.state.user._id,
              stripe_payment_intent_id: paymentIntentId
            });
          if (session.client_reference_id)
            $or.push({
              user: ctx.state.user._id,
              reference: session.client_reference_id
            });
          let payment = await Payments.findOne({ $or });
          if (payment) {
            ctx.logger.info('stripe payment existed', { payment });
          } else {
            try {
              payment = await Payments.create({
                user: ctx.state.user._id,
                reference: session.client_reference_id,
                amount: session.amount_total,
                method,
                exp_month: expMonth,
                exp_year: expYear,
                last4,
                stripe_session_id: session.id,
                stripe_payment_intent_id: paymentIntentId,
                duration: ms(key),
                plan: ctx.query.plan,
                kind: subscription ? 'subscription' : 'one-time',
                invoice_at: paymentIntent
                  ? dayjs.unix(paymentIntent.created).toDate()
                  : now,
                stripe_invoice_id: invoiceId,
                stripe_subscription_id: subscription?.id,
                is_apple_pay: isApplePay,
                is_google_pay: isGooglePay,
                stack: new Error('stack').stack
              });
              // log the payment just for sanity
              ctx.logger.info('stripe payment created', { payment });
            } catch (err) {
              if (err.code === 11000 || err.code === 'PAYMENT_ALREADY_EXISTS') {
                ctx.logger.warn(
                  `Duplicate stripe payment prevented for payment_intent ${paymentIntentId} (concurrent creation race)`
                );
                payment = await Payments.findOne({
                  user: ctx.state.user._id,
                  stripe_payment_intent_id: paymentIntentId
                });
                if (!payment) throw err;
              } else {
                throw err;
              }
            }
          }

          //
          // RACE CONDITION FIX (Stripe): After finding or creating the payment,
          // sync planSetAt to the payment's invoice_at for first-time plan changes.
          //
          // Why: The redirect handler and Stripe webhook can race. If the webhook
          // runs first, it creates the payment and sets planSetAt. Then the redirect
          // runs with a stale in-memory user and overwrites planSetAt with a
          // potentially different timestamp (e.g. `new Date()` vs PayPal/Stripe's
          // `created` timestamp). If planSetAt ends up even 1ms after invoice_at,
          // the payment is excluded from the planExpiresAt calculation in the
          // User model pre-save hook (which filters payments where
          // invoice_at >= planSetAt), making the plan appear expired.
          //
          // Safety: This ONLY runs for first-time plan changes (!isMakePayment &&
          // !isEnableAutoRenew). For subsequent payments (make-payment,
          // enable-auto-renew), planSetAt is never touched — those payments
          // always have invoice_at after planSetAt by definition.
          //
          if (payment && !isMakePayment && !isEnableAutoRenew) {
            const paymentInvoiceAt = new Date(payment.invoice_at);
            const currentPlanSetAt =
              ctx.state.user[config.userFields.planSetAt];
            if (
              _.isDate(currentPlanSetAt) &&
              paymentInvoiceAt.getTime() < new Date(currentPlanSetAt).getTime()
            ) {
              ctx.logger.info('stripe planSetAt race condition fix', {
                old_plan_set_at: currentPlanSetAt,
                new_plan_set_at: paymentInvoiceAt
              });
              ctx.state.user[config.userFields.planSetAt] = paymentInvoiceAt;
            }
          }
        } catch (err) {
          ctx.logger.fatal(err);
          // email admins here
          emailHelper({
            template: 'alert',
            message: {
              to: config.alertsEmail,
              subject: `Error retrieving/creating stripe payment for ${ctx.state.user.email}`
            },
            locals: {
              message: `<pre><code>${encode(
                safeStringify(parseErr(err), null, 2)
              )}</code></pre>`
            }
          })
            .then()
            .catch((err) => ctx.logger.fatal(err));
        }
      }

      // save the user
      try {
        await ctx.state.user.save();
      } catch (err) {
        ctx.logger.fatal(err);
        // email admins here
        emailHelper({
          template: 'alert',
          message: {
            to: config.alertsEmail,
            subject: `Error saving user for ${ctx.state.user.email}`
          },
          locals: {
            message: `<pre><code>${encode(
              safeStringify(parseErr(err), null, 2)
            )}</code></pre>`
          }
        })
          .then()
          .catch((err) => ctx.logger.fatal(err));
      }

      //
      // send the user an email that they successfully enabled auto-renew
      // and also inform them when they will be first billed
      // (by leveraging `subscription.billing_cycle_anchor` (unix timestamp))
      //
      if (subscription && subscription.status === 'trialing') {
        const subject = striptags(
          ctx.translate(
            'AUTO_RENEW_STARTS',
            dayjs.unix(subscription.billing_cycle_anchor).format('M/D/YY')
          )
        );
        const message = ctx.translate('AUTO_RENEW_ENABLED');
        emailHelper({
          template: 'alert',
          message: {
            to:
              ctx.state.user[config.userFields.receiptEmail] ||
              ctx.state.user.email,
            ...(ctx.state.user[config.userFields.receiptEmail]
              ? { cc: ctx.state.user.email }
              : {}),
            subject
          },
          locals: {
            user: ctx.state.user.toObject(),
            message
          }
        })
          .then()
          .catch((err) => ctx.logger.fatal(err));
      }

      // cancel the user's paypal subscription if they had one
      // and if the session.mode was equal to subscription
      if (
        subscription &&
        isSANB(ctx.state.user[config.userFields.paypalSubscriptionID])
      ) {
        try {
          const agent = await paypalAgent();
          await agent.post(
            `/v1/billing/subscriptions/${
              ctx.state.user[config.userFields.paypalSubscriptionID]
            }/cancel`
          );
          ctx.state.user[config.userFields.paypalSubscriptionID] = undefined;
          await ctx.state.user.save();
        } catch (err) {
          ctx.logger.fatal(err);
          // email admins here
          emailHelper({
            template: 'alert',
            message: {
              to: config.alertsEmail,
              subject: `Error deleting PayPal subscription ID ${
                ctx.state.user[config.userFields.paypalSubscriptionID]
              } for ${ctx.state.user.email}`
            },
            locals: {
              message: `<pre><code>${encode(
                safeStringify(parseErr(err), null, 2)
              )}</code></pre>`
            }
          })
            .then()
            .catch((err) => ctx.logger.fatal(err));
        }
      }
    }

    //
    // paypal (one-time payment)
    //
    if (isSANB(ctx.query.paypal_order_id)) {
      const agent = await paypalAgent();
      const { body } = await agent.get(
        `/v2/checkout/orders/${encodeURIComponent(ctx.query.paypal_order_id)}`
      );
      if (
        !_.isObject(body) ||
        body.intent !== 'CAPTURE' ||
        !['APPROVED', 'COMPLETED'].includes(body.status) ||
        !_.isArray(body.purchase_units) ||
        _.isEmpty(body.purchase_units) ||
        !_.isObject(body.payer) ||
        !isSANB(body.payer.payer_id)
      )
        throw ctx.translateError('UNKNOWN_ERROR');

      // orders are created with the user's id as `reference_id`,
      // so an order placed by another account cannot be redeemed here
      if (body.purchase_units[0].reference_id !== ctx.state.user.id)
        throw ctx.translateError('UNKNOWN_ERROR');

      if (
        await isReplayedCheckout(
          ctx,
          [{ paypal_order_id: body.id }],
          originalPlanSetAt
        )
      ) {
        leaveReplayedCheckout(ctx, redirectTo);
        return;
      }

      // only an order made here is credited (see `isIssuedPayPalOrder`;
      // one credited already is only looked up again, as when its link is
      // opened later)
      if (
        !(await getPayPalOrderCapture.isIssuedPayPalOrder(
          ctx.client,
          body,
          ctx.state.user.id
        )) &&
        !(await Payments.exists({
          user: ctx.state.user._id,
          paypal_order_id: body.id
        }))
      )
        throw ctx.translateError('UNKNOWN_ERROR');

      // store customer
      ctx.state.user[config.userFields.paypalPayerID] = body.payer.payer_id;

      // validate plans matched up
      if (
        !['team', 'enhanced_protection'].includes(
          body.purchase_units[0].custom_id.toLowerCase()
        ) ||
        body.purchase_units[0].custom_id.toLowerCase() !== ctx.query.plan
      )
        throw ctx.translateError('UNKNOWN_ERROR');

      // if they upgraded their plan then store it on the user object
      if (!isMakePayment && !isEnableAutoRenew)
        ctx.state.user.plan = ctx.query.plan;

      // we will take the amount and divide it by the cost per the custom_id
      // in order to determine the duration the customer purchased/added
      // (the amount the order charges, not the price it gives its item)
      const amount = getPayPalOrderCapture.getPayPalOrderAmount(
        body,
        ctx.query.plan
      );
      const months = Math.round(amount / (ctx.query.plan === 'team' ? 9 : 3));
      if (!_.isFinite(months) || months < 1)
        throw ctx.translateError('UNKNOWN_ERROR');

      let now = new Date();
      if (body.create_time) {
        now = new Date(body.create_time);
      } else if (
        body?.purchase_units?.[0]?.payments?.captures?.[0]?.create_time
      ) {
        now = new Date(body.purchase_units[0].payments.captures[0].create_time);
      }

      if (!_.isDate(now)) now = new Date();

      // if for whatever reason they never had a plan set at date then set one
      if (!_.isDate(ctx.state.user[config.userFields.planSetAt]))
        ctx.state.user[config.userFields.planSetAt] = now;

      // if they're just making a one time payment we want to simply add to their account
      if (!isMakePayment && !isEnableAutoRenew) {
        // set planSetAt (since we're changing plans or making an upgrade/change to the plan)
        ctx.state.user[config.userFields.planSetAt] = now;
      }

      let captured;

      // capture the user's payment (towards the end in case something else went wrong)
      // Use retry logic for PayPal capture operations due to infrastructure delays
      try {
        await retryPayPalRequest(
          async () => {
            const agent1 = await paypalAgent();
            const response = await agent1.post(
              `/v2/checkout/orders/${body.id}/capture`
            );
            captured = response.body;
          },
          {
            retries: 3,
            additionalStatusCodes: [404], // PayPal infrastructure delays cause 404s
            calculateDelay: (count) => Math.round(1000 * 2 ** count) // 2s, 4s, 8s
          }
        );
      } catch (err) {
        ctx.logger.warn(err, {
          paypal_order_id: body.id,
          user_email: ctx.state.user.email,
          retry_count: err.retryCount || 0,
          max_retries: err.maxRetries || 0
        });

        // Only email admins for non-422 errors and include retry information
        if (!err.status || err.status !== 422) {
          const isRetryExhausted = err.retryCount >= (err.maxRetries || 0);
          emailHelper({
            template: 'alert',
            message: {
              to: config.alertsEmail,
              subject: `${
                isRetryExhausted ? 'CRITICAL: ' : ''
              }Error while capturing PayPal order payment for ${
                ctx.state.user.email
              }${isRetryExhausted ? ' (Retries Exhausted)' : ''}`
            },
            locals: {
              message: `<pre><code>PayPal Order ID: ${body.id}
User Email: ${ctx.state.user.email}
Retry Count: ${err.retryCount || 0}/${err.maxRetries || 0}
Error Status: ${err.status || err.statusCode || 'Unknown'}

${encode(safeStringify(parseErr(err), null, 2))}</code></pre>`
            }
          })
            .then()
            .catch((err) => ctx.logger.fatal(err));
        }
      }

      // only credit the plan once the order was paid (a declined capture
      // leaves the order APPROVED, and one already captured by the webhook
      // is COMPLETED when looked up again)
      const capture = await getPayPalOrderCapture(
        body.id,
        captured,
        amount,
        body.purchase_units[0].payee?.merchant_id
      );
      if (!capture) throw ctx.translateError('INVALID_PAYMENT_INTENT');

      // parse the transaction id
      const transactionId = capture.id;

      try {
        //
        // NOTE: we don't want to re-create the payment if the paypal webhook already did
        //
        const $or = [
          {
            user: ctx.state.user._id,
            paypal_order_id: body.id
          },
          {
            user: ctx.state.user._id,
            reference: body.purchase_units[0].invoice_id
          }
        ];
        if (transactionId)
          $or.push({
            user: ctx.state.user._id,
            paypal_transaction_id: transactionId
          });
        let payment = await Payments.findOne({ $or });
        if (payment) {
          ctx.logger.info('paypal payment existed', { payment });
        } else {
          try {
            payment = await Payments.create({
              user: ctx.state.user._id,
              reference: body.purchase_units[0].invoice_id,
              amount: Number.parseInt(amount * 100, 10), // convert to cents for consistency with stripe
              method: 'paypal',
              duration:
                months >= 12
                  ? ms(`${Math.round(months / 12)}y`)
                  : ms(`${Math.round(months * 30)}d`),
              plan: ctx.query.plan,
              kind: 'one-time',
              paypal_order_id: body.id,
              paypal_transaction_id: transactionId,
              invoice_at: now,
              stack: new Error('stack').stack
            });
            // log the payment just for sanity
            ctx.logger.info('paypal payment created', { payment });
          } catch (err) {
            // Handle duplicate key error from unique index on paypal_order_id
            // (race condition: webhook handler created the payment concurrently)
            if (err.code === 11000 || err.code === 'PAYMENT_ALREADY_EXISTS') {
              ctx.logger.warn(
                'paypal duplicate payment detected in redirect, fetching existing',
                {
                  paypal_order_id: body.id
                }
              );
              payment = await Payments.findOne({ $or });
              if (!payment) throw err; // re-throw if we truly can't find it
            } else {
              throw err;
            }
          }
        }

        //
        // RACE CONDITION FIX (PayPal one-time): After finding or creating the
        // payment, sync planSetAt to the payment's invoice_at for first-time
        // plan changes. See the Stripe section above for the full explanation.
        //
        // Safety: Guarded by !isMakePayment && !isEnableAutoRenew.
        //
        if (payment && !isMakePayment && !isEnableAutoRenew) {
          const paymentInvoiceAt = new Date(payment.invoice_at);
          const currentPlanSetAt = ctx.state.user[config.userFields.planSetAt];
          if (
            _.isDate(currentPlanSetAt) &&
            paymentInvoiceAt.getTime() < new Date(currentPlanSetAt).getTime()
          ) {
            ctx.logger.info('paypal one-time planSetAt race condition fix', {
              old_plan_set_at: currentPlanSetAt,
              new_plan_set_at: paymentInvoiceAt
            });
            ctx.state.user[config.userFields.planSetAt] = paymentInvoiceAt;
          }
        }
      } catch (err) {
        ctx.logger.fatal(err);
        // email admins here
        emailHelper({
          template: 'alert',
          message: {
            to: config.alertsEmail,
            subject: `Error retrieving/creating paypal payment for ${ctx.state.user.email}`
          },
          locals: {
            message: `<pre><code>${encode(
              safeStringify(parseErr(err), null, 2)
            )}</code></pre>`
          }
        })
          .then()
          .catch((err) => ctx.logger.fatal(err));
      }

      // save the user
      try {
        await ctx.state.user.save();
      } catch (err) {
        ctx.logger.fatal(err);
        // email admins here
        emailHelper({
          template: 'alert',
          message: {
            to: config.alertsEmail,
            subject: `Error saving user for ${ctx.state.user.email}`
          },
          locals: {
            message: `<pre><code>${encode(
              safeStringify(parseErr(err), null, 2)
            )}</code></pre>`
          }
        })
          .then()
          .catch((err) => ctx.logger.fatal(err));
      }
    }

    //
    // paypal (subscription payment)
    //
    if (isSANB(ctx.query.paypal_subscription_id)) {
      const agent2 = await paypalAgent();
      let { body } = await agent2.get(
        `/v1/billing/subscriptions/${encodeURIComponent(
          ctx.query.paypal_subscription_id
        )}`
      );

      // validate subscription is active (or approved, see below)
      if (
        !_.isObject(body) ||
        !['ACTIVE', 'APPROVED'].includes(body.status) ||
        !isSANB(body.id) ||
        body.id !== ctx.query.paypal_subscription_id ||
        !isSANB(body.plan_id) ||
        !_.isObject(body.subscriber) ||
        !isSANB(body.subscriber.payer_id)
      )
        throw ctx.translateError('UNKNOWN_ERROR');

      // subscriptions are created with the user's id as `custom_id`
      // (older ones have none), so one created by another account is refused
      if (isSANB(body.custom_id) && body.custom_id !== ctx.state.user.id)
        throw ctx.translateError('UNKNOWN_ERROR');

      if (
        await isReplayedCheckout(
          ctx,
          [{ [config.userFields.paypalSubscriptionID]: body.id }],
          originalPlanSetAt
        )
      ) {
        leaveReplayedCheckout(ctx, redirectTo);
        return;
      }

      // a subscription can only ever be credited to one account
      if (
        await Users.exists({
          _id: { $ne: ctx.state.user._id },
          [config.userFields.paypalSubscriptionID]: body.id
        })
      )
        throw ctx.translateError('UNKNOWN_ERROR');

      // validate plans matched up
      const mapping = PAYPAL_PLAN_MAPPING[ctx.query.plan];
      if (!_.isObject(mapping)) throw ctx.translateError('UNKNOWN_ERROR');
      let duration;
      for (const key of Object.keys(mapping)) {
        if (mapping[key] === body.plan_id) {
          duration = key;
          break;
        }
      }

      if (!duration) throw ctx.translateError('UNKNOWN_ERROR');

      //
      // a subscription is made in the browser, so one that starts later
      // than it may (when the plan it renews expires, or else now), is on
      // other terms than its plan's, is not active, or was last paid less
      // than its plan's price, is refused before anything is changed (see
      // `isAsOffered`)
      //
      const latestStart = isEnableAutoRenew
        ? ctx.state.user[config.userFields.planExpiresAt]
        : undefined;

      //
      // PayPal makes a subscription active once its payer agreed to it, as
      // we ask it to (see assets/js/billing.js).  One made in the browser
      // to wait for us instead stays approved: it never charges, while an
      // account with a subscription counts as paying.  So one that is not
      // active yet is made so here (which starts its charges), when it is
      // this account's and on our terms, and looked up again.
      //
      if (
        body.status === 'APPROVED' &&
        body.custom_id === ctx.state.user.id &&
        claimPayPalSubscription.hasOurTerms(body, latestStart)
      ) {
        try {
          await agent2
            .post(`/v1/billing/subscriptions/${body.id}/activate`)
            .send({ reason: 'Approved by the subscriber' });
        } catch (err) {
          ctx.logger.warn(err, { paypal_subscription_id: body.id });
        }

        for (let i = 0; i < 3; i++) {
          ({ body } = await agent2.get(
            `/v1/billing/subscriptions/${encodeURIComponent(
              ctx.query.paypal_subscription_id
            )}`
          ));
          if (body?.status !== 'APPROVED') break;
          await timers.setTimeout(ACTIVATION_DELAY);
        }
      }

      const lastPayment = body?.billing_info?.last_payment?.amount;
      if (
        body?.id !== ctx.query.paypal_subscription_id ||
        !isSANB(body.subscriber?.payer_id) ||
        !claimPayPalSubscription.isAsOffered(body, latestStart) ||
        (lastPayment?.value &&
          (lastPayment.currency_code !== 'USD' ||
            !(
              Number(lastPayment.value) >=
              PAYPAL_MAPPING[ctx.query.plan][duration]
            )))
      )
        throw ctx.translateError('UNKNOWN_ERROR');

      // (and the check above is not atomic with saving the user below)
      if (
        !(await claimPayPalSubscription(ctx.client, body.id, ctx.state.user.id))
      )
        throw ctx.translateError('UNKNOWN_ERROR');

      // if user already has a subscription then switch them and cancel the old one
      // (but don't in case the webhook ran faster than the redirect)
      if (
        isSANB(ctx.state.user[config.userFields.paypalSubscriptionID]) &&
        ctx.state.user[config.userFields.paypalSubscriptionID] !== body.id
      ) {
        try {
          const agent = await paypalAgent();
          await agent.post(
            `/v1/billing/subscriptions/${
              ctx.state.user[config.userFields.paypalSubscriptionID]
            }/cancel`
          );
        } catch (err) {
          ctx.logger.fatal(err);
          // email admins here
          emailHelper({
            template: 'alert',
            message: {
              to: config.alertsEmail,
              subject: `Error deleting PayPal subscription ID ${
                ctx.state.user[config.userFields.paypalSubscriptionID]
              } for ${ctx.state.user.email}`
            },
            locals: {
              message: `<pre><code>${encode(
                safeStringify(parseErr(err), null, 2)
              )}</code></pre>`
            }
          })
            .then()
            .catch((err) => ctx.logger.fatal(err));
        }
      }

      // store customer
      ctx.state.user[config.userFields.paypalPayerID] =
        body.subscriber.payer_id;

      // save the new subscription ID to their account
      ctx.state.user[config.userFields.paypalSubscriptionID] = body.id;

      // if they upgraded their plan then store it on the user object
      if (!isMakePayment && !isEnableAutoRenew)
        ctx.state.user.plan = ctx.query.plan;

      // get the date
      // (never a later one: the plan would count as paid until then)
      let now = new Date(body.start_time);
      if (!(now.getTime() <= Date.now())) now = new Date();

      // set planSetAt (since we're changing plans or making an upgrade/change to the plan)
      if (!isMakePayment && !isEnableAutoRenew) {
        ctx.state.user[config.userFields.planSetAt] = now;
      }

      // these all occur in parallel, but the only one we need to work is saving domain

      //
      // we only want to create or find an existing payment
      // if it was not a subscription trial
      //
      const hasPayment =
        _.isObject(body.billing_info) &&
        _.isObject(body.billing_info.last_payment) &&
        _.isObject(body.billing_info.last_payment.amount) &&
        body.billing_info.last_payment.amount.value;

      if (hasPayment) {
        try {
          // parse the amount for later
          const amount = Number(body.billing_info.last_payment.amount.value);
          if (!_.isFinite(amount) || amount <= 0)
            throw ctx.translateError('UNKNOWN_ERROR');

          //
          // NOTE: we NEED to wait for the transaction to appear because
          //       PayPal yet again has issues with their API...
          //
          // Wait until the transaction appears in PayPal's system
          // instead of using an artificial delay
          //
          let transactionId;
          await pWaitFor(
            async () => {
              const agent = await paypalAgent();
              const { body: { transactions } = {} } = await agent.get(
                `/v1/billing/subscriptions/${
                  body.id
                }/transactions?start_time=${dayjs()
                  .subtract(1, 'day')
                  .toDate()
                  .toISOString()}&end_time=${dayjs()
                  .add(1, 'day')
                  .toDate()
                  .toISOString()}`
              );

              if (Array.isArray(transactions) && transactions.length > 0) {
                transactionId = transactions[0].id;
                if (_.isDate(new Date(transactions[0].time)))
                  now = new Date(transactions[0].time);
                return true;
              }

              return false;
            },
            {
              interval: ms('2s'),
              timeout: ms('30s')
            }
          );

          //
          // NOTE: we don't want to re-create the payment if the paypal webhook already did
          //
          const $or = [
            {
              user: ctx.state.user._id,
              paypal_subscription_id: body.id,
              invoice_at: now
            }
          ];
          if (transactionId)
            $or.push({
              user: ctx.state.user._id,
              paypal_transaction_id: transactionId
            });
          let payment = await Payments.findOne({ $or });
          if (payment) {
            ctx.logger.info('paypal payment existed', { payment });
          } else {
            try {
              payment = await Payments.create({
                user: ctx.state.user._id,
                // NOTE: paypal subscriptions don't allow you to pass a reference
                amount: Number.parseInt(amount * 100, 10), // convert to cents for consistency with stripe
                method: 'paypal',
                duration: ms(duration),
                plan: ctx.query.plan,
                kind: 'subscription',
                paypal_subscription_id: body.id,
                paypal_transaction_id: transactionId,
                invoice_at: now,
                stack: new Error('stack').stack
              });
              // log the payment just for sanity
              ctx.logger.info('paypal payment created', { payment });
            } catch (err) {
              if (err.code === 11000 || err.code === 'PAYMENT_ALREADY_EXISTS') {
                ctx.logger.warn(
                  `Duplicate paypal subscription payment prevented for transaction ${transactionId} (concurrent creation race)`
                );
                payment = await Payments.findOne({ $or });
                if (!payment) throw err;
              } else {
                throw err;
              }
            }
          }

          //
          // RACE CONDITION FIX (PayPal subscription): After finding or creating
          // the payment, sync planSetAt to the payment's invoice_at for
          // first-time plan changes. See the Stripe section above for the full
          // explanation.
          //
          // Safety: Guarded by !isMakePayment && !isEnableAutoRenew.
          //
          if (payment && !isMakePayment && !isEnableAutoRenew) {
            const paymentInvoiceAt = new Date(payment.invoice_at);
            const currentPlanSetAt =
              ctx.state.user[config.userFields.planSetAt];
            if (
              _.isDate(currentPlanSetAt) &&
              paymentInvoiceAt.getTime() < new Date(currentPlanSetAt).getTime()
            ) {
              ctx.logger.info(
                'paypal subscription planSetAt race condition fix',
                {
                  old_plan_set_at: currentPlanSetAt,
                  new_plan_set_at: paymentInvoiceAt
                }
              );
              ctx.state.user[config.userFields.planSetAt] = paymentInvoiceAt;
            }
          }
        } catch (err) {
          ctx.logger.fatal(err);
          // email admins here
          emailHelper({
            template: 'alert',
            message: {
              to: config.alertsEmail,
              subject: `Error retrieving/creating paypal payment for ${ctx.state.user.email}`
            },
            locals: {
              message: `<pre><code>${encode(
                safeStringify(parseErr(err), null, 2)
              )}</code></pre>`
            }
          })
            .then()
            .catch((err) => ctx.logger.fatal(err));
        }
      }

      // save the user
      try {
        await ctx.state.user.save();
      } catch (err) {
        ctx.logger.fatal(err);
        // email admins here
        emailHelper({
          template: 'alert',
          message: {
            to: config.alertsEmail,
            subject: `Error saving user for ${ctx.state.user.email}`
          },
          locals: {
            message: `<pre><code>${encode(
              safeStringify(parseErr(err), null, 2)
            )}</code></pre>`
          }
        })
          .then()
          .catch((err) => ctx.logger.fatal(err));
      }

      //
      // send the user an email that they successfully enabled auto-renew
      // and also inform them when they will be first billed
      // (by leveraging `subscription.billing_cycle_anchor` (unix timestamp))
      //
      if (!hasPayment) {
        const subject = striptags(
          ctx.translate(
            'AUTO_RENEW_STARTS',
            dayjs(new Date(body.start_time)).format('M/D/YY')
          )
        );
        const message = ctx.translate('AUTO_RENEW_ENABLED');
        emailHelper({
          template: 'alert',
          message: {
            to:
              ctx.state.user[config.userFields.receiptEmail] ||
              ctx.state.user.email,
            ...(ctx.state.user[config.userFields.receiptEmail]
              ? { cc: ctx.state.user.email }
              : {}),
            subject
          },
          locals: {
            user: ctx.state.user.toObject(),
            message
          }
        })
          .then()
          .catch((err) => ctx.logger.fatal(err));
      }

      // cancel the user's stripe subscription if they had one
      // (since a user shouldn't have both PayPal subscription and Stripe subscription)
      if (isSANB(ctx.state.user[config.userFields.stripeSubscriptionID])) {
        try {
          await stripe.subscriptions.del(
            ctx.state.user[config.userFields.stripeSubscriptionID]
          );
          ctx.state.user[config.userFields.stripeSubscriptionID] = undefined;
          await ctx.state.user.save();
        } catch (err) {
          ctx.logger.fatal(err);
          // email admins here
          emailHelper({
            template: 'alert',
            message: {
              to: config.alertsEmail,
              subject: `Error deleting Stripe subscription ID when user set up PayPal${
                ctx.state.user[config.userFields.stripeSubscriptionID]
              } for ${ctx.state.user.email}`
            },
            locals: {
              message: `<pre><code>${encode(
                safeStringify(parseErr(err), null, 2)
              )}</code></pre>`
            }
          })
            .then()
            .catch((err) => ctx.logger.fatal(err));
        }
      }
    }

    // save the user or domain's new plan
    //
    // NOTE: we do a double save here on user object which we might not want
    //
    if (isAccountUpgrade || isMakePayment || isEnableAutoRenew)
      await ctx.state.user.save();
    else {
      domain.locale = ctx.locale;
      domain.resolver = ctx.resolver;

      // Set audit metadata for domain update tracking
      domain.__audit_metadata = {
        user: ctx.state.user,
        ip: ctx.ip,
        userAgent: ctx.get('User-Agent')
      };

      ctx.state.domain = await domain.save();
      //
      // NOTE: this logic is the same as `jobs/fix-non-free-users`
      //       (which runs every minute as plans expire, but this is to ensure its real-time)
      //
      // downgrade the user if past due,
      // not on free plan, zero domains on paid plans,
      // and no subscription
      if (
        ctx.state.user.plan !== 'free' &&
        new Date(ctx.state.user[config.userFields.planExpiresAt]).getTime() <
          Date.now() &&
        !isSANB(ctx.state.user[config.userFields.stripeSubscriptionID]) &&
        !isSANB(ctx.state.user[config.userFields.paypalSubscriptionID])
      ) {
        const count = await Domains.countDocuments({
          members: {
            $elemMatch: {
              user: ctx.state.user._id,
              group: 'admin'
            }
          },
          plan: { $in: ['enhanced_protection', 'team'] }
        });
        if (count === 0) {
          ctx.logger.info(`updating to free plan`);
          ctx.state.user.plan = 'free';
          ctx.state.user[config.userFields.planSetAt] = new Date();
          ctx.flash('success', ctx.translate('FREE_PLAN'));
          await ctx.state.user.save();
        }
      }

      // the last paid domain was changed to free, but the account (which is
      // what gets billed) may still be on a paid plan
      if (ctx.query.plan === 'free')
        askToDowngradeAccount = await shouldAskToDowngradeAccount(ctx);
    }

    // if ctx.query.plan was free and it was an account billing change
    // then we know that we need to cancel any necessary subscriptions
    // BUT this must come after the user is saved (due to pre-validation hooks)
    // (we can optimize this later with a `validate()` method being invoked instead of `save()`)
    if (
      isAccountUpgrade &&
      ctx.query.plan === 'free' &&
      (isSANB(ctx.state.user[config.userFields.stripeSubscriptionID]) ||
        isSANB(ctx.state.user[config.userFields.paypalSubscriptionID]))
    ) {
      await Promise.all([
        // stripe
        isSANB(ctx.state.user[config.userFields.stripeSubscriptionID])
          ? (async () => {
              try {
                await stripe.subscriptions.del(
                  ctx.state.user[config.userFields.stripeSubscriptionID]
                );
                // set the current value to null
                ctx.state.user[config.userFields.stripeSubscriptionID] =
                  undefined;
                // save the user again
                await ctx.state.user.save();
              } catch (err) {
                ctx.logger.fatal(err);
                // email admins here
                emailHelper({
                  template: 'alert',
                  message: {
                    to: config.alertsEmail,
                    subject: `Error deleting Stripe subscription ID ${
                      ctx.state.user[config.userFields.stripeSubscriptionID]
                    } for ${ctx.state.user.email}`
                  },
                  locals: {
                    message: `<pre><code>${encode(
                      safeStringify(parseErr(err), null, 2)
                    )}</code></pre>`
                  }
                })
                  .then()
                  .catch((err) => ctx.logger.fatal(err));
              }
            })()
          : Promise.resolve(),
        // paypal
        isSANB(ctx.state.user[config.userFields.paypalSubscriptionID])
          ? (async () => {
              try {
                const agent = await paypalAgent();
                await agent.post(
                  `/v1/billing/subscriptions/${
                    ctx.state.user[config.userFields.paypalSubscriptionID]
                  }/cancel`
                );
              } catch (err) {
                ctx.logger.fatal(err);
                // email admins here
                emailHelper({
                  template: 'alert',
                  message: {
                    to: config.alertsEmail,
                    subject: `Error deleting PayPal subscription ID ${
                      ctx.state.user[config.userFields.paypalSubscriptionID]
                    } for ${ctx.state.user.email}`
                  },
                  locals: {
                    message: `<pre><code>${encode(
                      safeStringify(parseErr(err), null, 2)
                    )}</code></pre>`
                  }
                })
                  .then()
                  .catch((err) => ctx.logger.fatal(err));
              }
            })()
          : Promise.resolve()
      ]);
    }

    //
    // flash message and redirect
    //
    // (a domain's plan change says which domain changed, unless the account
    // was upgraded along with it through a payment, since the account plan
    // is what gets billed and "You have successfully downgraded to the Free
    // Plan" read as if the account no longer was)
    //
    let message;
    if (isMakePayment) message = ctx.translate('ONE_TIME_PAYMENT_SUCCESSFUL');
    else if (isEnableAutoRenew) message = ctx.translate('AUTO_RENEW_ENABLED');
    else if (
      domain &&
      (ctx.state.user.plan === originalPlan || ctx.state.user.plan === 'free')
    )
      message = ctx.translate(
        'DOMAIN_PLAN_CHANGED',
        _.escape(domain.name),
        ctx.translate(ctx.query.plan.toUpperCase())
      );
    else if (
      isAccountUpgrade &&
      ctx.query.plan === 'enhanced_protection' &&
      originalPlan === 'team'
    )
      message = ctx.translate('ENHANCED_PROTECTION_PLAN_DOWNGRADE');
    else message = ctx.translate(`${ctx.query.plan.toUpperCase()}_PLAN`);

    //
    // the question about the account carries the message above in one
    // dialog (flash messages are shown in order of their type, and another
    // "custom" message of this request would put the question first)
    //
    if (askToDowngradeAccount && ctx.accepts('html'))
      flashAskToDowngradeAccount(ctx, message);
    else ctx.flash('success', message);

    //
    // if the user switched plans and were not originally on the free plan then
    // refund the user's last payment completely if it was within 30 days from their plan start date
    //
    if (
      isAccountUpgrade &&
      originalPlan !== 'free' &&
      ctx.query.plan !== originalPlan &&
      dayjs().isBefore(dayjs(originalPlanSetAt).add(30, 'days')) &&
      ctx.state.paymentCount === 0 &&
      ctx.state.paymentIds.length > 0
    ) {
      //
      // refund all payments that the user made
      // on both stripe and/or paypal
      // (find all payments that have invoice_at >= original_plan_set_at)
      // (and invoice_at <= original_plan_set_at + 30 days)
      // (and that were of the same original plan)
      //
      // if the user had any payments in the past before original_plan_set_at
      // then we can assume that they're not a first-time customer (and this does not apply)
      //
      await refundPayments(ctx, ctx.state.paymentIds);
    }
    //
    // NOTE: we render to users in advance the amount of credit users will get awarded
    //       when they switch between Enhanced Protection and Team plans
    //       (that way they don't think they need to pay for another 2 years for example)
    //
    // NOTE: issue new credit to the closest duration or zero
    //       based off the conversion between the paid plans amounts
    //       (we will already handle full refunds if in 30 days above)
    //
    // NOTE: we need this here in case when we deploy anyone was going through checkout
    //
    else if (
      isAccountUpgrade &&
      originalPlan !== 'free' &&
      ctx.query.plan !== 'free' &&
      originalPlan !== ctx.query.plan &&
      ctx.state.conversion[ctx.query.plan].length > 0
    ) {
      try {
        const now = new Date();
        await Payments.create(
          ctx.state.conversion[ctx.query.plan].map((payment) => ({
            ...payment,
            stack: new Error('stack').stack,
            invoice_at: now
          }))
        );
        ctx.flash(
          'success',
          ctx.translate(
            'CONVERSION_SUCCESS',
            dayjs()
              .add(
                _.sumBy(ctx.state.conversion[ctx.query.plan], 'duration'),
                'ms'
              )
              .locale(ctx.locale)
              .fromNow(true)
          )
        );
        await ctx.state.user.save();
      } catch (err) {
        ctx.logger.fatal(err);

        // flash an error message to users that
        // an error occurred while refunding payments
        // and we will follow-up by email
        ctx.flash('error', ctx.translate('CONVERSION_ERROR_OCCURRED'));
        // email admins here (in the background)
        emailHelper({
          template: 'alert',
          message: {
            to: config.alertsEmail,
            subject: `A refund error occurred for ${ctx.state.user.email}`
          },
          locals: {
            message: `<pre><code>${encode(
              safeStringify(parseErr(err), null, 2)
            )}</code></pre>`
          }
        })
          .then()
          .catch((err) => ctx.logger.fatal(err));
      }
    }

    // if the user is upgrading plans and has domains not
    // on the same plan they're upgrading to, then alert them
    // and also send them an email in the background too
    // (not on a downgrade, e.g. Team to Enhanced Protection or to Free,
    // since the message says the account was upgraded)
    if (
      isAccountUpgrade &&
      PLAN_RANKS[ctx.state.user.plan] > PLAN_RANKS[originalPlan]
    ) {
      const domains = ctx.state.domains.filter((domain) => {
        return (
          !domain.is_global &&
          domain.plan !== ctx.state.user.plan &&
          domain.members.some(
            (member) =>
              member.user.id === ctx.state.user.id && member.group === 'admin'
          )
        );
      });
      if (domains.length > 0) {
        const message = ctx.translate(
          'USER_UPGRADED_ACCOUNT_NOT_DOMAINS_MESSAGE'
        );
        const subject = ctx.translate(
          'USER_UPGRADED_ACCOUNT_NOT_DOMAINS_SUBJECT'
        );
        if (ctx.accepts('html')) ctx.flash('warning', message);
        emailHelper({
          template: 'alert',
          message: {
            to: ctx.state.user.email,
            subject
          },
          locals: { user: ctx.state.user.toObject(), message }
        })
          .then()
          .catch((err) => ctx.logger.fatal(err));
      }
    }

    //
    // if there was a bad domain in query from redirect
    // and it was account upgrade, then we should create the domain
    // and also create it with a default alias (and subsequently redirect the user)
    //
    if (isAccountUpgrade && ctx.state.bad_domain) {
      try {
        const domain = await Domains.create({
          members: [{ user: ctx.state.user._id, group: 'admin' }],
          name: ctx.state.bad_domain,
          locale: ctx.locale,
          plan: ctx.state.user.plan,
          resolver: ctx.resolver
        });
        await Aliases.create({
          user: ctx.state.user._id,
          domain: domain._id,
          name: '*',
          recipients: [
            ctx.state.user[config.userFields.defaultForwardingAddress] ||
              ctx.state.user.email
          ],
          locale: ctx.locale
        });
        if (domain.name.startsWith('www.'))
          ctx.flash(
            'error',
            ctx
              .translate('WWW_WARNING')
              .replace(/example.com/g, domain.name.replace('www.', ''))
          );
        // redirect user to the domain to setup forwarding
        redirectTo = ctx.state.l(
          `/my-account/domains/${punycode.toASCII(domain.name)}`
        );
      } catch (err) {
        ctx.logger.fatal(err);
        ctx.flash('error', err.message);
      }
    }

    //
    // if the user was submitting a denylist request
    // then we need to redirect them back to the same page
    //
    if (isAccountUpgrade && ctx.state.denylist) {
      ctx.flash('success', ctx.translate('INSTANT_DENYLIST_AVAILABLE'));
      redirectTo = ctx.state.l(`/denylist?q=${ctx.state.denylist}`);
    }

    // if the user doesn't have any domains yet then redirect them to create a new one
    try {
      const count = await Aliases.countDocuments({
        domain: { $in: ctx.state.domains.map((d) => d._id) },
        user: ctx.state.user._id
      });
      if (count === 0 && !(domain && isFromBillingPage(ctx)))
        redirectTo = ctx.state.l('/my-account/domains/new');
    } catch (err) {
      ctx.logger.fatal(err);
    }

    if (ctx.accepts('html')) ctx.redirect(redirectTo);
    else ctx.body = { redirectTo };
  } catch (err) {
    ctx.logger.fatal(err);

    // TODO: suppress bugs here (e.g. redis/mongo with gateway error)

    if (ctx.accepts('html')) {
      ctx.flash(err.is_success ? 'success' : 'error', err.message);
      return ctx.redirect(redirectTo);
    }

    throw err;
  }
}

//
// One plan change of a user at a time. Requests sent together (a double
// click, or a script) each loaded the plan as it was before, so each one
// gave the conversion credit for the remaining time; the credits added up.
// A request that waited for another one, and finds the plan changed since
// it was loaded, goes on with the user as it is now.
//
const PLAN_CHANGE_LOCK_MS = ms('2m');
// (shorter than the request timeout, so a request that waited does not
// change the plan after the user was shown a timeout)
const PLAN_CHANGE_WAIT_MS = ms('15s');
// (deletes the lock only when it is still the one this request took)
const RELEASE_LOCK = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) end return 0`;

function isPlanChange(ctx) {
  return (
    isSANB(ctx.query.session_id) ||
    isSANB(ctx.query.paypal_order_id) ||
    isSANB(ctx.query.paypal_subscription_id) ||
    (isSANB(ctx.query.plan) && ctx.query.plan !== ctx.state.user.plan)
  );
}

function getPlanSetAt(user) {
  const value = user[config.userFields.planSetAt];
  // (the schema default, which a lean read leaves out)
  return _.isDate(value) || isSANB(value)
    ? new Date(value).getTime()
    : user._id.getTimestamp().getTime();
}

async function retrieveDomainBillingOnePlanChange(ctx) {
  if (!ctx.client || !ctx.state.user || !isPlanChange(ctx))
    return retrieveDomainBilling(ctx);

  const key = `plan_change_lock:${ctx.state.user.id}`;
  const token = `${Date.now()}:${Math.random()}`;
  let locked = false;
  try {
    await pWaitFor(
      async () => {
        try {
          locked = Boolean(
            await ctx.client.set(key, token, 'PX', PLAN_CHANGE_LOCK_MS, 'NX')
          );
          return locked;
        } catch (err) {
          // (without Redis the payment a user returns with is still applied)
          ctx.logger.fatal(err);
          return true;
        }
      },
      { interval: 250, timeout: PLAN_CHANGE_WAIT_MS }
    );
  } catch {
    // (another plan change of the user is still being made: Billing shows
    // it once it is done, as a page opened again would)
    const redirectTo = ctx.state.l('/my-account/billing');
    if (ctx.accepts('html')) ctx.redirect(redirectTo);
    else ctx.body = { redirectTo };
    return;
  }

  try {
    if (locked) {
      const fresh = await Users.findById(ctx.state.user._id)
        .select(`_id plan ${config.userFields.planSetAt}`)
        .lean();
      //
      // (the plan changed since the user was loaded, by another request or
      // a payment webhook: the request goes on with the user as it is now,
      // the same as when it was opened after that change, so it does not
      // convert the time the other change already converted)
      //
      if (
        fresh &&
        (fresh.plan !== ctx.state.user.plan ||
          getPlanSetAt(fresh) !== getPlanSetAt(ctx.state.user))
      ) {
        const user = await Users.findOne({ id: ctx.state.user.id });
        if (user) ctx.state.user = user;
      }
    }

    return await retrieveDomainBilling(ctx);
  } finally {
    if (locked) {
      try {
        await ctx.client.eval(RELEASE_LOCK, 1, key, token);
      } catch (err) {
        ctx.logger.fatal(err);
      }
    }
  }
}

module.exports = retrieveDomainBillingOnePlanChange;
