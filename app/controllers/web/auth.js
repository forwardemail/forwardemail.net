/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const Boom = require('@hapi/boom');
const cryptoRandomString = require('crypto-random-string');
const dayjs = require('dayjs-with-plugins');
const isSANB = require('is-string-and-not-blank');
const qrcode = require('qrcode');
const titleize = require('titleize');
const validator = require('@forwardemail/validator');
const { authenticator } = require('otplib');
const { boolean } = require('boolean');
const { errors } = require('passport-local-mongoose');
const {
  SessionChallengeStore
} = require('@forwardemail/passport-fido2-webauthn');
const _ = require('#helpers/lodash');

const config = require('#config');
const email = require('#helpers/email');
const { decryptIfEncrypted, hashToken } = require('#helpers/encrypt-decrypt');
const invalidateOtherSessions = require('#helpers/invalidate-other-sessions');
const claimOtpPasscode = require('#helpers/claim-otp-passcode');
const clearUnverifiedSignIns = require('#helpers/clear-unverified-sign-ins');

const { isEmailProven } = clearUnverifiedSignIns;
const isEmail = require('#helpers/is-email');
const isSafeReturnTo = require('#helpers/is-safe-return-to');
const parseLoginSuccessRedirect = require('#helpers/parse-login-success-redirect');
const sendVerificationEmail = require('#helpers/send-verification-email');
const stripe = require('#helpers/stripe');
const { Users } = require('#models');

const options = { length: 10, type: 'numeric' };
const store = new SessionChallengeStore();

// a path on this site to return to after signing out, or the home page
function signOutReturnTo(ctx) {
  const returnTo = ctx.query.return_to;
  return isSANB(returnTo) &&
    returnTo.startsWith('/') &&
    isSafeReturnTo(returnTo, config.urls.web)
    ? returnTo
    : ctx.state.l();
}

//
// sign the user out of this session (and forget it on the user)
//
async function signOut(ctx) {
  // store a reference to the session ID so we can clean it up on user model
  const { sessionId } = ctx;
  const userId = ctx.state.user._id;

  if (ctx.session) {
    delete ctx.session.otp;
    delete ctx.session.otp_remember_me;
    delete ctx.session.returnTo;
    delete ctx.session[store._key];
    delete ctx.session._gh_issue;
  }

  try {
    await ctx.saveSession();
  } catch (err) {
    ctx.logger.fatal(err);
  }

  ctx.logout();

  // remove from the user session array the matching value
  Users.findByIdAndUpdate(userId, {
    $pullAll: {
      sessions: [sessionId]
    }
  })
    .then()
    .catch((err) => ctx.logger.fatal(err));
}

async function logout(ctx) {
  // (already signed out, e.g. the session expired: go where the link said)
  if (!ctx.isAuthenticated()) return ctx.redirect(signOutReturnTo(ctx));

  //
  // this is a GET (the logout links in the navigation), and the session
  // cookie is sent with a top-level navigation from any site, so another
  // site could sign the user out; browsers that send Sec-Fetch-Site mark
  // such a navigation "cross-site" (our own links are "same-origin", and a
  // typed address or bookmark is "none")
  //
  if (ctx.get('Sec-Fetch-Site') === 'cross-site')
    return ctx.redirect(ctx.state.l());

  await signOut(ctx);
  ctx.flash('custom', {
    title: ctx.request.t('Success'),
    text: ctx.translate('REQUEST_OK'),
    type: 'success',
    toast: true,
    showConfirmButton: false,
    timer: 3000,
    position: 'top'
  });

  // "Sign out and continue" on a team invite opened with another account
  // (invite.pug) comes back to the invite; only a path on this site
  ctx.redirect(signOutReturnTo(ctx));
}

function parseReturnOrRedirectTo(ctx, next) {
  // if the user passed `?return_to` and it is not blank
  // then set it as the returnTo value for when we log in
  if (isSANB(ctx.query.return_to) && ctx.session) {
    ctx.session.returnTo = ctx.query.return_to;
  } else if (isSANB(ctx.query.redirect_to) && ctx.session) {
    // in case people had a typo, we should support redirect_to as well
    ctx.session.returnTo = ctx.query.redirect_to;
  }

  // prevents being used as an open redirect
  if (ctx.session && ctx.session.returnTo) {
    const { returnTo } = ctx.session;
    if (!isSafeReturnTo(returnTo, config.urls.web)) {
      ctx.logger.warn(`Prevented open redirect via returnTo to ${returnTo}`);
      ctx.session.returnTo = null;
    }
  }

  return next();
}

async function registerOrLogin(ctx) {
  if (ctx.isAuthenticated()) {
    let redirectTo = ctx.state.l(
      config.passportCallbackOptions.successReturnToOrRedirect
    );

    if (ctx.session && ctx.session.returnTo) {
      redirectTo = ctx.session.returnTo;
      delete ctx.session.returnTo;
    }

    ctx.flash('success', ctx.translate('ALREADY_SIGNED_IN'));

    if (ctx.accepts('html')) ctx.redirect(redirectTo);
    else ctx.body = { redirectTo };
    return;
  }

  ctx.state.verb = ctx.pathWithoutLocale === '/register' ? 'sign up' : 'log in';

  return ctx.render('register-or-login');
}

async function homeOrDomains(ctx, next) {
  if (ctx.pathWithoutLocale !== '/') return next();

  // If the user is logged in then take them to their account
  if (ctx.isAuthenticated())
    return ctx.redirect(
      ctx.state.l(config.passportCallbackOptions.successReturnToOrRedirect)
    );

  return ctx.render('home');
}

async function login(ctx, next) {
  if (ctx.isAuthenticated()) {
    let redirectTo = ctx.state.l(
      config.passportCallbackOptions.successReturnToOrRedirect
    );

    if (ctx.session && ctx.session.returnTo) {
      redirectTo = ctx.session.returnTo;
      delete ctx.session.returnTo;
    }

    ctx.flash('success', ctx.translate('ALREADY_SIGNED_IN'));

    if (ctx.accepts('html')) ctx.redirect(redirectTo);
    else ctx.body = { redirectTo };
    return;
  }

  // (passport-local takes a number or `true` of a JSON body for an email
  // address or a password, and the model failed on either, as an error of
  // the server)
  for (const [field, phrase] of [
    ['email', 'PASSPORT_MISSING_USERNAME_ERROR'],
    ['password', 'PASSPORT_MISSING_PASSWORD_ERROR']
  ])
    if (['number', 'boolean'].includes(typeof ctx.request.body?.[field]))
      throw Boom.badRequest(ctx.translateError(phrase));

  return ctx.passport &&
    ctx.passport.authenticate &&
    ctx.passport.config &&
    ctx.passport.config.providers &&
    ctx.passport.config.providers.local
    ? ctx.passport.authenticate('local', async (err, user, info) => {
        if (err) throw err;

        if (!user) {
          // (a form without an email address or a password: passport-local
          // says so in a plain object, which thrown as it is was an error
          // of the server)
          if (info && !_.isError(info))
            throw Boom.badRequest(
              ctx.translateError(
                isSANB(ctx.request.body?.email)
                  ? 'PASSPORT_MISSING_PASSWORD_ERROR'
                  : 'PASSPORT_MISSING_USERNAME_ERROR'
              )
            );
          if (info) throw info;
          throw Boom.badRequest(ctx.translateError('UNKNOWN_ERROR'));
        }

        // redirect user to their last locale they were using
        if (
          user &&
          isSANB(user[config.lastLocaleField]) &&
          user[config.lastLocaleField] !== ctx.locale
        ) {
          ctx.state.locale = user[config.lastLocaleField];
          ctx.request.locale = ctx.state.locale;
          ctx.locale = ctx.request.locale;
        }

        const greeting = ctx.request.t('Welcome back');

        if (user) {
          await ctx.login(user);

          ctx.flash('custom', {
            title: `${ctx.request.t('Hello')} ${ctx.state.emoji('wave')}`,
            text: user[config.userFields.givenName]
              ? `${greeting} ${user[config.userFields.givenName]}`
              : greeting,
            type: 'success',
            toast: true,
            showConfirmButton: false,
            timer: 3000,
            position: 'top'
          });

          const uri = authenticator.keyuri(
            user.email,
            'forwardemail',
            user[config.passport.fields.otpToken]
          );

          ctx.state.user.qrcode = await qrcode.toDataURL(uri);
          ctx.state.user = await ctx.state.user.save();

          //
          // NOTE: if OTP is required, redirect to OTP page without calling
          // parseLoginSuccessRedirect() to preserve ctx.session.returnTo
          // for after OTP verification completes
          //
          if (
            user[config.passport.fields.otpEnabled] &&
            ctx.session &&
            !ctx.session.otp
          ) {
            const redirectTo = ctx.state.l(config.loginOtpRoute);
            if (ctx.accepts('html')) {
              ctx.redirect(redirectTo);
            } else {
              ctx.body = { redirectTo };
            }

            return;
          }

          // only call parseLoginSuccessRedirect when authentication is complete
          // (this consumes and deletes ctx.session.returnTo)
          const redirectTo = await parseLoginSuccessRedirect(ctx);

          if (ctx.accepts('html')) {
            ctx.redirect(redirectTo);
          } else {
            ctx.body = { redirectTo };
          }

          return;
        }

        // NOTE: this code path is unreachable since we check !user above
        // and return early, but keeping for safety
        const redirectTo = await parseLoginSuccessRedirect(ctx);

        ctx.flash('custom', {
          title: `${ctx.translate('HELLO')} ${ctx.state.emoji('wave')}`,
          text: ctx.translate('SIGNED_IN'),
          type: 'success',
          toast: true,
          showConfirmButton: false,
          timer: 3000,
          position: 'top'
        });

        if (ctx.accepts('html')) ctx.redirect(redirectTo);
        else ctx.body = { redirectTo };
      })(ctx, next)
    : next();
}

function loginOtp(ctx, next) {
  return ctx.passport &&
    ctx.passport.authenticate &&
    ctx.passport.config &&
    ctx.passport.config.providers &&
    ctx.passport.config.providers.otp
    ? ctx.passport.authenticate('otp', async (err, user) => {
        if (err) throw err;
        if (!user)
          throw Boom.unauthorized(ctx.translateError('INVALID_OTP_PASSCODE'));

        // a passcode signs in one session (see `claimOtpPasscode`): the
        // one the strategy read, from the body unless that holds an object
        // or nothing, and else from the query string
        const { codeField } = ctx.passport.config.strategies.otp;
        const read = (from) =>
          typeof from?.[codeField] === 'object' ? undefined : from?.[codeField];
        if (
          !(await claimOtpPasscode(
            ctx,
            user.id,
            read(ctx.request.body) || read(ctx.query)
          ))
        )
          throw Boom.unauthorized(ctx.translateError('INVALID_OTP_PASSCODE'));

        if (ctx.session) {
          ctx.session.otp_remember_me = boolean(
            ctx.request.body.otp_remember_me
          );

          ctx.session.otp = 'totp';

          try {
            await ctx.saveSession();
          } catch (err) {
            ctx.logger.fatal(err);
          }
        }

        const redirectTo = await parseLoginSuccessRedirect(ctx);

        if (ctx.accepts('json')) {
          ctx.body = { redirectTo };
        } else {
          ctx.redirect(redirectTo);
        }
      })(ctx, next)
    : next();
}

async function recoveryKey(ctx) {
  let redirectTo = ctx.state.l(
    config.passportCallbackOptions.successReturnToOrRedirect
  );

  if (ctx.session && ctx.session.returnTo) {
    redirectTo = ctx.session.returnTo;
    delete ctx.session.returnTo;
  }

  ctx.state.redirectTo = redirectTo;

  const key = ctx.request.body.recovery_key;
  const field = config.userFields.otpRecoveryKeys;

  //
  // remove the used key from the list in the same operation that checks it
  // is there, so a key is strictly single-use (checked first and removed on
  // save, two requests sent at once could both sign in with the same key)
  //
  // (the keys are encrypted at rest, so the stored value of the key is found
  // first, and that exact value is what is removed)
  const stored = isSANB(key)
    ? await Users.findById(ctx.state.user._id).select(field).lean().exec()
    : null;
  const value = Array.isArray(stored?.[field])
    ? stored[field].find((v) => decryptIfEncrypted(v) === key)
    : undefined;
  const { modifiedCount } = isSANB(value)
    ? await Users.updateOne(
        { _id: ctx.state.user._id, [field]: value },
        { $pull: { [field]: value } }
      )
    : { modifiedCount: 0 };
  if (modifiedCount !== 1)
    throw Boom.badRequest(ctx.translateError('INVALID_RECOVERY_KEY'));

  // (the list as it is now, after any other request removed its key too)
  ctx.state.user = await Users.findById(ctx.state.user._id);
  let recoveryKeys = ctx.state.user[field];

  const emptyRecoveryKeys =
    !Array.isArray(recoveryKeys) || recoveryKeys.length === 0;
  const type = emptyRecoveryKeys ? 'warning' : 'success';
  redirectTo = emptyRecoveryKeys
    ? ctx.state.l('/my-account/security')
    : redirectTo;

  // handle case if the user runs out of keys
  if (emptyRecoveryKeys) {
    recoveryKeys = await Promise.all(
      Array.from({ length: 10 })
        .fill()
        .map(() => cryptoRandomString.async(options))
    );
  }

  if (emptyRecoveryKeys) {
    ctx.state.user[field] = recoveryKeys;
    ctx.state.user = await ctx.state.user.save();
  }

  if (ctx.session) ctx.session.otp = 'totp-recovery';

  const message = ctx.translate(
    type === 'warning' ? 'OTP_RECOVERY_RESET' : 'OTP_RECOVERY_SUCCESS'
  );
  if (ctx.accepts('html')) {
    ctx.flash('custom', {
      title: ctx.request.t(titleize(type)),
      text: message,
      type: 'success',
      toast: true,
      showConfirmButton: false,
      timer: 3000,
      position: 'top'
    });

    ctx.redirect(redirectTo);
  } else {
    ctx.body = {
      ...(emptyRecoveryKeys
        ? {
            swal: {
              title: ctx.translate('EMPTY_RECOVERY_KEYS'),
              type,
              text: message
            }
          }
        : { message }),
      redirectTo
    };
  }
}

async function register(ctx, next) {
  const { body } = ctx.request;

  // (the same check our mail servers apply, so the address can get mail)
  if (!_.isString(body.email) || !isEmail(body.email))
    throw Boom.badRequest(ctx.translateError('INVALID_EMAIL'));

  if (!isSANB(body.password))
    throw Boom.badRequest(ctx.translateError('INVALID_PASSWORD'));

  // register the user
  const query = {
    email: body.email,
    group: 'user',
    locale: ctx.locale
  };

  // Capture signup attribution from session or request
  // These are set by the analytics middleware when user first visits
  if (ctx.session) {
    if (ctx.session.signup_referrer) {
      query.signup_referrer = ctx.session.signup_referrer;
    }

    if (ctx.session.signup_referrer_source) {
      query.signup_referrer_source = ctx.session.signup_referrer_source;
    }

    // (the route pattern of the landing page, see helpers/get-route-path.js)
    if (ctx.session.signup_landing_route) {
      query.signup_landing_page = ctx.session.signup_landing_route;
    }

    // Capture UTM parameters
    if (ctx.session.signup_utm_source) {
      query.signup_utm_source = ctx.session.signup_utm_source;
    }

    if (ctx.session.signup_utm_medium) {
      query.signup_utm_medium = ctx.session.signup_utm_medium;
    }

    if (ctx.session.signup_utm_campaign) {
      query.signup_utm_campaign = ctx.session.signup_utm_campaign;
    }

    if (ctx.session.signup_utm_content) {
      query.signup_utm_content = ctx.session.signup_utm_content;
    }

    if (ctx.session.signup_utm_term) {
      query.signup_utm_term = ctx.session.signup_utm_term;
    }
  }

  if (config.env === 'development' || config.isSelfHosted) {
    const count = await Users.countDocuments({ group: 'admin' });
    if (count === 0) {
      query.group = 'admin';
      query.plan = 'team';
    }
  }

  // (the first admin of a self-hosted install is verified as it is saved,
  // see the pre-save hook in app/models/users.js)
  query[config.userFields.hasVerifiedEmail] = false;
  query[config.userFields.hasSetPassword] = true;
  query[config.lastLocaleField] = ctx.locale;
  let user;
  try {
    user = await Users.register(query, body.password);
  } catch (err) {
    if (err instanceof errors.UserExistsError) {
      ctx.logger.warn(err);

      // Attempt to log the existing user in (e.g. they tried to log in from the signup page)
      return login(ctx, next);
    }

    throw err;
  }

  await ctx.login(user);

  let redirectTo = ctx.state.l(
    config.passportCallbackOptions.successReturnToOrRedirect
  );

  if (ctx.session && ctx.session.returnTo) {
    redirectTo = ctx.session.returnTo;
    delete ctx.session.returnTo;
  }

  ctx.flash('custom', {
    title: `${ctx.request.t('Thank you')} ${ctx.state.emoji('pray')}`,
    text: ctx.translate('REGISTERED'),
    type: 'success',
    toast: true,
    showConfirmButton: false,
    timer: 3000,
    position: 'top'
  });

  if (ctx.accepts('html')) ctx.redirect(redirectTo);
  else ctx.body = { redirectTo };
}

//
// The response is the same whether or not the email has an account, and
// whether or not a reset was already requested, so the form cannot be used
// to find out which addresses have an account.  The email is sent in the
// background so the response time does not tell either.
//
function respondPasswordResetSent(ctx) {
  if (ctx.accepts('html')) {
    ctx.flash('success', ctx.translate('PASSWORD_RESET_SENT'));
    ctx.redirect('back');
  } else {
    ctx.body = {
      message: ctx.translate('PASSWORD_RESET_SENT')
    };
  }
}

async function sendPasswordResetEmail(ctx, user, token) {
  try {
    await email({
      template: 'reset-password',
      message: {
        to: user.email
      },
      locals: {
        user: user.toObject(),
        link: `${config.urls.web}/reset-password/${token}`
      }
    });
  } catch (err) {
    ctx.logger.fatal(err);
    // reset if there was an error (so it can be requested again right away)
    try {
      user[config.userFields.resetToken] = undefined;
      user[config.userFields.resetTokenExpiresAt] = undefined;
      await user.save();
    } catch (err) {
      ctx.logger.error(err);
    }
  }
}

async function forgotPassword(ctx) {
  const { body } = ctx.request;

  if (!_.isString(body.email) || !validator.isEmail(body.email))
    throw Boom.badRequest(ctx.translateError('INVALID_EMAIL'));

  // lookup the user
  let user = await Users.findOne({
    email: body.email,
    [config.userFields.isBanned]: false
  });

  // if the email didn't exist in our system then we simply don't send it
  if (!user) {
    respondPasswordResetSent(ctx);
    return;
  }

  // if there is already an outstanding (non-expired) reset token then we do
  // not issue another one (nor send another email). note that
  // `resetTokenExpiresAt` stores the token's future expiry (issued time +
  // timeout), so an unexpired token simply means its expiry is still in the
  // future
  if (
    user[config.userFields.resetToken] &&
    user[config.userFields.resetTokenExpiresAt] &&
    dayjs(user[config.userFields.resetTokenExpiresAt]).isAfter(dayjs())
  ) {
    respondPasswordResetSent(ctx);
    return;
  }

  // set the reset token and expiry
  user[config.userFields.resetTokenExpiresAt] = new Date(
    Date.now() + config.resetTokenTimeoutMs
  );
  // (only a digest of the token is stored, see getResetTokenQuery)
  const token = await cryptoRandomString.async({
    length: 32
  });
  user[config.userFields.resetToken] = hashToken(token);

  user = await user.save();

  // queue password reset email
  sendPasswordResetEmail(ctx, user, token)
    .then()
    .catch((err) => ctx.logger.fatal(err));

  respondPasswordResetSent(ctx);
}

//
// The reset token is stored as a digest (a link sent before that was done
// still works until it expires: the token itself is matched too, unless it
// has the form of a digest, which would let a copy of the database be used to
// reset the password).
//
function getResetTokenQuery(token) {
  const hash = hashToken(token);
  return /^[\da-f]{64}$/i.test(token) ? hash : { $in: [hash, token] };
}

async function resetPassword(ctx) {
  const { body } = ctx.request;

  if (!_.isString(body.email) || !validator.isEmail(body.email))
    throw Boom.badRequest(ctx.translateError('INVALID_EMAIL'));

  if (!isSANB(body.password))
    throw Boom.badRequest(ctx.translateError('INVALID_PASSWORD'));

  if (!isSANB(ctx.params.token))
    throw Boom.badRequest(ctx.translateError('INVALID_RESET_TOKEN'));

  // lookup the user that has this token and if it matches the email passed
  const query = {
    email: body.email.trim().toLowerCase(),
    [config.userFields.resetToken]: getResetTokenQuery(ctx.params.token),
    [config.userFields.isBanned]: false
  };

  //
  // The token is cleared in the same operation that finds it, so the link is
  // strictly single-use: found first and cleared on save, two requests sent
  // at once with the same link both found it, and both changed the password.
  //
  let user = await Users.findOneAndUpdate(
    {
      ...query,
      // ensure that the reset token expires at value is in the future
      [config.userFields.resetTokenExpiresAt]: { $gt: new Date() }
    },
    {
      $unset: {
        [config.userFields.resetToken]: 1,
        [config.userFields.resetTokenExpiresAt]: 1
      }
    }
  );

  if (!user)
    throw Boom.badRequest(
      ctx.translateError(
        (await Users.exists(query))
          ? 'RESET_TOKEN_EXPIRED'
          : 'INVALID_RESET_PASSWORD'
      )
    );

  // the reset proves control of the email address, so an account that was
  // never verified (possibly created by someone else) loses every other way
  // in (see clear-unverified-sign-ins.js)
  clearUnverifiedSignIns(user);

  // (the document as it was found: its token is cleared in the database)
  const resetToken = user[config.userFields.resetToken];
  const resetTokenExpiresAt = user[config.userFields.resetTokenExpiresAt];
  user[config.userFields.resetToken] = undefined;
  user[config.userFields.resetTokenExpiresAt] = undefined;
  // (and a pending email change: it was asked for with the old password)
  user[config.userFields.changeEmailToken] = undefined;
  user[config.userFields.changeEmailTokenExpiresAt] = undefined;
  user[config.userFields.changeEmailNewAddress] = undefined;
  // the reset also ends a lockout from failed login attempts
  user[config.passportLocalMongoose.attemptsField] = 0;

  try {
    await user.setPassword(body.password);
    user = await user.save();
  } catch (err) {
    //
    // (the password was not changed, e.g. it was not strong enough: the
    // link works again, as it did when it was only cleared on save, unless
    // it was since used or replaced)
    //
    await Users.updateOne(
      {
        _id: user._id,
        [config.userFields.resetToken]: { $exists: false }
      },
      {
        $set: {
          [config.userFields.resetToken]: resetToken,
          [config.userFields.resetTokenExpiresAt]: resetTokenExpiresAt
        }
      }
    );
    throw err;
  }

  await ctx.login(user);
  // the password changed, so invalidate all other sessions. awaited so that any
  // other session is destroyed before the response is returned; a redis failure
  // is logged but must not break the password reset.
  try {
    await invalidateOtherSessions(ctx);
  } catch (err) {
    ctx.logger.fatal(err);
  }

  const message = ctx.translate('RESET_PASSWORD');
  const redirectTo = ctx.state.l();
  if (ctx.accepts('html')) {
    ctx.flash('success', message);
    ctx.redirect(redirectTo);
  } else {
    ctx.body = {
      message,
      redirectTo
    };
  }
}

async function getChangeEmailUser(ctx) {
  if (!isSANB(ctx.params.token))
    throw Boom.badRequest(ctx.translateError('LINK_EXPIRED_OR_INVALID'));

  // (the token is encrypted at rest, so it is compared once decrypted)
  const user = await Users.findOne({
    _id: ctx.state.user._id,
    [config.userFields.changeEmailTokenExpiresAt]: { $gte: new Date() },
    [config.userFields.isBanned]: false
  });

  if (
    !user ||
    user[config.userFields.changeEmailToken] !== ctx.params.token ||
    !validator.isEmail(user[config.userFields.changeEmailNewAddress] || '')
  )
    throw Boom.badRequest(ctx.translateError('LINK_EXPIRED_OR_INVALID'));

  return user;
}

async function retrieveChangeEmail(ctx, next) {
  // Render only the current authenticated user's valid pending change.
  try {
    ctx.state.user = await getChangeEmailUser(ctx);
  } catch (err) {
    //
    // An expired or replaced link opened in the browser leads to the
    // profile, where the change shows as pending and can be sent again,
    // rather than to a bare error page.
    //
    if (!err.isBoom || ctx.accepts('html', 'json') !== 'html') throw err;
    ctx.flash('error', err.message);
    ctx.redirect(ctx.state.l('/my-account/profile'));
    return;
  }

  return next();
}

async function changeEmail(ctx) {
  const { body } = ctx.request;

  if (!isSANB(body.password))
    throw Boom.badRequest(ctx.translateError('INVALID_PASSWORD'));

  const user = await getChangeEmailUser(ctx);

  const auth = await user.authenticate(body.password);
  if (!auth.user) throw Boom.badRequest(ctx.translateError('INVALID_PASSWORD'));

  const newEmail = user[config.userFields.changeEmailNewAddress];
  user[config.passportLocalMongoose.usernameField] = newEmail;
  await user.save();

  if (isSANB(user[config.userFields.stripeCustomerID])) {
    try {
      await stripe.customers.update(user[config.userFields.stripeCustomerID], {
        email: user.email
      });
    } catch (err) {
      ctx.logger.fatal(err);
    }
  }

  // reset change email info
  user[config.userFields.changeEmailToken] = undefined;
  user[config.userFields.changeEmailTokenExpiresAt] = undefined;
  user[config.userFields.changeEmailNewAddress] = undefined;

  // invalidate any outstanding password reset tokens
  // (they were issued for the old email address)
  user[config.userFields.resetToken] = undefined;
  user[config.userFields.resetTokenExpiresAt] = undefined;

  await user.save();

  // invalidate all other sessions since the account email changed. awaited so
  // that any other session is destroyed before the response is returned; a
  // redis failure is logged but must not break the email change.
  try {
    await invalidateOtherSessions(ctx);
  } catch (err) {
    ctx.logger.fatal(err);
  }

  const message = ctx.translate('CHANGE_EMAIL');
  const redirectTo = ctx.state.l();
  if (ctx.accepts('html')) {
    ctx.flash('success', message);
    ctx.redirect(redirectTo);
  } else {
    ctx.body = {
      message,
      redirectTo
    };
  }
}

async function catchError(ctx, next) {
  try {
    await next();
  } catch (err) {
    // <https://blog.timekit.io/google-oauth-invalid-grant-nightmare-and-how-to-fix-it-9f4efaf1da35>
    // <https://blog.zakwest.co.uk/how-to-use-time-cloudflare-com-on-linux/>
    if (
      ctx.params.provider === 'google' &&
      (err.consent_required || err.code === 'invalid_grant')
    ) {
      ctx.logger.warn(err);
      return ctx.redirect('/auth/google/consent');
    }

    ctx.logger.error(err);
    ctx.flash('error', err.message);
    const redirectTo = ctx.state.l('/login');
    if (ctx.accepts('html')) {
      ctx.redirect(redirectTo);
    } else {
      ctx.body = { redirectTo };
    }
  }
}

async function verify(ctx) {
  let redirectTo = ctx.state.l(
    config.passportCallbackOptions.successReturnToOrRedirect
  );

  if (ctx.session && ctx.session.returnTo) {
    redirectTo = ctx.session.returnTo;
    delete ctx.session.returnTo;
  }

  ctx.state.redirectTo = redirectTo;

  //
  // An admin of a self-hosted install is verified as their account is saved
  // (see the pre-save hook in app/models/users.js).  One that an earlier
  // version left unverified is sent here, where no code can be emailed to
  // them, so their account is saved here.
  //
  if (
    config.isSelfHosted &&
    ctx.state.user.group === 'admin' &&
    !isEmailProven(ctx.state.user)
  )
    ctx.state.user = await ctx.state.user.save();

  // (an address only counted as verified for a paid plan is verified here)
  if (
    isEmailProven(ctx.state.user) &&
    !ctx.state.user[config.userFields.pendingRecovery]
  ) {
    const message = ctx.translate('EMAIL_ALREADY_VERIFIED');
    ctx.flash('custom', {
      title: ctx.request.t('Success'),
      text: message,
      type: 'success',
      toast: true,
      showConfirmButton: false,
      timer: 10000,
      position: 'top'
    });
    if (ctx.accepts('html')) {
      ctx.redirect(redirectTo);
    } else {
      ctx.body = { redirectTo };
    }

    return;
  }

  // allow user to click a button to request a new email after 60 seconds
  // after their last attempt to get a verification email
  const resend = ctx.method === 'GET' && boolean(ctx.query.resend);

  // (whether the code emailed before still works)
  const hasCode =
    ctx.state.user[config.userFields.verificationPin] &&
    ctx.state.user[config.userFields.verificationPinExpiresAt] &&
    !ctx.state.user[config.userFields.verificationPinHasExpired];

  if (!hasCode || resend) {
    try {
      ctx.state.user = await sendVerificationEmail(ctx);
    } catch (err) {
      // wrap with try/catch to prevent redirect looping
      // (even though the koa redirect loop package will help here)
      if (!err.isBoom) throw err;

      //
      // an email that could not be sent is shown on this page with its error
      // (the error handler would redirect back to the referring page, which
      // comes back here and sends it again): an address that does not
      // accept it, or our mail server failing, in which case the user tries
      // again later (an account is never verified without its code)
      //
      if (err.is_email_rejected || err.has_email_failed) {
        if (err.has_email_failed) ctx.logger.fatal(err);
        ctx.status = err.is_email_rejected ? 400 : 503;
        if (!ctx.accepts('html')) {
          ctx.body = { message: err.message };
          return;
        }

        ctx.flash('error', err.message);
        return ctx.render('verify');
      }

      ctx.logger.error(err);
      if (ctx.accepts('html')) {
        ctx.flash('warning', err.message);
        // (asked for a new code too soon: the one they have is entered here)
        if (hasCode) return ctx.render('verify');
        ctx.redirect(redirectTo);
      } else {
        ctx.body = { message: err.message };
      }

      return;
    }

    const message = ctx.translate(
      ctx.state.user[config.userFields.verificationPinHasExpired]
        ? 'EMAIL_VERIFICATION_EXPIRED'
        : 'EMAIL_VERIFICATION_SENT'
    );

    if (!ctx.accepts('html')) {
      ctx.body = { message };
      return;
    }

    ctx.flash('custom', {
      title: ctx.request.t('Success'),
      text: message,
      type: 'success',
      toast: true,
      showConfirmButton: false,
      timer: 10000,
      position: 'top'
    });
  }

  // if it's a GET request then render the page
  if (ctx.method === 'GET' && !isSANB(ctx.query.pin))
    return ctx.render('verify');

  // if it's a POST request then ensure the user entered the 6 digit pin
  // otherwise if it's a GET request then use the ctx.query.pin
  let pin = '';
  if (ctx.method === 'GET' && isSANB(ctx.query.pin)) pin = ctx.query.pin;
  else pin = isSANB(ctx.request.body.pin) ? ctx.request.body.pin : '';

  // convert to digits only
  pin = pin.replace(/\D/g, '');

  // ensure pin matches up
  if (
    !ctx.state.user[config.userFields.verificationPin] ||
    pin !== ctx.state.user[config.userFields.verificationPin]
  )
    throw Boom.badRequest(ctx.translateError('INVALID_VERIFICATION_PIN'));

  // set has verified to true
  ctx.state.user[config.userFields.hasVerifiedEmail] = true;
  ctx.state.user[config.userFields.emailProofPending] = undefined;
  ctx.state.user = await ctx.state.user.save();

  const pendingRecovery = ctx.state.user[config.userFields.pendingRecovery];
  if (pendingRecovery) {
    try {
      await email({
        template: 'recovery',
        message: {
          to: ctx.state.user.email,
          cc: config.email.message.from
        },
        locals: {
          user: ctx.state.user.toObject()
        }
      });
    } catch (err) {
      ctx.logger.fatal(err);
      throw Boom.badRequest(ctx.translateError('EMAIL_FAILED_TO_SEND'));
    }
  }

  const message = pendingRecovery
    ? ctx.translate('PENDING_RECOVERY_VERIFICATION_SUCCESS')
    : ctx.translate('EMAIL_VERIFICATION_SUCCESS');

  //
  // a pending recovery is signed out here, not by redirecting to /logout:
  // the link in the verification email is opened from another site, and the
  // redirect would keep that "cross-site", so /logout would not sign out
  //
  if (pendingRecovery) {
    await signOut(ctx);
    redirectTo = ctx.state.l();
  }

  ctx.flash('custom', {
    title: ctx.request.t('Success'),
    text: message,
    type: 'success',
    toast: true,
    showConfirmButton: false,
    timer: 3000,
    position: 'top'
  });

  if (ctx.accepts('html')) {
    ctx.redirect(redirectTo);
  } else {
    ctx.body = { redirectTo };
  }
}

//
// If the user is already authenticated when visiting a reset-password link,
// transparently log them out so the reset flow can proceed.
// This replaces the previous `ensureLoggedOut` which silently redirected
// authenticated users away from the page — causing the "link doesn't work" bug.
//
async function logoutBeforeReset(ctx, next) {
  if (ctx.isAuthenticated()) {
    ctx.logout();
    // Destroy the existing session so stale cookies don't interfere
    try {
      await ctx.regenerateSession();
    } catch (err) {
      ctx.logger.error(err);
    }
  }

  return next();
}

module.exports = {
  logout,
  registerOrLogin,
  homeOrDomains,
  login,
  loginOtp,
  register,
  forgotPassword,
  recoveryKey,
  resetPassword,
  retrieveChangeEmail,
  changeEmail,
  catchError,
  verify,
  parseReturnOrRedirectTo,
  logoutBeforeReset
};
