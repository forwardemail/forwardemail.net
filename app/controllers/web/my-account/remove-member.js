/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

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

async function removeMember(ctx, next) {
  // ctx.params.member_id
  if (!isSANB(ctx.params.member_id))
    throw Boom.notFound(ctx.translateError('INVALID_USER'));

  const member = ctx.state.domain.members.find(
    (member) => member.user && member.user.id === ctx.params.member_id
  );

  if (!member || !member.user)
    throw Boom.notFound(ctx.translateError('INVALID_USER'));

  // don't remove if the domain only has one member
  if (ctx.state.domain.members.length === 1)
    throw Boom.notFound(ctx.translateError('UNKNOWN_ERROR'));

  ctx.state.domain = await Domains.findById(ctx.state.domain._id);
  if (!ctx.state.domain)
    throw Boom.notFound(ctx.translateError('DOMAIN_DOES_NOT_EXIST'));
  ctx.state.domain.members = ctx.state.domain.members.filter(
    (member) => member.user.toString() !== ctx.params.member_id
  );
  // (and their pending invites are withdrawn, e.g. an invite as an admin, so
  // they cannot rejoin with it)
  let { email } = member.user;
  if (typeof email !== 'string') {
    const user = await Users.findById(member.user.id).select('email').lean();
    email = user ? user.email : null;
  }

  if (isSANB(email) && Array.isArray(ctx.state.domain.invites))
    ctx.state.domain.invites = ctx.state.domain.invites.filter(
      (invite) =>
        normalizeInviteEmail(invite.email) !== normalizeInviteEmail(email)
    );
  ctx.state.domain.locale = ctx.locale;
  ctx.state.domain.resolver = ctx.resolver;

  // Set audit metadata for domain update tracking
  ctx.state.domain.__audit_metadata = {
    user: ctx.state.user,
    ip: ctx.ip,
    userAgent: ctx.get('User-Agent')
  };

  ctx.state.domain = await ctx.state.domain.save();

  // re-assign aliases that belonged to this user, now that they are removed
  // (the save above can be refused, e.g. for the only admin of the domain, and
  //  the member then keeps their aliases)
  // (all of them on the domain, not the page of them the request listed,
  //  which its `name`, `recipient`, `page` and `limit` narrow, see
  //  `retrieve-aliases.js`)
  const aliases = await Aliases.find({
    domain: ctx.state.domain._id,
    user: member.user._id
  })
    .select('id name')
    .lean()
    .exec();

  if (aliases.length > 0) {
    // if the user is removing themselves
    // then just remove the existing aliases of theirs
    if (member.user.id === ctx.state.user.id) {
      await Aliases.deleteMany({
        id: {
          $in: aliases.map((alias) => alias.id)
        }
      });
      const message = `<p class="font-weight-bold">${ctx.translate(
        'REMOVED_ALIASES_FROM_OWNER'
      )}</p><ul class="mb-0 text-left"><li>${aliases
        .map((alias) => _.escape(alias.name))
        .join('</li><li>')}</li></ul>`;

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
    } else {
      await Aliases.updateMany(
        {
          id: {
            $in: aliases.map((alias) => alias.id)
          }
        },
        {
          user: ctx.state.user._id
        }
      );
      // (with their Sieve scripts and unsent mail, as change-alias-owner.js)
      const aliasIds = aliases.map((alias) => alias._id);
      await Promise.all([
        SieveScripts.updateMany(
          { alias: { $in: aliasIds } },
          { $set: { user: ctx.state.user._id } }
        ),
        Emails.updateMany(
          { alias: { $in: aliasIds }, status: { $in: UNSENT } },
          { $set: { user: ctx.state.user._id } }
        )
      ]);
      const message = `<p class="font-weight-bold">${ctx.translate(
        'REASSIGNED_ALIAS_OWNERSHIP'
      )}</p><ul class="mb-0 text-left"><li>${aliases
        .map((alias) => _.escape(alias.name))
        .join('</li><li>')}</li></ul>${await getAliasPasswordsNotice(
        ctx,
        aliases
      )}`;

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

  if (ctx.api) {
    // (a user who left the domain can no longer retrieve it)
    if (member.user.id === ctx.state.user.id) {
      ctx.body = { message: ctx.translate('REQUEST_OK') };
      return;
    }

    return next();
  }

  // the user left the domain, and if it was the last paid domain they
  // manage, the account (which is what gets billed) may still be on a paid
  // plan, so ask whether to downgrade it too (in place of the toast below)
  if (
    member.user.id === ctx.state.user.id &&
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

  // (a user who left the domain can no longer open its pages)
  if (member.user.id === ctx.state.user.id) {
    const redirectTo = ctx.state.l('/my-account/domains');
    if (ctx.accepts('html')) ctx.redirect(redirectTo);
    else ctx.body = { redirectTo };
    return;
  }

  if (ctx.accepts('html')) ctx.redirect('back');
  else ctx.body = { reloadPage: true };
}

module.exports = removeMember;
