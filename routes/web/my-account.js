/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const crypto = require('node:crypto');
const url = require('node:url');

const Attestation = require('@forwardemail/passport-fido2-webauthn/lib/fido2/attestation');
const AuthenticatorData = require('@forwardemail/passport-fido2-webauthn/lib/fido2/authenticatordata');
const Boom = require('@hapi/boom');
const Router = require('@koa/router');
const attestationFormats = require('@forwardemail/passport-fido2-webauthn/lib/fido2/formats');
const base64url = require('base64url');
const cose2jwk = require('cose-to-jwk');
const isSANB = require('is-string-and-not-blank');
const jwk2pem = require('jwk-to-pem');
const ms = require('ms');
const paginate = require('koa-ctx-paginate');
const pify = require('pify');
const render = require('koa-views-render');
const { boolean } = require('boolean');
// const utils = require('@forwardemail/passport-fido2-webauthn/lib/utils');
const {
  SessionChallengeStore
} = require('@forwardemail/passport-fido2-webauthn');
const { sha256 } = require('crypto-hash');
const _ = require('#helpers/lodash');

const Users = require('#models/users');
const config = require('#config');
const confirmCurrentPassword = require('#helpers/confirm-current-password');
const email = require('#helpers/email');
const i18n = require('#helpers/i18n');
const invalidateOtherSessions = require('#helpers/invalidate-other-sessions');
const listUserSessions = require('#helpers/list-user-sessions');
const policies = require('#helpers/policies');
const rateLimit = require('#helpers/rate-limit');
const web = require('#controllers/web');

const changeEmailRateLimit = rateLimit(10, 'change email request');

const router = new Router({ prefix: '/my-account' });

const store = new SessionChallengeStore();
const storeVerify = pify(store.verify, { multiArgs: true }).bind(store);
const storeChallenge = pify(store.challenge).bind(store);

const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;

router
  .use((ctx, next) => {
    // don't allow robots
    ctx.set('X-Robots-Tag', 'none');
    // don't cache anything
    // <https://github.com/koa-modules/koa-no-cache/issues/5>
    ctx.set('Surrogate-Control', 'no-store');
    ctx.set(
      'Cache-Control',
      'no-store, no-cache, must-revalidate, proxy-revalidate'
    );
    ctx.set('Pragma', 'no-cache');
    ctx.set('Expires', '0');
    return next();
  })
  .use(web.myAccount.ensureNotBanned)
  // a team invite opened while signed out explains what to sign in with
  // (instead of the login page) and links back to the invite
  .use(web.myAccount.inviteLanding)
  .use(policies.ensureLoggedIn)
  .use(policies.ensureOtp)
  .use(web.breadcrumbs)
  .use(web.myAccount.retrieveDomains)
  .use(web.myAccount.ensurePaidToDate)
  .get('/', (ctx) => {
    ctx.redirect(ctx.state.l('/my-account/domains'));
  })
  .delete(
    '/',
    web.myAccount.setConversionAndRefundStateHelpers,
    web.myAccount.remove
  )
  .get(
    '/analytics',
    rateLimit(1000, 'list analytics'),
    web.myAccount.listAnalytics
  )
  .get(
    '/dmarc-reports',
    paginate.middleware(25, 100),
    rateLimit(1000, 'list dmarc reports'),
    web.myAccount.listDmarcReports
  )
  .get(
    '/billing',
    web.myAccount.retrieveBilling,
    web.myAccount.setConversionAndRefundStateHelpers,
    paginate.middleware(25, 100),
    web.myAccount.listBilling
  )
  .delete(
    '/billing',
    web.myAccount.cancelSubscription,
    web.myAccount.retrieveBilling,
    web.myAccount.setConversionAndRefundStateHelpers,
    paginate.middleware(25, 100),
    web.myAccount.listBilling
  )
  // deprecated old endpoint (can remove in future)
  .post('/billing/manage-payments', (ctx) =>
    ctx.redirect(ctx.state.l('/my-account/update-card'))
  )
  .get(
    '/billing/update-card',
    rateLimit(50, 'update card'),
    web.myAccount.updateCard
  )
  .post(
    '/billing/update-card',
    rateLimit(50, 'update card'),
    web.myAccount.updateCard
  )
  .get(
    '/billing/make-payment',
    web.myAccount.setConversionAndRefundStateHelpers,
    web.myAccount.retrieveDomainBilling
  )
  .post(
    '/billing/make-payment',
    rateLimit(100, 'create domain billing'),
    web.myAccount.createDomainBilling
  )
  .get(
    '/billing/enable-auto-renew',
    web.myAccount.setConversionAndRefundStateHelpers,
    web.myAccount.retrieveDomainBilling
  )
  .post(
    '/billing/enable-auto-renew',
    rateLimit(100, 'create domain billing'),
    web.myAccount.createDomainBilling
  )
  .post(
    '/billing/upgrade-request',
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.upgradeBillingRequest
  )
  .get(
    '/billing/upgrade',
    web.myAccount.setConversionAndRefundStateHelpers,
    web.myAccount.retrieveDomainBilling
  )
  .post(
    '/billing/upgrade',
    rateLimit(100, 'create domain billing'),
    web.myAccount.createDomainBilling
  )
  // (the agreement of an enterprise account, before receipts by reference)
  .get(
    '/billing/enterprise-agreement',
    rateLimit(90, 'retrieve receipt'),
    web.myAccount.retrieveEnterpriseAgreement
  )
  .get(
    '/billing/:reference',
    rateLimit(90, 'retrieve receipt'),
    web.myAccount.retrieveReceipt
  )
  .get('/domains', paginate.middleware(25, 100), web.myAccount.listDomains)
  // TODO: document this endpoint
  .post(
    '/aliases',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.validateAlias,
    rateLimit(300, 'create alias'),
    web.myAccount.createAlias
  )
  .get(
    '/domains/new',
    web.myAccount.createDomainForm,
    render('my-account/domains/new')
  )
  .post(
    '/domains/new',
    web.myAccount.validateDomain,
    rateLimit(50, 'create domain'),
    web.myAccount.createDomain
  )

  .post(
    '/domains/:domain_id/restricted-alias-names',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureTeamPlan,
    web.myAccount.ensureUpgradedPlan,
    rateLimit(100, 'restricted alias names'),
    web.myAccount.updateRestrictedAliasNames
  )

  .post(
    '/domains/:domain_id/allowlist',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureUpgradedPlan,
    rateLimit(100, 'update allowlist'),
    web.myAccount.updateAllowlistAndDenylist
  )

  .post(
    '/domains/:domain_id/denylist',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureUpgradedPlan,
    rateLimit(100, 'update denylist'),
    web.myAccount.updateAllowlistAndDenylist
  )

  .post(
    '/domains/:domain_id/catch-all-passwords',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureUpgradedPlan,
    rateLimit(100, 'create catch all password'),
    web.myAccount.createCatchAllPassword
  )

  .delete(
    '/domains/:domain_id/catch-all-passwords/:token_id',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.removeCatchAllPassword
  )

  // (GET shows the invite, POST accepts it)
  .get('/domains/:domain_id/invites/:token', web.myAccount.retrieveInvite)
  .post('/domains/:domain_id/invites/:token', web.myAccount.retrieveInvite)

  .post(
    '/domains/:domain_id/invites',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureTeamPlan,
    web.myAccount.ensureUpgradedPlan,
    rateLimit(10, 'create invite'),
    web.myAccount.createInvite
  )

  .delete(
    '/domains/:domain_id/invites',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureTeamPlan,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.removeInvite
  )

  .put(
    '/domains/:domain_id/members/:member_id',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureTeamPlan,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.retrieveAliases,
    rateLimit(100, 'update member'),
    web.myAccount.updateMember
  )

  .delete(
    '/domains/:domain_id/members/:member_id',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureTeamPlan,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.retrieveAliases,
    web.myAccount.removeMember
  )
  .get(
    '/domains/:domain_id/zone-file',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    rateLimit(100, 'retrieve zone file'),
    web.myAccount.retrieveZoneFile
  )
  .get(
    '/domains/:domain_id/advanced-settings',
    web.myAccount.checkVerifiedEmail,
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    render('my-account/domains/advanced-settings')
  )
  .put(
    '/domains/:domain_id/advanced-settings',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.updateDomain
  )
  .del(
    '/domains/:domain_id/advanced-settings/reset-domain-webhook-key',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureUpgradedPlan,
    rateLimit(20, 'reset domain webhook key'),
    web.myAccount.resetDomainWebhookKey
  )
  .post(
    '/domains/:domain_id/advanced-settings/test-s3-connection',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureUpgradedPlan,
    rateLimit(10, 'test s3 connection'),
    web.myAccount.testS3Connection
  )
  .get(
    '/domains/:domain_id/verify-smtp',
    web.myAccount.checkVerifiedEmail,
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.ensureSMTPAccess,
    render('my-account/domains/verify-smtp')
  )
  .post(
    '/domains/:domain_id/verify-smtp',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.ensureSMTPAccess,
    rateLimit(200, 'verify smtp'),
    web.myAccount.verifySMTP
  )
  .post(
    '/domains/:domain_id/change-modulus-length',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.ensureSMTPAccess,
    rateLimit(20, 'change modulus length'),
    web.myAccount.changeModulusLength
  )
  .get(
    '/domains/:domain_id/aliases',
    web.myAccount.checkVerifiedEmail,
    web.myAccount.retrieveDomain,
    web.myAccount.ensureUpgradedPlan,
    paginate.middleware(50, 500),
    web.myAccount.retrieveAliases,
    web.myAccount.listAliases
  )
  .get(
    '/domains/aliases/new',
    web.myAccount.createAliasForm,
    render('my-account/domains/aliases/form')
  )
  .post(
    '/domains/aliases/new',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.validateAlias,
    rateLimit(300, 'create alias'),
    web.myAccount.createAlias
  )
  .get(
    '/domains/:domain_id/aliases/new',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureUpgradedPlan,
    // TODO: clean up this later
    (ctx, next) => {
      //
      // if the domain is ubuntu.com and the user is in the user group
      // then don't allow them to create aliases (only manage/delete their own)
      //
      if (
        ctx.state.domain.plan === 'team' &&
        ctx.state.domain.has_txt_record &&
        Object.keys(config.ubuntuTeamMapping).includes(ctx.state.domain.name)
      ) {
        const member = ctx.state.domain.members.find(
          (member) => member.user && member.user.id === ctx.state.user.id
        );

        if (!member) throw Boom.notFound(ctx.translateError('INVALID_USER'));

        if (member.group === 'user')
          throw Boom.notFound(ctx.translateError('UBUNTU_PERMISSIONS'));
      }

      return next();
    },
    render('my-account/domains/aliases/form')
  )
  .post(
    '/domains/:domain_id/aliases/new',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.validateAlias,
    rateLimit(300, 'create alias'),
    web.myAccount.createAlias
  )
  .post(
    '/domains/:domain_id/aliases/import',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureUpgradedPlan,
    rateLimit(50, 'import alias'),
    web.myAccount.importAliases
  )
  .get(
    '/domains/:domain_id/aliases/:alias_id',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.retrieveAlias,
    web.myAccount.ensureAliasAdmin,
    web.myAccount.retrieveArfBlocks,
    render('my-account/domains/aliases/form')
  )
  .put(
    '/domains/:domain_id/aliases/:alias_id',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.retrieveAlias,
    web.myAccount.ensureAliasAdmin,
    web.myAccount.validateAlias,
    web.myAccount.updateAlias
  )
  .delete(
    '/domains/:domain_id/aliases/:alias_id',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.retrieveAlias,
    web.myAccount.ensureAliasAdmin,
    web.myAccount.removeAlias
  )
  .post(
    '/domains/:domain_id/aliases/:alias_id/unblock-sender',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.retrieveAlias,
    web.myAccount.ensureAliasAdmin,
    rateLimit(100, 'unblock sender'),
    web.myAccount.removeArfBlock
  )
  .post(
    '/domains/:domain_id/aliases/:alias_id/resend-verification',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.retrieveAlias,
    web.myAccount.ensureAliasAdmin,
    rateLimit(100, 'resend verification'),
    web.myAccount.resendVerification
  )
  .post(
    '/domains/:domain_id/aliases/:alias_id/generate-password',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.ensureSMTPAccess,
    web.myAccount.retrieveAlias,
    web.myAccount.ensureAliasAdmin,
    policies.ensureTurnstile,
    rateLimit(300, 'generate alias password'),
    web.myAccount.generateAliasPassword
  )
  .post(
    '/domains/:domain_id/aliases/:alias_id/qrcode',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.ensureSMTPAccess,
    web.myAccount.retrieveAlias,
    web.myAccount.ensureAliasAdmin,
    policies.ensureTurnstile,
    rateLimit(500, 'qrcode'),
    web.myAccount.retrieveQRCode
  )
  .post(
    '/domains/:domain_id/aliases/:alias_id/download-backup',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.ensureSMTPAccess,
    web.myAccount.retrieveAlias,
    web.myAccount.ensureAliasAdmin,
    policies.ensureTurnstile,
    rateLimit(100, 'download backup'),
    web.myAccount.downloadAliasBackup
  )
  .post(
    '/domains/:domain_id/aliases/:alias_id/clone',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.ensureSMTPAccess,
    web.myAccount.retrieveAlias,
    web.myAccount.ensureAliasAdmin,
    policies.ensureTurnstile,
    rateLimit(20, 'clone alias'),
    web.myAccount.cloneAlias
  )
  // (an admin of a team gives an alias to another member, or takes it)
  .post(
    '/domains/:domain_id/aliases/:alias_id/owner',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureTeamPlan,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.retrieveAlias,
    web.myAccount.ensureAliasAdmin,
    rateLimit(100, 'change alias owner'),
    web.myAccount.changeAliasOwner
  )
  .get(
    '/domains/:domain_id/billing',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.setConversionAndRefundStateHelpers,
    web.myAccount.retrieveDomainBilling
  )
  .post(
    '/domains/:domain_id/billing',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    rateLimit(100, 'create domain billing'),
    web.myAccount.createDomainBilling
  )
  .post(
    '/domains/:domain_id/verify-records',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    rateLimit(200, 'verify records'),
    web.myAccount.verifyRecords
  )
  .get(
    '/emails',
    paginate.middleware(25, 100),
    rateLimit(100, 'list emails'),
    web.myAccount.listEmails
  )
  .get(
    '/emails/:id',
    rateLimit(100, 'retrieve emails'),
    web.myAccount.retrieveEmail,
    render('my-account/emails/retrieve')
  )
  .delete(
    '/emails/:id',
    rateLimit(100, 'remove emails'),
    web.myAccount.retrieveEmail,
    web.myAccount.removeEmail
  )
  .post(
    '/emails/:id/resend',
    rateLimit(100, 'resend emails'),
    web.myAccount.retrieveEmail,
    web.myAccount.resendEmail
  )
  .get(
    '/logs',
    paginate.middleware(25, 100),
    //
    // Logs are read-only and are the primary surface customers use to monitor
    // their service, debug delivery, and configure alias rules (especially in
    // the first weeks of onboarding). Paginating through many pages, retrying
    // after a transient error, and exporting are all normal, legitimate usage,
    // so the previous 100/day cap could lock an operator out for hours after a
    // single debugging session. The caps below are raised accordingly; admins
    // and rate-limit-whitelisted accounts still bypass these entirely (see
    // config.rateLimit.id / userFields.isRateLimitWhitelisted).
    //
    rateLimit(1000, 'list logs'),
    web.myAccount.listLogs
  )
  .get(
    '/logs/download',
    rateLimit(100, 'download logs'),
    web.myAccount.listLogs
  )
  .get(
    '/logs/:id',
    rateLimit(1000, 'retrieve logs'),
    web.myAccount.retrieveLog,
    render('my-account/logs/retrieve')
  )
  .get(
    '/logs/:id/unsubscribe',
    rateLimit(100, 'unsubscribe logs'),
    web.myAccount.retrieveLog,
    web.myAccount.retrieveLogUnsubscribe
  )
  .post(
    '/logs/:id/report-spam',
    rateLimit(100, 'report spam logs'),
    web.myAccount.retrieveLog,
    web.myAccount.reportLogSpam
  )
  .delete(
    '/domains/:domain_id',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.removeDomain
  )
  .get(
    '/domains/:domain_id',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    render('my-account/domains/retrieve')
  )
  .get(
    '/change-email/:token',
    policies.ensureLoggedIn,
    policies.ensureOtp,
    web.auth.retrieveChangeEmail,
    render('change-email')
  )
  .post(
    '/change-email/:token',
    policies.ensureLoggedIn,
    policies.ensureOtp,
    rateLimit(100, 'change email'),
    web.auth.changeEmail
  )
  .get(
    '/profile',
    web.myAccount.checkVerifiedEmail,
    async (ctx, next) => {
      //
      // the subscribe links are in our own navigation and footer, so only a
      // click on this site subscribes (session cookies are also sent with a
      // GET from another site, which must not subscribe the user)
      //
      if (
        ctx.query.newsletter === 'true' &&
        ctx.get('Sec-Fetch-Site') === 'same-origin'
      ) {
        try {
          if (ctx.state.user.has_newsletter === true) {
            ctx.flash(
              'success',
              ctx.translate('NEWSLETTER_ALREADY_SUBSCRIBED')
            );
          } else {
            ctx.state.user.has_newsletter = true;
            await ctx.state.user.save();
            ctx.flash('success', ctx.translate('NEWSLETTER_SUBSCRIBED'));
          }

          ctx.redirect(ctx.state.l('/my-account/profile'));
          return;
        } catch (err) {
          ctx.logger.fatal(err);
        }
      }

      return next();
    },
    web.myAccount.retrieveProfile
  )
  .put(
    '/profile',
    // (a request to change the email sends a message to any address, and
    // tells whether an account uses it, so it is limited like a resend)
    (ctx, next) =>
      isSANB(ctx.request.body?.email) &&
      ctx.request.body.email !== ctx.state.user.email
        ? changeEmailRateLimit(ctx, next)
        : next(),
    web.myAccount.updateProfile
  )
  .put(
    '/profile/resend-email-change',
    rateLimit(5, 'resend email change'),
    web.myAccount.resendEmailChange
  )
  .put(
    '/profile/cancel-email-change',
    // (cancelling also ends the half hour before another request)
    rateLimit(10, 'cancel email change'),
    web.myAccount.cancelEmailChange
  )
  .delete(
    '/profile/disconnect/:provider',
    rateLimit(10, 'disconnect oauth provider'),
    web.myAccount.disconnectOAuthProvider
  )
  .get('/timezone', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/my-account'));
  })
  .post('/timezone', web.myAccount.updateTimezone)
  // the account sidebar, folded or not, for the rest of the session
  .post('/sidebar', (ctx) => {
    ctx.session.acct_sidebar_folded = boolean(ctx.request.body.folded);
    if (ctx.accepts('html')) ctx.redirect('back');
    else ctx.body = { folded: ctx.session.acct_sidebar_folded };
  })
  .delete('/security', web.myAccount.resetAPIToken)
  .get(
    '/security/api-token',
    web.myAccount.ensureAPITokenRequest,
    rateLimit(100, 'retrieve api token', ms('1h')),
    web.myAccount.retrieveAPIToken
  )
  .delete('/security/api-token', web.myAccount.disableAPIToken)
  .post(
    '/invalidate-other-sessions',
    rateLimit(20, 'invalidate other sessions'),
    async (ctx) => {
      await invalidateOtherSessions(ctx);
      ctx.flash('success', ctx.translate('LOGGED_OUT_OTHER_DEVICES'));
      if (ctx.accepts('html')) ctx.redirect('back');
      else ctx.body = { reloadPage: true };
    }
  )
  .post('/revoke-session', async (ctx) => {
    const targetId = ctx.request.body.session_id;
    if (!isSANB(targetId))
      throw Boom.badRequest(ctx.translateError('INVALID_SESSION'));
    if (targetId === ctx.sessionId)
      throw Boom.badRequest(
        ctx.translateError('CANNOT_REVOKE_CURRENT_SESSION')
      );
    // Verify the session belongs to this user
    const user = await Users.findById(ctx.state.user._id)
      .select('sessions')
      .lean();
    if (
      !user ||
      !Array.isArray(user.sessions) ||
      !user.sessions.includes(targetId)
    )
      throw Boom.notFound(ctx.translateError('INVALID_SESSION'));
    // Delete from Redis
    try {
      await ctx.client.del(`koa:sess:${targetId}`);
    } catch (err) {
      ctx.logger.fatal(err);
    }

    // Remove from user.sessions array
    await Users.findByIdAndUpdate(ctx.state.user._id, {
      $pull: { sessions: targetId }
    });
    ctx.flash('success', ctx.translate('SESSION_REVOKED'));
    if (ctx.accepts('html')) ctx.redirect('back');
    else ctx.body = { reloadPage: true };
  })
  .get(
    '/security',
    web.myAccount.checkVerifiedEmail,
    async (ctx, next) => {
      // Fetch session details for the session management UI
      try {
        ctx.state.sessionDetails = await listUserSessions(ctx, ctx.state.user);
      } catch (err) {
        ctx.logger.fatal(err);
        ctx.state.sessionDetails = [];
      }

      return next();
    },
    render('my-account/security')
  )
  .post('/recovery-keys', web.myAccount.recoveryKeys)
  // (only once the email is verified, see ensure-verified-email.js)
  //
  // (the password is checked before the browser makes the passkey, so a
  // mistyped one does not leave a passkey on the device that was never
  // added here; it is checked again when the passkey is added)
  //
  // (it answers with the challenge for the passkey too, so the browser prompt
  // follows the password after one request, as it follows the button without
  // one: some browsers only open it shortly after the click)
  //
  .post(
    '/passkeys/confirm-password',
    web.myAccount.ensureVerifiedEmail,
    async (ctx) => {
      await confirmCurrentPassword(ctx);
      if (!ctx.passport.config.providers.webauthn)
        throw Boom.badRequest(ctx.translateError('INVALID_PROVIDER'));
      const challenge = await storeChallenge(ctx);
      await ctx.saveSession();
      ctx.body = { ok: true, challenge: base64url.encode(challenge) };
    }
  )
  .post('/passkeys', web.myAccount.ensureVerifiedEmail, async (ctx) => {
    //
    // TODO: note that the passport-fido2-webauthn codebase has a LOT of TODO statements
    //       <https://github.com/search?q=repo%3Ajaredhanson%2Fpassport-webauthn%20TODO&type=code>
    //
    // NOTE: this source code was inspired/mirrored from example here
    //       <https://github.com/passport/todos-express-webauthn>
    //

    await confirmCurrentPassword(ctx);

    if (!_.isPlainObject(ctx?.request?.body?.response))
      throw new TypeError('Invalid response');

    if (!isSANB(ctx.request.body.response.clientDataJSON))
      throw new TypeError('Invalid clientDataJSON');

    if (!isSANB(ctx.request.body.response.attestationObject))
      throw new TypeError('Invalid attestationObject');

    if (!Array.isArray(ctx.request.body.response.transports))
      ctx.request.body.response.transports = [];

    // ctx.request.body {
    //   response: {
    //     clientDataJSON: '******',
    //     attestationObject: '******',
    //     transports: [ 'usb' ]
    //   }
    // }

    const { response } = ctx.request.body;
    const clientDataJSON = base64url.decode(response.clientDataJSON);
    const clientData = JSON.parse(clientDataJSON);

    // clientData {
    //   type: 'webauthn.create',
    //   challenge: '******',
    //   origin: 'http://localhost:3000',
    //   crossOrigin: false
    // }

    if (clientData.type !== 'webauthn.create')
      throw new TypeError('Client data type must be webauthn.create');

    // <https://github.com/jaredhanson/passport-webauthn/issues/7>
    const challenge = base64url.toBuffer(clientData.challenge);
    // const [ok, obj] = await storeVerify(ctx, challenge);
    const [ok] = await storeVerify(ctx, challenge);
    // [ false, { message: 'Invalid challenge.' } ]
    if (!ok) throw Boom.badRequest(ctx.translateError('INVALID_CHALLENGE'));

    // Verify that the origin contained in client data matches the origin of this
    // app (which is the relying party).
    //
    // NOTE: `originalOrigin` function uses express-style `req.connection.encrypted` check
    //       but since we're on Koa, the `req.connection` is actually `ctx.socket`
    //       (so we bind a virtual helper and cleanup after)
    //       <https://github.com/jaredhanson/passport-webauthn/issues/5>
    //
    // ctx.connection = ctx.socket;
    // const origin = utils.originalOrigin(ctx);
    // delete ctx.connection;
    // if (origin !== clientData.origin)
    //   throw Boom.badRequest(ctx.translateError('INVALID_ORIGIN_MISMATCH'))
    if (ctx.origin !== clientData.origin) {
      ctx.logger.fatal(
        new TypeError(`Origin mismatch ${ctx.origin} ${clientData.origin}`)
      );
      throw Boom.badRequest(ctx.translateError('INVALID_ORIGIN_MISMATCH'));
    }

    // TODO: Verify the state of Token Binding for the TLS connection over which
    // the attestation was obtained.

    const rpID = url.parse(ctx.origin).hostname;
    const rpIdHash = crypto.createHash('sha256').update(rpID).digest();

    // https://www.w3.org/TR/webauthn-2/#sctn-registering-a-new-credential
    const b_attestation = base64url.toBuffer(response.attestationObject);
    const attestation = Attestation.parse(b_attestation);
    const authenticatorData = AuthenticatorData.parse(
      attestation.authData,
      true,
      false
    );

    // Verify that the RP ID hash contained in authenticator data matches the
    // hash of this app's (which is the relying party) RP ID.
    if (!rpIdHash.equals(authenticatorData.rpIdHash))
      throw Boom.badRequest(ctx.translateError('INVALID_RP_ID_HASH_MISMATCH'));

    // Verify that the user present bit is set in authenticator data flags.
    // eslint-disable-next-line no-bitwise
    if (!(authenticatorData.flags & USER_PRESENT))
      throw Boom.badRequest(ctx.translateError('INVALID_USER_NOT_PRESENT'));

    // TODO: Verify alg is allowed
    // TODO: Verify that extensions are as expected.

    const format = attestationFormats[attestation.fmt];
    if (!format)
      throw Boom.badRequest(
        ctx.translateError('INVALID_ATTESTATION_FORMAT', attestation.fmt)
      );

    // Verify that the attestation statement conveys a valid attestation signature.
    const hash = crypto.createHash('sha256').update(clientDataJSON).digest();
    let vAttestation;
    try {
      vAttestation = format.verify(
        attestation.attStmt,
        attestation.authData,
        hash
      );
      ctx.logger.debug('vAttestation', { vAttestation });
    } catch (err) {
      ctx.logger.fatal(err);
      throw Boom.badRequest(ctx.translateError('INVALID_ATTESTATION_DATA'));
    }

    const credentialId = base64url.encode(
      authenticatorData.attestedCredentialData.credentialId
    );
    const jwk = cose2jwk(
      authenticatorData.attestedCredentialData.credentialPublicKey
    );
    const publicKey = jwk2pem(jwk);
    const flags = {
      // eslint-disable-next-line no-bitwise
      userPresent: Boolean(authenticatorData.flags & USER_PRESENT),
      // eslint-disable-next-line no-bitwise
      userVerified: Boolean(authenticatorData.flags & USER_VERIFIED)
    };

    ctx.logger.debug('flags', { flags });

    // self._register(obj.user, credentialId, pem, flags, authenticatorData.signCount, response.transports, vAttestation, registered);

    // <https://docs.github.com/en/authentication/authenticating-with-a-passkey/about-passkeys#about-passkeys>
    const nickname =
      response.transports
        .map((t) => t.toUpperCase())
        .join(' ')
        .trim() || 'Device';

    // save new passkey to user
    let user = await Users.findById(ctx.state.user._id);
    if (!user) throw new TypeError('User does not exist');

    //
    // W3C WebAuthn §7.1.26: Verify that the credential ID is not yet
    // registered for any user.  If registration is requested for a
    // credential that is already registered, the server MUST reject.
    // <https://www.w3.org/TR/webauthn-3/#sctn-registering-a-new-credential>
    //
    const existingUser = await Users.findOne({
      'passkeys.credentialId': credentialId
    });
    if (existingUser)
      throw Boom.badRequest(
        ctx.translateError('PASSKEY_CREDENTIAL_ID_ALREADY_REGISTERED')
      );

    user.passkeys.push({
      credentialId,
      publicKey,
      nickname,
      sha256: await sha256(
        base64url.encode(
          publicKey
            .replace('-----BEGIN PUBLIC KEY-----', '')
            .replace('-----END PUBLIC KEY-----', '')
        )
      )
    });
    user = await user.save();

    email({
      template: 'alert',
      message: {
        to: ctx.state.user.email,
        subject: i18n.translate('PASSKEY_ADDED', ctx.locale)
      },
      locals: {
        user: ctx.state.user,
        locale: ctx.locale,
        message: i18n.translate('PASSKEY_ADDED', ctx.locale)
      }
    })
      .then()
      .catch((err) => ctx.logger.fatal(err));

    // cleanup challenge
    delete ctx.session[store._key];
    await ctx.saveSession();

    const redirectTo = ctx.state.l(
      `/my-account/security?passkey=${
        user.passkeys[user.passkeys.length - 1].id
      }`
    );
    ctx.flash('success', ctx.translate('SUCCESSFULLY_ADDED_PASSKEY'));
    if (ctx.accepts('html')) ctx.redirect(redirectTo);
    else ctx.body = { redirectTo };
  })
  .put('/passkeys/:id', async (ctx) => {
    if (!isSANB(ctx?.request?.body?.nickname))
      throw Boom.badRequest(ctx.translateError('INVALID_NICKNAME'));

    const user = await Users.findById(ctx.state.user._id);
    if (!user) throw new TypeError('User does not exist');
    const passkey = user.passkeys.id(ctx.params.id);
    if (!passkey) throw Boom.badRequest(ctx.translateError('INVALID_PASSKEY'));
    passkey.nickname = ctx.request.body.nickname;
    await user.save();
    const redirectTo = ctx.state.l('/my-account/security');
    ctx.flash(
      'success',
      ctx.translate('SUCCESSFULLY_UPDATED_PASSKEY_NICKNAME')
    );
    if (ctx.accepts('html')) ctx.redirect(redirectTo);
    else ctx.body = { redirectTo };
  })
  .del('/passkeys/:id', async (ctx) => {
    await confirmCurrentPassword(ctx);
    const user = await Users.findById(ctx.state.user._id);
    if (!user) throw new TypeError('User does not exist');
    const passkey = user.passkeys.id(ctx.params.id);
    if (!passkey) throw Boom.badRequest(ctx.translateError('INVALID_PASSKEY'));

    passkey.remove();
    await user.save();

    email({
      template: 'alert',
      message: {
        to: ctx.state.user.email,
        subject: i18n.translate('PASSKEY_REMOVED', ctx.locale)
      },
      locals: {
        user: ctx.state.user,
        locale: ctx.locale,
        message: i18n.translate('PASSKEY_REMOVED', ctx.locale)
      }
    })
      .then()
      .catch((err) => ctx.logger.fatal(err));

    const redirectTo = ctx.state.l('/my-account/security');
    ctx.flash('success', ctx.translate('SUCCESSFULLY_REMOVED_PASSKEY'));
    if (ctx.accepts('html')) ctx.redirect(redirectTo);
    else ctx.body = { redirectTo };
  });

// Sieve routes
router.get(
  '/domains/:domain_id/aliases/:alias_id/sieve',
  web.myAccount.retrieveDomain,
  web.myAccount.ensureUpgradedPlan,
  web.myAccount.retrieveAlias,
  web.myAccount.ensureAliasAdmin,
  web.myAccount.sieve.list,
  render('my-account/domains/aliases/sieve/index')
);

router.get(
  '/domains/:domain_id/aliases/:alias_id/sieve/new',
  web.myAccount.retrieveDomain,
  web.myAccount.ensureUpgradedPlan,
  web.myAccount.retrieveAlias,
  web.myAccount.ensureAliasAdmin,
  web.myAccount.sieve.createForm,
  render('my-account/domains/aliases/sieve/form')
);

router.post(
  '/domains/:domain_id/aliases/:alias_id/sieve',
  web.myAccount.retrieveDomain,
  web.myAccount.ensureUpgradedPlan,
  web.myAccount.retrieveAlias,
  web.myAccount.ensureAliasAdmin,
  web.myAccount.sieve.create
);

router.get(
  '/domains/:domain_id/aliases/:alias_id/sieve/:script_id',
  web.myAccount.retrieveDomain,
  web.myAccount.ensureUpgradedPlan,
  web.myAccount.retrieveAlias,
  web.myAccount.ensureAliasAdmin,
  web.myAccount.sieve.editForm,
  render('my-account/domains/aliases/sieve/form')
);

router.put(
  '/domains/:domain_id/aliases/:alias_id/sieve/:script_id',
  web.myAccount.retrieveDomain,
  web.myAccount.ensureUpgradedPlan,
  web.myAccount.retrieveAlias,
  web.myAccount.ensureAliasAdmin,
  web.myAccount.sieve.retrieve,
  web.myAccount.sieve.update
);

router.delete(
  '/domains/:domain_id/aliases/:alias_id/sieve/:script_id',
  web.myAccount.retrieveDomain,
  web.myAccount.ensureUpgradedPlan,
  web.myAccount.retrieveAlias,
  web.myAccount.ensureAliasAdmin,
  web.myAccount.sieve.retrieve,
  web.myAccount.sieve.remove
);

router.post(
  '/domains/:domain_id/aliases/:alias_id/sieve/:script_id/activate',
  web.myAccount.retrieveDomain,
  web.myAccount.ensureUpgradedPlan,
  web.myAccount.retrieveAlias,
  web.myAccount.ensureAliasAdmin,
  web.myAccount.sieve.retrieve,
  web.myAccount.sieve.activate
);

router.post(
  '/domains/:domain_id/aliases/:alias_id/sieve/:script_id/deactivate',
  web.myAccount.retrieveDomain,
  web.myAccount.ensureUpgradedPlan,
  web.myAccount.retrieveAlias,
  web.myAccount.ensureAliasAdmin,
  web.myAccount.sieve.retrieve,
  web.myAccount.sieve.deactivate
);

module.exports = router;
