/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const punycode = require('node:punycode');

const Boom = require('@hapi/boom');
const _ = require('#helpers/lodash');

const Aliases = require('#models/aliases');
const clearAliasQuotaCache = require('#helpers/clear-alias-quota-cache');
const { getPendingClone } = require('#helpers/clone-queue');

async function updateAlias(ctx, next) {
  ctx.state.alias = await Aliases.findById(ctx.state.alias._id);
  if (!ctx.state.alias)
    throw Boom.badRequest(ctx.translateError('ALIAS_DOES_NOT_EXIST'));

  //
  // IMAP stays as it is while a clone copies the mailbox of this alias, or
  // into it: the original must keep its mailbox, and the clone gets IMAP
  // once its copy is in place (see helpers/clone-queue.js)
  //
  if (
    typeof ctx.state.body.has_imap === 'boolean' &&
    ctx.state.body.has_imap !== ctx.state.alias.has_imap &&
    (await getPendingClone(ctx.client, ctx.state.alias.id))
  )
    throw Boom.conflict(ctx.translateError('ALIAS_CLONE_PENDING'));

  // (the form sends the stored key and certificate back with CRLF line
  // endings, which is not a change of either)
  for (const key of ['public_key', 'smime_certificate']) {
    if (
      ctx.state.body[key] &&
      ctx.state.alias[key] &&
      ctx.state.body[key].replace(/\r\n/g, '\n').trim() ===
        ctx.state.alias[key].replace(/\r\n/g, '\n')
    )
      delete ctx.state.body[key];
  }

  ctx.state.alias = _.extend(ctx.state.alias, ctx.state.body);
  try {
    ctx.state.alias.locale = ctx.locale;
    ctx.state.alias.is_update = true;
    ctx.state.alias = await ctx.state.alias.save();

    // clear alias quota cache when max_quota is updated
    if (typeof ctx.request.body.max_quota !== 'undefined' && ctx.client)
      clearAliasQuotaCache(ctx.client, ctx.state.domain._id)
        .then()
        .catch((err) => ctx.logger.fatal(err));

    // if the body had `has_pgp` or `public_key` and if the values changed
    // then refresh all IMAP sessions with the new updated public key and boolean
    if (
      (ctx.client && typeof ctx.request.body.public_key === 'string') ||
      typeof ctx.request.body.has_pgp !== 'undefined'
    )
      ctx.client.publish('pgp_reload', ctx.state.alias.id);

    // if the body had `has_smime` or `smime_certificate` and if the values changed
    // then refresh all IMAP sessions with the new updated certificate and boolean
    if (
      (ctx.client && typeof ctx.request.body.smime_certificate === 'string') ||
      typeof ctx.request.body.has_smime !== 'undefined'
    )
      ctx.client.publish('smime_reload', ctx.state.alias.id);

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
    const redirectTo = ctx.state.l(
      `/my-account/domains/${punycode.toASCII(ctx.state.domain.name)}/aliases`
    );
    if (ctx.accepts('html')) ctx.redirect(redirectTo);
    else ctx.body = { redirectTo };
  } catch (err) {
    ctx.logger.error(err);
    throw err;
  }
}

module.exports = updateAlias;
