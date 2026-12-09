/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const Boom = require('@hapi/boom');
const isSANB = require('is-string-and-not-blank');
const previewEmail = require('preview-email');

const { isResendable } = require('./resend-email');
const config = require('#config');
const getEmailDeliveryTime = require('#helpers/get-email-delivery-time');
const { Domains, Emails, Aliases } = require('#models');

async function retrieveEmail(ctx, next) {
  if (!isSANB(ctx.params.id))
    throw Boom.notFound(ctx.translateError('EMAIL_DOES_NOT_EXIST'));

  // Extract the ID (remove .eml extension if present)
  const emailId = ctx.params.id.replace('.eml', '');

  const isAliasAuth = Boolean(ctx.state?.session?.db);

  if (isAliasAuth) {
    // Alias authentication - only allow alias-scoped access
    ctx.state.email = await Emails.findOne({
      $or: [
        {
          id: emailId,
          alias: ctx.state.user.alias_id,
          domain: ctx.state.user.domain_id
        },
        {
          messageId: emailId,
          alias: ctx.state.user.alias_id,
          domain: ctx.state.user.domain_id
        }
      ]
    });
  } else {
    // user must be domain admin or alias owner of the email
    const [domains, aliases, aliasDomains] = await Promise.all([
      Domains.distinct('_id', {
        has_smtp: true,
        // is_smtp_suspended: false,
        members: {
          $elemMatch: {
            user: ctx.state.user._id,
            group: 'admin'
          }
        }
      }),
      Aliases.distinct('_id', {
        user: ctx.state.user._id
      }),
      Aliases.distinct('domain', {
        user: ctx.state.user._id
      })
    ]);

    // (only the domains of the user's aliases, not every domain with SMTP)
    const goodDomains =
      aliasDomains.length === 0
        ? []
        : await Domains.distinct('_id', {
            _id: { $in: aliasDomains },
            has_smtp: true
            // is_smtp_suspended: false
          });

    // Try to find by ID first, then by messageId
    ctx.state.email = await Emails.findOne({
      $or: [
        {
          id: emailId,
          alias: { $in: aliases },
          domain: { $in: goodDomains }
        },
        {
          id: emailId,
          domain: { $in: domains }
        },
        {
          messageId: emailId,
          alias: { $in: aliases },
          domain: { $in: goodDomains }
        },
        {
          messageId: emailId,
          domain: { $in: domains }
        }
      ]
    });
  }

  if (!ctx.state.email)
    throw Boom.notFound(ctx.translateError('EMAIL_DOES_NOT_EXIST'));

  // (for the Resend button)
  ctx.state.isResendable = isResendable;
  // (for its delivery time, see app/views/my-account/emails/retrieve.pug)
  ctx.state.getEmailDeliveryTime = getEmailDeliveryTime;

  // (the message is only read to be shown or downloaded, not to be removed
  // or resent)
  if (!ctx.api && ['GET', 'HEAD'].includes(ctx.method)) {
    // eml download
    if (ctx.params.id.endsWith('.eml')) {
      // (a download, never shown in the browser on our own origin)
      ctx.attachment(`${ctx.state.email._id}.eml`);
      ctx.type = 'message/rfc822';
      ctx.body = await Emails.getMessage(ctx.state.email.message);
      return;
    }

    try {
      const message = await Emails.getMessage(ctx.state.email.message);
      ctx.state.html = await previewEmail(message, config.previewEmailOptions);
    } catch (err) {
      ctx.flash('error', ctx.translate('EMAIL_PREVIEW_ERROR'));
      ctx.logger.fatal(err);
    }
  }

  return next();
}

module.exports = retrieveEmail;
