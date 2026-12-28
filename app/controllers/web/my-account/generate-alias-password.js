/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { randomUUID } = require('node:crypto');
const punycode = require('node:punycode');

const Boom = require('@hapi/boom');
const isSANB = require('is-string-and-not-blank');
const sanitizeHtml = require('sanitize-html');
const { boolean } = require('boolean');

const Aliases = require('#models/aliases');
const Domains = require('#models/domains');
const _ = require('#helpers/lodash');
const config = require('#config');
const createWebSocketAsPromised = require('#helpers/create-websocket-as-promised');
const email = require('#helpers/email');
const getAliasPasswordSwal = require('#helpers/get-alias-password-swal');
const { getPendingClone } = require('#helpers/clone-queue');
const i18n = require('#helpers/i18n');
const isEmail = require('#helpers/is-email');
const isErrorConstructorName = require('#helpers/is-error-constructor-name');
const isValidPassword = require('#helpers/is-valid-password');
const ServerShutdownError = require('#helpers/server-shutdown-error');
const { encrypt } = require('#helpers/encrypt-decrypt');
const { acquireRekeyLock } = require('#helpers/rekey-lock');
const { isUsableToken } = require('#helpers/token-guard');
const { rollbackRekey } = require('#helpers/rekey-recovery');
const { createAliasPasswordLink } = require('#helpers/alias-password-link');

async function generateAliasPassword(ctx) {
  const redirectTo = ctx.state.l(
    `/my-account/domains/${punycode.toASCII(ctx.state.domain.name)}/aliases`
  );

  let originalTokens;
  let rekeyId;
  let isRekey = false;

  try {
    const alias = await Aliases.findById(ctx.state.alias._id)
      .select(
        '+tokens.description +tokens.hash +tokens.salt +tokens.has_pbkdf2_migration'
      )
      .exec();

    //
    // Clone the token subdocuments before replacing the array.  The snapshot
    // is persisted with is_rekey below and is the authoritative rollback
    // state if the rotation does not complete.
    //
    // The fields are copied one by one on purpose: `toObject()` applies the
    // model's hidden-field transform, which strips the salt and the hash
    // (they are `select: false`), and a snapshot without them cannot
    // validate the previous password once it is restored -- the owner would
    // be locked out of an intact mailbox after every rollback.
    //
    // A token that has no salt or no hash cannot validate any password
    // (earlier rollbacks restored snapshots stripped of both), so it is
    // left out of the snapshot instead of standing in the way: an alias
    // that only has such tokens is exactly one whose owner needs to set a
    // new password.  Nothing is lost by not restoring it.
    //
    const usableTokens = alias.tokens.filter((token) => isUsableToken(token));
    if (usableTokens.length < alias.tokens.length)
      ctx.logger.warn(
        `Alias ${alias.id} has ${
          alias.tokens.length - usableTokens.length
        } token(s) without a salt or hash; they cannot validate a password and are dropped by this rotation`,
        { alias_id: alias.id }
      );

    originalTokens = usableTokens.map((token) => ({
      _id: token._id,
      description: token.description,
      salt: token.salt,
      hash: token.hash,
      has_pbkdf2_migration: token.has_pbkdf2_migration,
      ...(token.created_at ? { created_at: token.created_at } : {}),
      ...(token.updated_at ? { updated_at: token.updated_at } : {})
    }));

    if (alias.is_rekey)
      throw Boom.conflict(ctx.translateError('ALIAS_REKEY_IN_PROGRESS'));

    if (alias.name === '*')
      throw Boom.badRequest(
        ctx.translateError('CANNOT_CREATE_TOKEN_FOR_CATCHALL')
      );

    if (alias.name.startsWith('/'))
      throw Boom.badRequest(
        ctx.translateError('CANNOT_CREATE_TOKEN_FOR_REGEX')
      );

    // if user did not specify is_override === true and no password provided
    // and the alias had existing passwords then throw an error
    if (
      Array.isArray(alias.tokens) &&
      alias.tokens.length > 0 &&
      !isSANB(ctx.request.body.password) &&
      !boolean(ctx.request.body.is_override)
    )
      throw Boom.badRequest(ctx.translateError('ALIAS_OVERRIDE_REQUIRED'));

    // prompt user for email address to send password to
    let emailedInstructions;
    if (isSANB(ctx.request.body.emailed_instructions)) {
      if (!isEmail(ctx.request.body.emailed_instructions))
        throw Boom.badRequest(ctx.translateError('INVALID_EMAIL'));
      emailedInstructions = ctx.request.body.emailed_instructions.toLowerCase();
    }

    if (isSANB(ctx.request.body.password)) {
      if (boolean(ctx.request.body.is_override))
        throw Boom.badRequest(
          ctx.translateError('ALIAS_OVERRIDE_CANNOT_HAVE_PASSWORD')
        );

      //
      // rate limiting (checks if we have had more than 5 failed auth attempts in a row)
      //
      const count = await ctx.client.incrby(
        `auth_limit_${config.env}:${ctx.state.user.id}`,
        0
      );

      if (count >= config.smtpLimitAuth)
        throw Boom.forbidden(ctx.translateError('ALIAS_RATE_LIMITED'));

      // trim password
      ctx.request.body.password = ctx.request.body.password.trim();

      // ensure that the token is valid
      const isValid = await isValidPassword(
        alias.tokens,
        ctx.request.body.password,
        alias
      );

      if (!isValid) {
        // increase failed counter by 1
        const key = `auth_limit_${config.env}:${ctx.state.user.id}`;
        await ctx.client
          .pipeline()
          .incr(key)
          .pexpire(key, config.smtpLimitAuthDuration)
          .exec();
        throw Boom.forbidden(ctx.translateError('INVALID_PASSWORD'));
      }

      // Clear authentication limit for this user
      await ctx.client.del(`auth_limit_${config.env}:${ctx.state.user.id}`);
    }

    // (read before the password is changed: an error after that would leave
    // the owner without the new password)
    // (on the Ubuntu team domains only the member, see the method)
    const { to, locale } = await Domains.getToAndMajorityLocaleByDomain(
      ctx.state.domain,
      ctx.state.user
    );

    // set locale for translation in `createToken`
    alias.locale = ctx.locale;
    alias.tokens = [];

    // get user inputs
    const userInputs = [
      alias.name,
      alias.description,
      ...alias.labels,
      ctx.state.domain.name,
      `${alias.name}@${ctx.state.domain.name}`
    ];

    for (const prop of [
      'email',
      config.passport.fields.givenName,
      config.passport.fields.familyName,
      config.userFields.receiptEmail,
      config.userFields.companyName,
      config.userFields.addressLine1,
      config.userFields.addressLine2,
      config.userFields.addressCity,
      config.userFields.addressState,
      config.userFields.addressZip,
      config.userFields.companyVAT
    ]) {
      if (isSANB(ctx.state.user[prop])) userInputs.push(ctx.state.user[prop]);
    }

    const pass = await alias.createToken(
      `${ctx.state.user.email}${
        emailedInstructions ? ` for ${emailedInstructions}` : ''
      }`,
      ctx.request.body.new_password || undefined,
      _.uniq(_.compact(userInputs))
    );
    alias.emailed_instructions = emailedInstructions || undefined;

    // use shared wsp from instance if available (API server),
    // otherwise create an ephemeral connection (web server)
    const hasSharedWsp = Boolean(ctx.instance?.wsp);
    const wsp = hasSharedWsp ? ctx.instance.wsp : createWebSocketAsPromised();

    try {
      // Bail early if the server is shutting down: do not start a rotation
      // that may never complete.
      if (ctx.instance?.isClosing || ctx.isClosing) {
        throw new ServerShutdownError();
      }

      //
      // Nor while a clone copies the mailbox of this alias, or into it: the
      // copy is encrypted with the password both had (see
      // helpers/clone-queue.js).  Checked right before the rotation is
      // marked below, which a clone that starts later checks for.
      //
      if (await getPendingClone(ctx.client, alias.id))
        throw Boom.conflict(ctx.translateError('ALIAS_CLONE_PENDING'));

      //
      // Every rotation of the mailbox password -- a rekey of the existing
      // mailbox, or a reset that replaces it with a fresh one -- persists the
      // replacement token together with the rollback snapshot BEFORE the
      // sqlite server is asked to do anything.  Authentication is refused
      // and mailbox operations are gated while `is_rekey` is set, so no
      // session can touch the mailbox with either password until the
      // rotation is settled: by the sqlite-worker (rekey), by the sqlite
      // server (reset), by the rollback below, or by recovery after a crash
      // (helpers/recover-rekeys.js, jobs/cleanup-stuck-rekeys.js).
      //
      rekeyId = randomUUID();
      alias.is_rekey = true;
      alias.rekey_started_at = new Date();
      alias.rekey_previous_tokens = originalTokens;
      alias.rekey_id = rekeyId;
      alias.rekey_processing = false;
      await alias.save();

      // Cache hits do not query MongoDB. Acquire the operation-scoped lock
      // before queuing work so every protocol is forced to see is_rekey.
      await acquireRekeyLock(ctx.client, alias.id, rekeyId);

      // Invalidate cached credentials across SMTP, IMAP, and POP3 (and
      // cached mailbox handles in the sqlite server) before any work starts.
      await ctx.client.publish('sqlite_auth_reset', alias.id);

      const sessionUser = {
        id: alias.id,
        username: `${alias.name}@${ctx.state.domain.name}`,
        alias_id: alias.id,
        alias_name: alias.name,
        domain_id: ctx.state.domain.id,
        domain_name: ctx.state.domain.name,
        storage_location: alias.storage_location,
        alias_has_pgp: alias.has_pgp,
        alias_public_key: alias.public_key,
        alias_has_smime: alias.has_smime,
        alias_smime_certificate: alias.smime_certificate,
        alias_has_wkd_disabled: alias.has_wkd_disabled,
        locale: ctx.locale,
        owner_full_email: ctx.state.user.email
      };

      if (isSANB(ctx.request.body.password)) {
        // Enqueue the rekey job via WSP → parse-payload → Redis List.
        // The actual rekey is performed asynchronously by sqlite-worker;
        // the user is emailed on completion or failure.
        await wsp.request(
          {
            action: 'rekey',
            rekey_id: rekeyId,
            new_password: encrypt(pass),
            session: {
              user: {
                ...sessionUser,
                password: encrypt(ctx.request.body.password)
              }
            }
          },
          // don't retry so we can email user quicker to try again
          // and also in case of an error with the backup worker
          // e.g. it won't keep retrying and flood it
          0
        );

        //
        // Do not wait for the rekey -- the user will be emailed once it is
        // complete.  This avoids HTTP timeout issues since rekey involves
        // VACUUM INTO and VACUUM calls that can take longer than the HTTP
        // timeout.
        //
        // The new password is only known here (it may have been generated
        // for the owner when `new_password` was left blank, and it is never
        // included in the completion email), so fall through and show it
        // (or email the instructions) exactly like a reset does.
        //
        isRekey = true;
      } else {
        //
        // Reset (the owner overrides a lost password, or the alias gets its
        // first one): the sqlite server replaces the mailbox with a fresh one
        // encrypted with the new password and finalizes the rotation itself
        // (helpers/reset-mailbox.js and the `reset` action).  The outcome is
        // read from MongoDB rather than from the reply, which can be lost in
        // transit after the work was done.
        //
        let resetErr;
        try {
          await wsp.request(
            {
              action: 'reset',
              rekey_id: rekeyId,
              session: {
                user: {
                  ...sessionUser,
                  password: encrypt(pass)
                }
              }
            },
            // don't retry so we can email user quicker to try again
            // and also in case of an error with the backup worker
            // e.g. it won't keep retrying and flood it
            0
          );
        } catch (err) {
          resetErr = err;
        }

        const newTokenHash = alias.tokens[0].hash;
        const state = await Aliases.findById(alias._id)
          .select({
            is_rekey: 1,
            rekey_id: 1,
            rekey_swap_ino: 1,
            'tokens.hash': 1
          })
          .lean()
          .exec();

        // the sqlite server finalized the rotation with the new token
        const finalized =
          state &&
          state.is_rekey !== true &&
          Array.isArray(state.tokens) &&
          state.tokens.some((token) => token.hash === newTokenHash);

        // the fresh mailbox is in place (recorded right before it replaces
        // the old one) and the sqlite server is still finalizing, or died
        // before it could: recovery finalizes from that record
        const swapRecorded =
          state &&
          state.is_rekey === true &&
          state.rekey_id === rekeyId &&
          isSANB(state.rekey_swap_ino);

        if (!finalized && !swapRecorded)
          throw resetErr || new Error('Mailbox reset did not complete');

        if (resetErr)
          ctx.logger.warn(resetErr, {
            alias_id: alias.id,
            rekey_id: rekeyId,
            finalized,
            swap_recorded: swapRecorded
          });
      }
    } finally {
      // close the ephemeral websocket (do not close the shared instance),
      // opened or not: a socket that could not connect would otherwise keep
      // trying to for the lifetime of the process
      if (!hasSharedWsp) {
        try {
          wsp.close();
        } catch (err) {
          ctx.logger.fatal(err);
        }
      }
    }

    const username = `${alias.name}@${ctx.state.domain.name}`;

    //
    // The password itself is NEVER emailed (not even encrypted): a one-time
    // link is emailed instead (see helpers/alias-password-link.js), which
    // re-opens the password popup and then stops working.  It is sent when
    // the instructions were emailed to someone, or when the owner left the
    // new password blank (it was generated for them, so they get a way to
    // see it again in case the popup is closed or lost).
    //
    let hasEmailFailed = false;
    if (emailedInstructions) {
      try {
        const link = await createAliasPasswordLink(ctx.client, {
          domainId: ctx.state.domain.id,
          aliasId: alias.id,
          password: pass,
          emailedInstructions
        });
        await email({
          template: 'alert',
          message: {
            to: emailedInstructions,
            locale,
            subject: i18n.translate(
              'ALIAS_PASSWORD_INSTRUCTIONS_SUBJECT',
              locale,
              username
            )
          },
          locals: {
            locale,
            message: i18n.translate(
              'ALIAS_PASSWORD_EMAIL',
              locale,
              ctx.state.user.email,
              username,
              link
            )
          }
        });
      } catch (err) {
        // the password was already changed and is only known here, so it is
        // shown below as if no address was given
        ctx.logger.fatal(err);
        emailedInstructions = undefined;
        hasEmailFailed = true;
      }
    } else if (!ctx.api && !isSANB(ctx.request.body.new_password)) {
      // best-effort: the password was already changed and is shown below
      (async () => {
        const link = await createAliasPasswordLink(ctx.client, {
          domainId: ctx.state.domain.id,
          aliasId: alias.id,
          password: pass,
          userId: ctx.state.user.id
        });
        const userLocale = ctx.state.user[config.lastLocaleField] || locale;
        await email({
          template: 'alert',
          message: {
            to: ctx.state.user.email,
            locale: userLocale,
            subject: i18n.translate(
              'ALIAS_PASSWORD_LINK_SUBJECT',
              userLocale,
              username
            )
          },
          locals: {
            locale: userLocale,
            message: i18n.translate(
              'ALIAS_PASSWORD_LINK',
              userLocale,
              username,
              link
            )
          }
        });
      })().catch((err) => ctx.logger.fatal(err));
    }

    // send email notification when new password generated
    email({
      template: 'alert',
      message: {
        to,
        ...(to.includes(ctx.state.user.email)
          ? {}
          : { cc: ctx.state.user.email }),
        subject: i18n.translate(
          'ALIAS_PASSWORD_GENERATED_SUBJECT',
          locale,
          username
        )
      },
      locals: {
        user: ctx.state.user,
        locale,
        message: (
          i18n.translate(
            'ALIAS_PASSWORD_GENERATED',
            locale,
            username,
            ctx.state.user.email
          ) +
          ' ' +
          (emailedInstructions
            ? i18n.translate(
                'ALIAS_PASSWORD_INSTRUCTIONS',
                locale,
                emailedInstructions
              )
            : '')
        ).trim()
      }
    })
      .then()
      .catch((err) => ctx.logger.fatal(err));

    if (ctx.api) {
      if (emailedInstructions) {
        ctx.body = sanitizeHtml(
          ctx.translate('ALIAS_PASSWORD_INSTRUCTIONS', emailedInstructions),
          {
            allowedTags: [],
            allowedAttributes: {}
          }
        );
      } else {
        ctx.body = {
          ...(isRekey
            ? { message: ctx.translate('ALIAS_REKEY_STARTED', username) }
            : {}),
          username,
          password: pass
        };
      }

      return;
    }

    const swal = emailedInstructions
      ? {
          title: ctx.request.t('Success'),
          html:
            (isRekey
              ? `<p class="alert alert-warning">${ctx.translate(
                  'ALIAS_REKEY_STARTED',
                  username
                )}</p>`
              : '') +
            ctx.translate('ALIAS_PASSWORD_INSTRUCTIONS', emailedInstructions),
          type: 'success'
        }
      : await getAliasPasswordSwal(ctx, {
          aliasId: alias.id,
          aliasName: alias.name,
          domainName: ctx.state.domain.name,
          password: pass,
          isRekey
        });
    if (hasEmailFailed)
      swal.html = `<p class="alert alert-danger">${ctx.translate(
        'EMAIL_FAILED_TO_SEND'
      )}</p>${swal.html}`;
    ctx.flash('custom', swal);
    if (ctx.accepts('html')) {
      ctx.redirect(redirectTo);
    } else {
      ctx.body = { redirectTo };
    }
  } catch (err) {
    //
    // Roll back this rotation if it was saved (`rekeyId` matches no other, so
    // the tokens of one started at the same time are never overwritten); if
    // it was not, nothing changed.
    //
    // A transport error can happen after the sqlite server accepted the
    // request.  Roll back only when the operation is still unclaimed (the
    // sqlite-worker claims a rekey before touching the mailbox) and no swap
    // was recorded (the sqlite server records a reset's fresh mailbox before
    // it replaces the old one); otherwise the owner of the operation, or
    // recovery, settles the state.  The pre-rotation tokens are restored as
    // they were, so an alias that had no password before has none afterwards.
    //
    if (rekeyId) {
      try {
        await rollbackRekey(ctx.client, ctx.state.alias._id, {
          filter: { rekey_id: rekeyId, rekey_processing: { $ne: true } },
          rekeyId,
          tokens: originalTokens
        });
      } catch (rollbackErr) {
        ctx.logger.fatal(rollbackErr);
      }
    }

    if (err && err.isBoom) throw err;
    if (isErrorConstructorName(err, 'ValidationError')) throw err;

    // (the alias was saved meanwhile, e.g. by another password change)
    if (isErrorConstructorName(err, 'VersionError'))
      throw Boom.conflict(ctx.translateError('ALIAS_REKEY_IN_PROGRESS'));

    //
    // A reset that could not replace the mailbox (a connection to it is
    // still open somewhere, or another rotation owns the alias) was rolled
    // back above and nothing changed: tell the owner to try again.
    //
    if (err && (err.isResetRetryable || err.isRekeying)) {
      ctx.logger.warn(err);
      throw Boom.conflict(
        ctx.translateError(
          err.isRekeying ? 'ALIAS_REKEY_IN_PROGRESS' : 'MAILBOX_CREATION_FAILED'
        )
      );
    }

    ctx.logger.fatal(err);

    if (ctx.api) {
      throw ctx.translateError('UNKNOWN_ERROR');
    } else {
      ctx.flash('error', ctx.translate('UNKNOWN_ERROR'));
      const redirectTo = ctx.state.l(
        `/my-account/domains/${punycode.toASCII(ctx.state.domain.name)}/aliases`
      );
      if (ctx.accepts('html')) ctx.redirect(redirectTo);
      else ctx.body = { redirectTo };
    }
  }
}

module.exports = generateAliasPassword;
