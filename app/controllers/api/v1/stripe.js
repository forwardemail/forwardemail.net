/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { setTimeout } = require('node:timers/promises');
const Boom = require('@hapi/boom');
const dayjs = require('dayjs-with-plugins');
const humanize = require('humanize-string');
const isSANB = require('is-string-and-not-blank');
const ms = require('ms');
const parseErr = require('parse-err');
const pMapSeries = require('p-map-series');
const titleize = require('titleize');
const safeStringify = require('fast-safe-stringify');
const { encode } = require('html-entities');
const _ = require('#helpers/lodash');
const { Users, Domains } = require('#models');
const config = require('#config');
const env = require('#config/env');
const emailHelper = require('#helpers/email');
const getActiveStripeSubscriptions = require('#helpers/get-active-stripe-subscriptions');

const { ACTIVE_STRIPE_SUBSCRIPTION_STATUSES } = getActiveStripeSubscriptions;
const acquireStripeWebhookEvent = require('#helpers/acquire-stripe-webhook-event');
const logger = require('#helpers/logger');
const syncStripePaymentIntent = require('#helpers/sync-stripe-payment-intent');
const stripe = require('#helpers/stripe');

const { STRIPE_PRODUCTS } = config.payments;

//
// Acquire a Redis-based distributed lock for a payment intent ID.
// Prevents concurrent webhook events (e.g. charge.succeeded + payment_intent.succeeded)
// from creating duplicate payments for the same Stripe payment intent.
// Returns true if lock was acquired, false if another handler is already processing it.
//
async function acquirePaymentIntentLock(ctx, paymentIntentId) {
  if (!ctx.client || !isSANB(paymentIntentId)) return true; // fail-open
  try {
    const lockKey = `stripe_pi_lock:${paymentIntentId}`;
    const result = await ctx.client.set(lockKey, '1', 'PX', ms('5m'), 'NX');
    return result === 'OK';
  } catch (err) {
    // If Redis is unavailable, fail-open (allow processing)
    ctx.logger.warn('Redis lock acquisition failed for payment intent', {
      paymentIntentId,
      err
    });
    return true;
  }
}

async function processEvent(ctx, event) {
  //
  // handle the events
  // <https://stripe.com/docs/cli/trigger#trigger-event>
  //
  switch (event.type) {
    //
    // NOTE: due to unprecedented Stripe credit card fraud (which Stripe has refused to help mitigate)
    //       we've implemented our own logic here to prevent fraud (user's doing client-side attacks with generated numbers)
    //       <https://docs.stripe.com/disputes/prevention/card-testing>
    //
    // prevent fraud by checking for users with 5+ failed charges in < 30 days
    // with zero verified domains on their account and/or unverified email address
    // ban user and notify admins, and refund all other charges from them
    //
    case 'charge.failed': {
      // Exit early if it wasn't a charge failure
      if (event?.data?.object?.object !== 'charge') {
        break;
      }

      if (typeof event?.data?.object?.customer !== 'string') {
        throw new TypeError('Charge did not have customer');
      }

      const user = await Users.findOne({
        [config.userFields.stripeCustomerID]: event.data.object.customer
      });
      if (!user) {
        throw new Error('User did not exist for customer');
      }

      // <https://docs.stripe.com/api/charges/list>
      const charges = await stripe.charges.list({
        customer: event.data.object.customer,
        created: {
          gte: dayjs().subtract(1, 'month').unix() // Only search last 30 days to prevent false positives
        }
      });

      const filtered = charges.data.filter(
        (d) => d.status === 'failed' && d.failure_code === 'card_declined'
      );

      // If not more than 5 then return early
      if (filtered.length < 5) {
        break;
      }

      // TODO: we may want to use payment methods count here too instead of just failed charges
      //       (see `jobs/stripe/fraud-check.js` which uses this approach on a recurring basis)

      // if user had verified domains then alert admins
      // otherwise ban the user and refund all their payments
      const count = await Domains.countDocuments({
        members: {
          $elemMatch: {
            user: user._id,
            group: 'admin'
          }
        },
        plan: { $in: ['enhanced_protection', 'team'] },
        has_txt_record: true
      });

      if (!user.is_banned) {
        const subject = `${user.email} - ${event.data.object.customer} - ${filtered.length} declined charges and ${count} verified domains`;
        emailHelper({
          template: 'alert',
          message: {
            to: config.alertsEmail,
            subject: `${
              count > 0
                ? 'Potential Fraud to Investigate'
                : 'Banned User for Fraud Alert'
            }: ${subject}`
          },
          locals: {
            message: `<p><a href="https://dashboard.stripe.com/customers/${event.data.object.customer}" class="btn btn-dark btn-lg" target="_blank" rel="noopener noreferrer">Review Stripe Customer</a></p>`
          }
        })
          .then()
          .catch((err) => logger.fatal(err));
      }

      if (count === 0) {
        if (!user.is_banned) {
          user.is_banned = true;
          user[
            config.userFields.banReason
          ] = `Automated ban: ${filtered.length} declined charges in 30 days with 0 verified domains (Stripe customer: ${event.data.object.customer})`;
          await user.save();
        }

        const [charges, subscriptions] = await Promise.all([
          stripe.charges.list({
            customer: event.data.object.customer
          }),
          stripe.subscriptions.list({
            customer: event.data.object.customer
          })
        ]);

        // Refund all payments as fraudulent
        if (charges?.data?.length > 0) {
          await pMapSeries(charges.data, async (charge) => {
            try {
              await stripe.refunds.create({
                charge: charge.id,
                reason: 'fraudulent'
              });
            } catch (err) {
              logger.fatal(err, { charge });
            }
          });
        }

        // Cancel all subscriptions
        if (subscriptions?.data?.length > 0) {
          await pMapSeries(subscriptions.data, async (subscription) => {
            if (subscription.status === 'canceled') {
              return;
            }

            await stripe.subscriptions.cancel(subscription.id);
          });
        }
      }

      break;
    }

    // Create or update existing payment
    // (we may also want to upgrade plan; e.g. in case redirect does not occur)
    // (also need to ensure no conflicts with redirect)
    case 'charge.captured':
    case 'charge.succeeded':
    case 'charge.refunded': {
      if (event.data.object.object !== 'charge') {
        throw new Error('Event object was not a charge');
      }

      const charge = event.data.object;
      // Ensure it has customer
      if (!isSANB(charge.customer)) {
        throw new Error('Charge did not have customer');
      }

      // Ensure it has payment_intent
      if (!isSANB(charge.payment_intent)) {
        throw new Error('Charge did not have payment_intent');
      }

      // Lookup user in our system
      const user = await Users.findOne({
        [config.userFields.stripeCustomerID]: charge.customer
      });

      if (!user) {
        if (event.type === 'charge.refunded') {
          return;
        }

        throw new Error('User did not exist for customer');
      }

      //
      // NOTE: this re-uses the payment intent mapper that is also used
      //       in the job for `sync-stripe-payments` which syncs payments
      //
      const paymentIntent = await stripe.paymentIntents.retrieve(
        charge.payment_intent,
        { expand: ['charges'] }
      );
      if (!paymentIntent) {
        throw new Error('Payment intent did not exist in Stripe');
      }

      // Acquire distributed lock to prevent duplicate payment creation
      // from concurrent webhook events for the same payment intent
      if (!(await acquirePaymentIntentLock(ctx, paymentIntent.id))) {
        ctx.logger.info(
          `Skipping duplicate processing for payment_intent ${paymentIntent.id} (lock held by another handler)`
        );
        break;
      }

      const errorEmails = await syncStripePaymentIntent(user)(
        [],
        paymentIntent
      );
      if (errorEmails.length > 0) {
        try {
          await Promise.all(errorEmails.map((email) => emailHelper(email)));
        } catch (err) {
          ctx.logger.error(err);
        }
      }

      break;
    }

    case 'checkout.session.async_payment_failed': {
      if (event.data.object.object !== 'checkout.session') {
        throw new Error('Event object was not a checkout.session');
      }

      const session = event.data.object;
      // Lookup user by customer
      const user = await Users.findOne({
        [config.userFields.stripeCustomerID]: session.customer
      });
      if (!user) {
        throw new Error('User did not exist for customer');
      }

      // Email the user and CC admins
      await emailHelper({
        template: 'alert',
        message: {
          to: user[config.userFields.receiptEmail] || user.email,
          ...(user[config.userFields.receiptEmail]
            ? {
                cc: [user.email, config.alertsEmail]
              }
            : { cc: config.alertsEmail }),
          subject: 'Issue with delayed payment'
        },
        locals: {
          message: `
          <p class="text-center">There was an issue with your payment &ndash; you were not charged.</p>
          <p class="text-center">Go to the billing page and try again with a new payment method.</p>
          <p class="text-center"><a href="/my-account/billing" class="btn btn-dark btn-lg" rel="noopener noreferrer" target="_blank">Manage Billing</a></p>
          `
        }
      });
      break;
    }

    // Then lookup the session if it existed for the payment intent
    // and lookup the plan mapping, and if it doesn't match then adjust it
    case 'checkout.session.async_payment_succeeded':
    case 'checkout.session.completed': {
      // Most of this logic is mirrored from web/my-account/retrieve-domain-billing.js
      if (event.data.object.object !== 'checkout.session') {
        throw new Error('Event object was not a checkout.session');
      }

      const session = event.data.object;
      if (session.payment_status !== 'paid') {
        return;
      }

      // Lookup user by customer
      const user = await Users.findOne({
        [config.userFields.stripeCustomerID]: session.customer
      });
      if (!user) {
        throw new Error('User did not exist for customer');
      }

      // Look at the line items
      const lineItems = await stripe.checkout.sessions.listLineItems(
        session.id
      );

      if (!Array.isArray(lineItems.data) || lineItems.data.length !== 1) {
        throw ctx.translateError('UNKNOWN_ERROR');
      }

      // Look up the product associated with the line item
      // (it should match ctx.query.plan but this is a safeguard)
      const productToPlan = STRIPE_PRODUCTS[lineItems.data[0].price.product];

      if (
        !isSANB(productToPlan) ||
        !['team', 'enhanced_protection'].includes(productToPlan)
      ) {
        throw new Error('Plan was not valid');
      }

      //
      // NOTE: this re-uses the payment intent mapper that is also used
      //       in the job for `sync-stripe-payments` which syncs payments
      //
      if (session.payment_intent) {
        const paymentIntent = await stripe.paymentIntents.retrieve(
          session.payment_intent,
          { expand: ['charges'] }
        );
        if (!paymentIntent) {
          throw new Error('Payment intent did not exist in Stripe');
        }

        // Acquire distributed lock to prevent duplicate payment creation
        if (!(await acquirePaymentIntentLock(ctx, paymentIntent.id))) {
          ctx.logger.info(
            `Skipping duplicate processing for payment_intent ${paymentIntent.id} (lock held by another handler)`
          );
          break;
        }

        // Sync the payment intent
        const errorEmails = await syncStripePaymentIntent(user)(
          [],
          paymentIntent
        );
        if (errorEmails.length > 0) {
          try {
            await Promise.all(errorEmails.map((email) => emailHelper(email)));
          } catch (err) {
            ctx.logger.error(err);
          }
        }

        // Lookup the payment intent created date and if its after plan_set_at then adjust it
        const paymentCreatedAt = dayjs.unix(paymentIntent.created).toDate();
        if (
          !_.isDate(user[config.userFields.planSetAt]) ||
          // If the user changed plans then adjust plan set at
          user.plan !== productToPlan ||
          // Fix for race condition: if the payment's timestamp is before planSetAt,
          // update planSetAt to match. This can happen when the redirect handler
          // set planSetAt to server time, but the webhook has the correct timestamp.
          paymentCreatedAt.getTime() <
            new Date(user[config.userFields.planSetAt]).getTime()
        ) {
          user[config.userFields.planSetAt] = paymentCreatedAt;
        }
      } else if (session.subscription) {
        const subscription = await stripe.subscriptions.retrieve(
          session.subscription
        );
        if (!subscription) {
          throw new Error('Subscription does not exist in Stripe');
        }

        // Store the subscription id to the user
        user[config.userFields.stripeSubscriptionID] = subscription.id;
        // If it was not a trial then lookup the payment intent
        if (subscription.status !== 'trialing') {
          const invoices = await stripe.invoices.list({
            limit: 100, // It'd be impossible for a customer to hit this (at least right now)
            customer: session.customer,
            subscription: subscription.id
          });

          if (invoices.has_more) {
            throw new Error('Invoices object should not have more');
          }

          invoices.data = _.sortBy(invoices.data, 'created');

          if (
            invoices.data.length === 0 ||
            !invoices.data[0] ||
            !invoices.data[0].id ||
            !invoices.data[0].payment_intent
          ) {
            throw new Error('Payment intent missing');
          }

          const paymentIntent = await stripe.paymentIntents.retrieve(
            invoices.data[0].payment_intent,
            { expand: ['charges'] }
          );

          if (!paymentIntent) {
            throw new Error('Payment intent did not exist in Stripe');
          }

          // Acquire distributed lock to prevent duplicate payment creation
          if (!(await acquirePaymentIntentLock(ctx, paymentIntent.id))) {
            ctx.logger.info(
              `Skipping duplicate processing for payment_intent ${paymentIntent.id} (lock held by another handler)`
            );
            break;
          }

          // Sync the payment intent
          const errorEmails = await syncStripePaymentIntent(user)(
            [],
            paymentIntent
          );

          if (errorEmails.length > 0) {
            try {
              await Promise.all(errorEmails.map((email) => emailHelper(email)));
            } catch (err) {
              ctx.logger.error(err);
            }
          }

          // Lookup the payment intent created date and if its after plan_set_at then adjust it
          const subPaymentCreatedAt = dayjs
            .unix(paymentIntent.created)
            .toDate();
          if (
            !_.isDate(user[config.userFields.planSetAt]) ||
            // If the user changed plans then adjust plan set at
            user.plan !== productToPlan ||
            // Fix for race condition: if the payment's timestamp is before planSetAt,
            // update planSetAt to match. This can happen when the redirect handler
            // set planSetAt to server time, but the webhook has the correct timestamp.
            subPaymentCreatedAt.getTime() <
              new Date(user[config.userFields.planSetAt]).getTime()
          ) {
            user[config.userFields.planSetAt] = subPaymentCreatedAt;
          }
        }
      }

      // If the plans don't match up them sync them
      if (user.plan !== productToPlan) {
        user.plan = productToPlan;
      }

      // Finally save the user
      await user.save();

      if (event.type === 'checkout.session.async_payment_succeeded') {
        // Email the user that their async payment was successful
        // if and only if some of their domains don't match up
        const count = await Domains.countDocuments({
          plan: {
            $ne: productToPlan
          },
          members: {
            $elemMatch: {
              user: user._id,
              group: 'admin'
            }
          }
        });

        if (count > 0) {
          await emailHelper({
            template: 'alert',
            message: {
              to: user[config.userFields.receiptEmail] || user.email,
              ...(user[config.userFields.receiptEmail]
                ? {
                    cc: [user.email, config.alertsEmail]
                  }
                : { cc: config.alertsEmail }),
              subject: 'Your payment was successful: please follow these steps'
            },
            locals: {
              message: `
          <p class="text-center">Manage Domains &rarr; click "Change Plan" &rarr; "${titleize(
            humanize(productToPlan)
          )}".</p>
          <p class="text-center"><a href="/my-account/billing" class="btn btn-dark btn-lg" rel="noopener noreferrer" target="_blank">Manage Domains</a></p>
          `
            }
          });
        }
      }

      break;
    }

    //
    // Handle payment_intent.succeeded - this is critical for async payment methods
    // (e.g. UPI, bank debits, SEPA) where the checkout session completes with
    // payment_status='unpaid' and the payment succeeds later asynchronously.
    // The charge.succeeded event may also fire, but this handler ensures we
    // catch all async payment completions reliably.
    //
    case 'payment_intent.succeeded': {
      if (event.data.object.object !== 'payment_intent') {
        throw new Error('Event object was not a payment_intent');
      }

      const paymentIntent = event.data.object;

      // Ensure it has customer
      if (!isSANB(paymentIntent.customer)) {
        throw new Error('Payment intent did not have customer');
      }

      // Lookup user in our system
      const user = await Users.findOne({
        [config.userFields.stripeCustomerID]: paymentIntent.customer
      });

      if (!user) {
        throw new Error('User did not exist for customer');
      }

      //
      // NOTE: the event object may not have charges expanded,
      //       so we retrieve it with expansion to ensure syncStripePaymentIntent works
      //
      const expandedPaymentIntent = await stripe.paymentIntents.retrieve(
        paymentIntent.id,
        { expand: ['charges'] }
      );
      if (!expandedPaymentIntent) {
        throw new Error('Payment intent did not exist in Stripe');
      }

      // Acquire distributed lock to prevent duplicate payment creation
      if (!(await acquirePaymentIntentLock(ctx, expandedPaymentIntent.id))) {
        ctx.logger.info(
          `Skipping duplicate processing for payment_intent ${expandedPaymentIntent.id} (lock held by another handler)`
        );
        break;
      }

      const errorEmails = await syncStripePaymentIntent(user)(
        [],
        expandedPaymentIntent
      );
      if (errorEmails.length > 0) {
        try {
          await Promise.all(errorEmails.map((email) => emailHelper(email)));
        } catch (err) {
          ctx.logger.error(err);
        }
      }

      //
      // if the user's plan doesn't match what they paid for, fix it
      // (this handles the case where checkout redirect showed 'unpaid' for async payments)
      //
      const { data: checkoutSessions } = await stripe.checkout.sessions.list({
        payment_intent: expandedPaymentIntent.id
      });

      if (checkoutSessions.length > 0) {
        const [session] = checkoutSessions;
        const lineItems = await stripe.checkout.sessions.listLineItems(
          session.id
        );

        if (Array.isArray(lineItems.data) && lineItems.data.length === 1) {
          const productToPlan =
            STRIPE_PRODUCTS[lineItems.data[0].price.product];
          if (
            isSANB(productToPlan) &&
            ['team', 'enhanced_protection'].includes(productToPlan)
          ) {
            //
            // (whether the plan changes is read before it is set: the check
            // below used to run after the assignment, so it never saw a
            // change and the new plan kept the old plan's start date, which
            // dropped the payment from the plan's expiry; and when this
            // webhook ran before the checkout redirect, the redirect saw the
            // plan already switched and did not fix it either)
            //
            // A payment for another plan made before the current plan
            // started (e.g. a delayed bank debit for a checkout the user
            // then abandoned for another plan) does not switch the plan back:
            // the switch to the current plan came after it.
            //
            const paymentCreatedAt = dayjs
              .unix(expandedPaymentIntent.created)
              .toDate();
            const planSetAt = user[config.userFields.planSetAt];
            const isSuperseded =
              user.plan !== productToPlan &&
              _.isDate(planSetAt) &&
              paymentCreatedAt.getTime() < new Date(planSetAt).getTime();
            const isPlanChange = user.plan !== productToPlan && !isSuperseded;
            if (isPlanChange) user.plan = productToPlan;

            if (
              !isSuperseded &&
              (!_.isDate(planSetAt) ||
                isPlanChange ||
                paymentCreatedAt.getTime() < new Date(planSetAt).getTime())
            ) {
              user[config.userFields.planSetAt] = paymentCreatedAt;
            }

            await user.save();
          }
        }
      }

      break;
    }

    // Ban users that dispute charges
    // and cancel their subscriptions (if not already)
    case 'charge.dispute.created': {
      // Event.data.object is a dispute object
      if (event.data.object.object !== 'dispute') {
        throw new Error('Event object was not a dispute');
      }

      const dispute = event.data.object;
      // Close the dispute (accepts as lost)
      await stripe.disputes.close(dispute.id);
      // Ensure it has payment_intent
      if (!isSANB(dispute.payment_intent)) {
        throw new Error('Dispute did not have payment_intent');
      }

      // Attempt to sync the payment (so user gets a refund email)
      const paymentIntent = await stripe.paymentIntents.retrieve(
        dispute.payment_intent,
        { expand: ['charges'] }
      );
      if (!paymentIntent) {
        throw new Error('Payment intent did not exist in Stripe');
      }

      // Lookup the user from the payment intent customer field
      if (!isSANB(paymentIntent.customer)) {
        throw new Error('Payment intent missing customer field');
      }

      const user = await Users.findOne({
        [config.userFields.stripeCustomerID]: paymentIntent.customer
      });
      if (!user) {
        throw new Error('User did not exist for customer');
      }

      // Artificially wait 15s for refund to process
      await setTimeout(ms('15s'));
      //
      // NOTE: this re-uses the payment intent mapper that is also used
      //       in the job for `sync-stripe-payments` which syncs payments
      //
      // NOTE: we do NOT skip the entire dispute handler if lock fails
      //       because the ban/subscription-cancel logic below must still run.
      //       The lock here only prevents duplicate payment creation;
      //       syncStripePaymentIntent will gracefully handle existing payments.
      //
      if (await acquirePaymentIntentLock(ctx, paymentIntent.id)) {
        const errorEmails = await syncStripePaymentIntent(user)(
          [],
          paymentIntent
        );
        if (errorEmails.length > 0) {
          try {
            await Promise.all(errorEmails.map((email) => emailHelper(email)));
          } catch (err) {
            ctx.logger.error(err);
          }
        }
      } else {
        ctx.logger.info(
          `Skipping duplicate sync for payment_intent ${paymentIntent.id} in dispute handler (lock held)`
        );
      }

      // Cancel the user's subscription
      if (isSANB(user[config.userFields.stripeSubscriptionID])) {
        try {
          await stripe.subscriptions.del(
            user[config.userFields.stripeSubscriptionID]
          );
        } catch (err) {
          ctx.logger.error(err);
        }

        user[config.userFields.stripeSubscriptionID] = undefined;
        await user.save();
      }

      // Ban the user for opening a dispute
      if (!user[config.userFields.isBanned]) {
        const banReason = `Automated ban: opened Stripe dispute ${dispute.id}`;
        user[config.userFields.isBanned] = true;
        user[config.userFields.banReason] = banReason;
        await user.save();
        // Clear banned cache
        ctx.client
          .del('banned_user_ids')
          .then()
          .catch((err) => ctx.logger.fatal(err));
        // Email admins that the user was banned
        await emailHelper({
          template: 'alert',
          message: {
            to: config.alertsEmail,
            subject: `Customer banned for opening Stripe dispute: ${user.email}`
          },
          locals: {
            message: `Customer with email ${_.escape(
              user.email
            )} was banned for opening dispute ID ${
              dispute.id
            }.<br><br><strong>Ban reason:</strong> ${banReason}`
          }
        });
      }

      break;
    }

    // Set subscription for customer if not already set
    case 'customer.subscription.created':
    case 'customer.subscription.updated': {
      // Event.data.object is a subscription object
      if (event.data.object.object !== 'subscription') {
        throw new Error('Event object was not a subscription');
      }

      if (['active', 'trialing'].includes(event.data.object.status)) {
        await Users.findOneAndUpdate(
          {
            [config.userFields.stripeCustomerID]: event.data.object.customer
          },
          {
            $set: {
              [config.userFields.stripeSubscriptionID]: event.data.object.id
            }
          }
        );
      }

      // Pending or unresolved payment states do not prove duplicate service.
      // Only multiple active or trialing subscriptions are reported for review.
      const subscriptions = await stripe.subscriptions.list({
        customer: event.data.object.customer
      });
      const activeSubscriptions = getActiveStripeSubscriptions(
        subscriptions.data
      );

      // Lookup user in our system
      const user = await Users.findOne({
        [config.userFields.stripeCustomerID]: event.data.object.customer
      });

      if (!user) {
        throw new Error('User did not exist for customer');
      }

      if (activeSubscriptions.length > 1) {
        const pendingSubscriptions = subscriptions.data.filter(
          (subscription) =>
            !ACTIVE_STRIPE_SUBSCRIPTION_STATUSES.has(subscription.status)
        );

        logger.warn(
          `Multiple active or trialing Stripe subscriptions require review for ${user.email} (${event.data.object.customer})`
        );

        // Never ban the user, refund payments, or cancel subscriptions here.
        // Duplicate service can result from delayed bank-payment confirmation,
        // asynchronous webhook ordering, or a legitimate plan transition.
        emailHelper({
          template: 'alert',
          message: {
            to: config.alertsEmail,
            subject: `Multiple Active Stripe Subscriptions Detected: ${event.data.object.customer}`
          },
          locals: {
            message: `<p>Detected ${
              activeSubscriptions.length
            } active or trialing Stripe subscriptions for ${_.escape(
              user.email
            )}. No user, payment, or subscription action was taken automatically.</p><p>Pending or unresolved subscriptions excluded from this review: ${
              pendingSubscriptions.length
            }.</p><p><a href="https://dashboard.stripe.com/customers/${
              event.data.object.customer
            }" class="btn btn-dark btn-lg" target="_blank" rel="noopener noreferrer">Review Stripe Customer</a></p>`
          }
        })
          .then()
          .catch((err) => logger.fatal(err));
      }

      break;
    }

    // Remove stripe subscription from user
    // when cancelled (if not already)
    case 'customer.subscription.deleted': {
      // Event.data.object is a subscription object
      if (event.data.object.object !== 'subscription') {
        throw new Error('Event object was not a subscription');
      }

      const subscription = event.data.object;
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
      break;
    }

    //
    // Handle invoice payment failed - this triggers when a subscription payment fails
    // Stripe will automatically retry the payment according to the dunning settings
    // We send a notification to the user about the failed payment
    //
    case 'invoice.payment_failed': {
      if (event.data.object.object !== 'invoice') {
        throw new Error('Event object was not an invoice');
      }

      const invoice = event.data.object;

      // Only process subscription invoices
      if (!invoice.subscription) {
        break;
      }

      // Find the user with this subscription
      const user = await Users.findOne({
        [config.userFields.stripeSubscriptionID]: invoice.subscription
      }).lean();

      if (user) {
        // Send payment failed notification email
        try {
          await emailHelper({
            template: 'alert',
            message: {
              to: user[config.userFields.receiptEmail] || user.email,
              ...(user[config.userFields.receiptEmail]
                ? { cc: user.email }
                : {}),
              subject: 'Payment failed - action required'
            },
            locals: {
              message: `<p>We were unable to process your subscription payment.</p>
                <p>We will automatically retry the payment over the next few days. To avoid any service interruption, please update your payment method.</p>
                <p>You have a 15-day grace period during which your services will remain active.</p>
                <p><a href="${config.urls.web}/my-account/billing/update-card" class="btn btn-dark btn-lg">Update Payment Method</a></p>`,
              locale: user[config.lastLocaleField]
            }
          });

          ctx.logger.info(
            `Sent payment failed notification to ${user.email} for Stripe subscription`
          );
        } catch (err) {
          ctx.logger.error(err);
        }
      }

      break;
    }

    default:
  }
}

// <https://stripe.com/docs/webhooks/signatures>

async function webhook(ctx) {
  const sig = ctx.request.get('stripe-signature');

  // Throw an error if something was wrong
  if (!isSANB(sig)) {
    throw Boom.badRequest(ctx.translateError('INVALID_STRIPE_SIGNATURE'));
  }

  // (a forged or stale signature is a bad request, not a server error)
  let event;
  try {
    event = stripe.webhooks.constructEvent(
      ctx.request.rawBody,
      sig,
      env.STRIPE_ENDPOINT_SECRET
    );
  } catch (err) {
    ctx.logger.warn(err);
    throw Boom.badRequest(ctx.translateError('INVALID_STRIPE_SIGNATURE'));
  }

  // Throw an error if something was wrong
  if (!event) {
    throw Boom.badRequest(ctx.translateError('INVALID_STRIPE_SIGNATURE'));
  }

  ctx.logger.info('stripe webhook', { event });

  // a duplicate or replayed delivery is acknowledged but not processed again
  if (!(await acquireStripeWebhookEvent(ctx.client, event.id))) {
    ctx.body = { received: true };
    return;
  }

  // Return a response to acknowledge receipt of the event
  ctx.body = { received: true };

  // Run in background
  processEvent(ctx, event)
    .then()
    .catch((err) => {
      ctx.logger.fatal(err, { event });
      // Email admin errors
      emailHelper({
        template: 'alert',
        message: {
          to: config.alertsEmail,
          subject: `Error with Stripe Webhook (Event ID ${event.id})`
        },
        locals: {
          message: `<pre><code>${encode(
            safeStringify(parseErr(err), null, 2)
          )}</code></pre>`
        }
      })
        .then()
        .catch((err) => ctx.logger.fatal(err, { event }));
    });
}

module.exports = webhook;
