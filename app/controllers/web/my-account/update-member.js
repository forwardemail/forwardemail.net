/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const crypto = require('node:crypto');

const Boom = require('@hapi/boom');
const isSANB = require('is-string-and-not-blank');

const {
  shouldAskToDowngradeAccount,
  flashAskToDowngradeAccount
} = require('./ask-to-downgrade-account');
const _ = require('#helpers/lodash');
const emailHelper = require('#helpers/email');
const normalizeInviteEmail = require('#helpers/normalize-invite-email');
const getAliasPasswordsNotice = require('#helpers/get-alias-passwords-notice');
const { Aliases, Domains, Emails, SieveScripts, Users } = require('#models');

// (as helpers/transfer-domain.js: mail not yet sent goes with the alias)
const UNSENT = ['pending', 'queued', 'deferred'];

// admin invites for existing members expire after 7 days (as other invites)
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

async function updateMember(ctx, next) {
  // ctx.params.member_id
  if (!isSANB(ctx.params.member_id))
    throw Boom.notFound(ctx.translateError('INVALID_USER'));

  // ctx.request.body.group
  if (
    !isSANB(ctx.request.body.group) ||
    !['admin', 'user'].includes(ctx.request.body.group)
  )
    throw Boom.badRequest(ctx.translateError('INVALID_GROUP'));

  const member = ctx.state.domain.members.find(
    (member) => member.user && member.user.id === ctx.params.member_id
  );

  if (!member || !member.user)
    throw Boom.notFound(ctx.translateError('INVALID_USER'));

  // don't update if the domain only has one member
  if (ctx.state.domain.members.length === 1)
    throw Boom.notFound(ctx.translateError('UNKNOWN_ERROR'));

  const isCurrentUserBeingUpdated = member.user.id === ctx.state.user.id;

  ctx.state.domain = await Domains.findById(ctx.state.domain._id);
  if (!ctx.state.domain)
    throw Boom.notFound(ctx.translateError('DOMAIN_DOES_NOT_EXIST'));

  //
  // all of the member's aliases on the domain (not the page of them the
  // request listed, which its `name`, `recipient`, `page` and `limit`
  // narrow, see `retrieve-aliases.js`)
  //
  const aliases = await Aliases.find({
    domain: ctx.state.domain._id,
    user: member.user._id
  })
    .select('id name')
    .lean()
    .exec();

  //
  // becoming an admin of a domain takes the member accepting it (an admin can
  // lend the domain their outbound SMTP threshold and answers for its
  // sending), so promoting another member sends them an admin invite
  // (see `retrieve-invite.js`) instead
  //
  if (
    ctx.request.body.group === 'admin' &&
    member.group !== 'admin' &&
    !isCurrentUserBeingUpdated
  ) {
    const user = await Users.findById(member.user.id).select('email').lean();
    if (!user || !isSANB(user.email))
      throw Boom.notFound(ctx.translateError('INVALID_USER'));
    const email = normalizeInviteEmail(user.email);
    // (an invite still pending is not sent again, so the invite email cannot
    // be sent over and over to the member's address)
    const isPending = (ctx.state.domain.invites || []).some(
      (invite) =>
        invite.group === 'admin' &&
        normalizeInviteEmail(invite.email) === email &&
        (!invite.expires_at || new Date(invite.expires_at) > new Date())
    );
    if (isPending) {
      if (ctx.api) return next();
      ctx.flash('custom', {
        title: ctx.request.t('Success'),
        text: ctx.translate('INVITE_ALREADY_SENT'),
        type: 'success',
        toast: true,
        showConfirmButton: false,
        timer: 3000,
        position: 'top'
      });
      if (ctx.accepts('html')) ctx.redirect('back');
      else ctx.body = { reloadPage: true };
      return;
    }

    const inviteToken = crypto.randomBytes(32).toString('base64url');
    ctx.state.domain.invites = [
      ...(ctx.state.domain.invites || []).filter(
        (invite) => normalizeInviteEmail(invite.email) !== email
      ),
      {
        email,
        group: 'admin',
        token: inviteToken,
        expires_at: new Date(Date.now() + INVITE_TTL_MS)
      }
    ];
    ctx.state.domain.locale = ctx.locale;
    ctx.state.domain.skip_verification = true;
    // (the member may be the one whose plan the domain needs)
    ctx.state.domain.skip_payment_check = true;
    ctx.state.domain.__audit_metadata = {
      user: ctx.state.user,
      ip: ctx.ip,
      userAgent: ctx.get('User-Agent')
    };
    ctx.state.domain = await ctx.state.domain.save();

    try {
      await emailHelper({
        template: 'invite',
        message: { to: email },
        locals: {
          domain: { name: ctx.state.domain.name, id: ctx.state.domain.id },
          inviteToken,
          email,
          days: INVITE_TTL_MS / (24 * 60 * 60 * 1000)
        }
      });
    } catch (err) {
      if (!ctx.api) ctx.flash('error', ctx.translate('INVITE_EMAIL_ERROR'));
      ctx.logger.error(err);
    }

    if (ctx.api) return next();
    ctx.flash('custom', {
      title: ctx.request.t('Success'),
      text: ctx.translate('REQUEST_OK'),
      type: 'success',
      toast: true,
      showConfirmButton: false,
      timer: 3000,
      position: 'top'
    });
    if (ctx.accepts('html')) ctx.redirect('back');
    else ctx.body = { reloadPage: true };
    return;
  }

  // (a pending invite as an admin for the member, see above, is withdrawn
  // when they are set back to a user)
  if (
    ctx.request.body.group === 'user' &&
    Array.isArray(ctx.state.domain.invites) &&
    ctx.state.domain.invites.length > 0
  ) {
    const user = await Users.findById(member.user.id).select('email').lean();
    if (user && isSANB(user.email))
      ctx.state.domain.invites = ctx.state.domain.invites.filter(
        (invite) =>
          invite.group !== 'admin' ||
          normalizeInviteEmail(invite.email) !==
            normalizeInviteEmail(user.email)
      );
  }

  // swap the user group based off ctx.request.body.group
  // <https://github.com/Automattic/mongoose/issues/11522>
  ctx.state.domain.members = ctx.state.domain.members.map((member) => ({
    user: member.user,
    group:
      member.user.toString() === ctx.params.member_id
        ? ctx.request.body.group
        : member.group
  }));

  ctx.state.domain.locale = ctx.locale;
  ctx.state.domain.resolver = ctx.resolver;

  // Set audit metadata for domain update tracking
  ctx.state.domain.__audit_metadata = {
    user: ctx.state.user,
    ip: ctx.ip,
    userAgent: ctx.get('User-Agent')
  };

  ctx.state.domain = await ctx.state.domain.save();

  // if the user being swapped is being downgraded to user
  // and the user has aliases that are either "*" or reserved
  // then we need to re-assign them to the currently logged in user
  // (once saved, since the save can be refused and the member then stays an
  //  admin with their aliases)
  if (ctx.request.body.group === 'user') {
    // (those only an admin may have: the catch-all, regular expressions,
    //  and reserved and restricted names, see `isAdminOnlyName`)
    const updatedAliases = aliases.filter((alias) =>
      Aliases.isAdminOnlyName(alias.name, ctx.state.domain)
    );

    if (updatedAliases.length > 0) {
      let newOwner = ctx.state.user._id;
      if (isCurrentUserBeingUpdated) {
        const otherAdminMember = ctx.state.domain.members.find(
          (member) =>
            member.group === 'admin' &&
            member.user.toString() !== ctx.state.user.id
        );
        if (!otherAdminMember)
          throw Boom.notFound(ctx.translateError('UNKNOWN_ERROR'));
        newOwner = otherAdminMember.user;
      }

      await Aliases.updateMany(
        {
          id: {
            $in: updatedAliases.map((alias) => alias.id)
          }
        },
        {
          user: newOwner
        }
      );
      // (with their Sieve scripts and unsent mail, as change-alias-owner.js)
      const aliasIds = updatedAliases.map((alias) => alias._id);
      await Promise.all([
        SieveScripts.updateMany(
          { alias: { $in: aliasIds } },
          { $set: { user: newOwner } }
        ),
        Emails.updateMany(
          { alias: { $in: aliasIds }, status: { $in: UNSENT } },
          { $set: { user: newOwner } }
        )
      ]);

      const message = `<p class="font-weight-bold">${ctx.translate(
        isCurrentUserBeingUpdated
          ? 'REASSIGNED_ALIASES_FROM_OWNER'
          : 'REASSIGNED_ALIAS_OWNERSHIP'
      )}</p><ul class="mb-0 text-left"><li>${updatedAliases
        .map((alias) => _.escape(alias.name))
        .join('</li><li>')}</li></ul>${
        // (told to the admin the aliases went to, not to their past owner)
        isCurrentUserBeingUpdated
          ? ''
          : await getAliasPasswordsNotice(ctx, updatedAliases)
      }`;

      // flash a message if we're not on the API
      if (!ctx.api) ctx.flash('info', message);

      // send an email in the background
      emailHelper({
        template: 'alert',
        message: {
          to: ctx.state.user.email
        },
        locals: { user: ctx.state.user.toObject(), message }
      })
        .then()
        .catch((err) => ctx.logger.fatal(err));
    }
  }

  if (ctx.api) return next();

  // the user set themselves back to a user of the domain, and if it was the
  // last paid domain they manage, the account (which is what gets billed)
  // may still be on a paid plan, so ask whether to downgrade it too (in
  // place of the toast below)
  if (
    isCurrentUserBeingUpdated &&
    ctx.request.body.group === 'user' &&
    (await shouldAskToDowngradeAccount(ctx))
  )
    flashAskToDowngradeAccount(ctx, ctx.translate('REQUEST_OK'));
  else
    ctx.flash('custom', {
      title: ctx.request.t('Success'),
      text: ctx.translate('REQUEST_OK'),
      type: 'success',
      toast: true,
      showConfirmButton: false,
      timer: 3000,
      position: 'top'
    });

  // (a user who is no longer an admin of the domain cannot open its settings)
  if (isCurrentUserBeingUpdated && ctx.request.body.group === 'user') {
    const redirectTo = ctx.state.l('/my-account/domains');
    if (ctx.accepts('html')) ctx.redirect(redirectTo);
    else ctx.body = { redirectTo };
    return;
  }

  if (ctx.accepts('html')) ctx.redirect('back');
  else ctx.body = { reloadPage: true };
}

module.exports = updateMember;
