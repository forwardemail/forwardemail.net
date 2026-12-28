/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const punycode = require('node:punycode');

const RE2 = require('re2');
const Boom = require('@hapi/boom');
const bytes = require('@forwardemail/bytes');
const isSANB = require('is-string-and-not-blank');
const { boolean } = require('boolean');
const { isPort } = require('@forwardemail/validator');
const _ = require('#helpers/lodash');

const { Domains, Users } = require('#models');
const checkS3BucketAccess = require('#helpers/check-s3-bucket-access');
const clearAliasQuotaCache = require('#helpers/clear-alias-quota-cache');
const isValidS3BucketName = require('#helpers/is-valid-s3-bucket-name');
const { getDomainSmtpLimitAsync } = require('#helpers/get-domain-smtp-limit');
const { isPrivateHostResolved } = require('#helpers/is-private-host');

//
// NOTE: this regex is not safe according to `safe-regex2` so we use `re2` to wrap it
//       https://github.com/visionmedia/bytes.js/blob/9ddc13b6c66e0cb293616fba246e05db4b6cef4d/index.js#L37C5-L37C16
//
const REGEX_BYTES = new RE2(/^((-|\+)?(\d+(?:\.\d+)?)) *(kb|mb|gb|tb|pb)$/i);

//
// Validate the custom S3 endpoint and bucket before the public bucket probe.
// The probe runs before the model's own validation, so without this a
// private endpoint (e.g. http://169.254.169.254) would be requested first.
//
async function validateCustomS3Target(ctx) {
  const { domain } = ctx.state;

  let url;
  try {
    url = new URL(domain.s3_endpoint);
  } catch {
    throw Boom.badRequest(ctx.translateError('CUSTOM_S3_INVALID_ENDPOINT'));
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw Boom.badRequest(ctx.translateError('CUSTOM_S3_INVALID_ENDPOINT'));

  if (await isPrivateHostResolved(url.hostname, ctx.resolver))
    throw Boom.badRequest(ctx.translateError('INVALID_LOCALHOST_URL'));

  // (same condition as the model so a previously saved name is not re-checked)
  if (
    (domain.isModified('s3_bucket') || domain.isModified('has_custom_s3')) &&
    !isValidS3BucketName(domain.s3_bucket)
  )
    throw Boom.badRequest(ctx.translateError('CUSTOM_S3_INVALID_BUCKET'));
}

async function updateDomain(ctx, next) {
  ctx.state.domain = await Domains.findById(ctx.state.domain._id).select(
    '+s3_access_key_id +s3_secret_access_key'
  );
  if (!ctx.state.domain)
    throw Boom.notFound(ctx.translateError('DOMAIN_DOES_NOT_EXIST'));

  // Custom SMTP Port Forwarding
  if (isSANB(ctx.request.body.smtp_port)) {
    if (isPort(ctx.request.body.smtp_port))
      ctx.state.domain.smtp_port = ctx.request.body.smtp_port;
    else throw Boom.badRequest(ctx.translateError('INVALID_PORT'));
  }

  // Domain message retention period for outbound SMTP emails
  if (typeof ctx.request.body.retention_days === 'number') {
    ctx.state.domain.retention_days = Number.parseInt(
      ctx.request.body.retention_days,
      10
    );
  } else if (typeof ctx.request.body.retention_days === 'string') {
    ctx.state.domain.retention_days = Number.parseInt(
      ctx.request.body.retention_days,
      10
    );
  }

  // Boolean settings for bounce webhooks, spam, and requiring recipient verification
  if (ctx.api) {
    // bounce webhook
    if (typeof ctx.request.body.bounce_webhook === 'string') {
      ctx.state.domain.bounce_webhook =
        ctx.request.body.bounce_webhook === ''
          ? undefined
          : ctx.request.body.bounce_webhook;
    } else if (ctx.request.body.bounce_webhook === false) {
      ctx.state.domain.bounce_webhook = undefined;
    }

    //
    // max_quota_per_alias
    // (string -> bytes)
    // (number -> already bytes)
    //
    if (
      typeof ctx.request.body.max_quota_per_alias !== 'undefined' &&
      typeof ctx.request.body.max_quota_per_alias !== 'string'
    )
      throw Boom.badRequest(ctx.translateError('INVALID_BYTES'));
    else if (isSANB(ctx.request.body.max_quota_per_alias)) {
      // NOTE: this validation should be moved to `validate-domain.js`
      if (!REGEX_BYTES.test(ctx.request.body.max_quota_per_alias))
        throw Boom.badRequest(ctx.translateError('INVALID_BYTES'));
      ctx.state.domain.max_quota_per_alias = bytes(
        ctx.request.body.max_quota_per_alias
      );
    }

    //
    // alias_default_smtp_limit
    // (the default SMTP limit applied to newly created aliases)
    //
    if (typeof ctx.request.body.alias_default_smtp_limit !== 'undefined') {
      const limit = Number.parseInt(
        ctx.request.body.alias_default_smtp_limit,
        10
      );
      if (!Number.isFinite(limit) || limit < 0) {
        throw Boom.badRequest(ctx.translateError('ALIAS_SMTP_LIMIT_INVALID'));
      }

      // Cannot exceed the domain's effective SMTP limit
      if (limit > 0) {
        const domainSmtpLimit = await getDomainSmtpLimitAsync(
          ctx.state.domain,
          Users
        );
        if (limit > domainSmtpLimit) {
          throw Boom.badRequest(
            ctx.translateError(
              'ALIAS_DEFAULT_SMTP_LIMIT_EXCEEDS_DOMAIN',
              domainSmtpLimit
            )
          );
        }
      }

      ctx.state.domain.alias_default_smtp_limit = limit;
    }

    // require paid plan (note that the API middleware already does this)
    for (const bool of [
      'has_adult_content_protection',
      'has_executable_protection',
      'has_recipient_verification',
      'ignore_mx_check',
      'allow_subdomain_forwarding',
      'has_delivery_logs',
      'require_tls_inbound',
      'has_tunnel',
      'has_custom_s3'
    ]) {
      if (_.isBoolean(ctx.request.body[bool]) || isSANB(ctx.request.body[bool]))
        ctx.state.domain[bool] = boolean(ctx.request.body[bool]);
    }

    // Custom S3 storage fields (API)
    if (
      ctx.state.domain.has_custom_s3 ||
      _.isBoolean(ctx.request.body.has_custom_s3) ||
      isSANB(ctx.request.body.has_custom_s3)
    ) {
      for (const field of [
        's3_endpoint',
        's3_access_key_id',
        's3_secret_access_key',
        's3_region',
        's3_bucket'
      ]) {
        // For credential fields, only overwrite if user provided a new value
        // (the form leaves them blank to keep existing encrypted credentials)
        if (field === 's3_access_key_id' || field === 's3_secret_access_key') {
          if (isSANB(ctx.request.body[field])) {
            ctx.state.domain[field] = ctx.request.body[field];
            // (also when it is the same, for a key stored in plain text)
            ctx.state.domain.markModified(field);
          }
        } else if (typeof ctx.request.body[field] === 'string') {
          ctx.state.domain[field] = ctx.request.body[field];
        }
      }

      // Validate that the bucket is not publicly accessible (API)
      if (
        ctx.state.domain.has_custom_s3 &&
        isSANB(ctx.state.domain.s3_endpoint) &&
        isSANB(ctx.state.domain.s3_bucket)
      ) {
        await validateCustomS3Target(ctx);
        try {
          const isPublic = await checkS3BucketAccess(
            ctx.state.domain.s3_endpoint,
            ctx.state.domain.s3_bucket,
            10000,
            ctx.resolver
          );
          if (isPublic) {
            throw Boom.badRequest(
              ctx.translateError('CUSTOM_S3_PUBLIC_BUCKET')
            );
          }
        } catch (err) {
          if (err.isBoom) throw err;
          ctx.logger.warn(err);
        }
      }
    }
  } else
    switch (ctx.request.body._section) {
      case 'bounce_webhook': {
        ctx.state.domain.bounce_webhook =
          ctx.request.body.bounce_webhook === ''
            ? undefined
            : ctx.request.body.bounce_webhook;
        break;
      }

      case 'max_quota_per_alias': {
        // NOTE: this validation should be moved to `validate-domain.js`
        if (
          !isSANB(ctx.request.body.max_quota_per_alias) ||
          !REGEX_BYTES.test(ctx.request.body.max_quota_per_alias)
        )
          throw Boom.badRequest(ctx.translateError('INVALID_BYTES'));
        ctx.state.domain.max_quota_per_alias = bytes(
          ctx.request.body.max_quota_per_alias
        );
        break;
      }

      case 'alias_default_smtp_limit': {
        // require paid plan
        if (ctx.state.domain.plan === 'free')
          throw Boom.paymentRequired(
            ctx.translateError(
              'PLAN_UPGRADE_REQUIRED',
              ctx.state.l(
                `/my-account/domains/${punycode.toASCII(
                  ctx.state.domain.name
                )}/billing?plan=enhanced_protection`
              )
            )
          );
        const limitStr = ctx.request.body.alias_default_smtp_limit;
        // Allow clearing (empty string or '0' sets to 0 = disabled)
        const limit =
          !isSANB(limitStr) || limitStr === '0'
            ? 0
            : Number.parseInt(limitStr, 10);
        if (!Number.isFinite(limit) || limit < 0) {
          throw Boom.badRequest(ctx.translateError('ALIAS_SMTP_LIMIT_INVALID'));
        }

        // Cannot exceed the domain's effective SMTP limit
        if (limit > 0) {
          const domainSmtpLimit = await getDomainSmtpLimitAsync(
            ctx.state.domain,
            Users
          );
          if (limit > domainSmtpLimit) {
            throw Boom.badRequest(
              ctx.translateError(
                'ALIAS_DEFAULT_SMTP_LIMIT_EXCEEDS_DOMAIN',
                domainSmtpLimit
              )
            );
          }
        }

        ctx.state.domain.alias_default_smtp_limit = limit;
        break;
      }

      case 'spam_scanner_settings': {
        // require paid plan
        if (ctx.state.domain.plan === 'free')
          throw Boom.paymentRequired(
            ctx.translateError(
              'PLAN_UPGRADE_REQUIRED',
              ctx.state.l(
                `/my-account/domains/${punycode.toASCII(
                  ctx.state.domain.name
                )}/billing?plan=enhanced_protection`
              )
            )
          );
        for (const bool of [
          'has_adult_content_protection',
          'has_executable_protection'
        ]) {
          ctx.state.domain[bool] = boolean(ctx.request.body[bool]);
        }

        break;
      }

      case 'recipient_verification': {
        // require paid plan
        if (ctx.state.domain.plan === 'free')
          throw Boom.paymentRequired(
            ctx.translateError(
              'PLAN_UPGRADE_REQUIRED',
              ctx.state.l(
                `/my-account/domains/${punycode.toASCII(
                  ctx.state.domain.name
                )}/billing?plan=enhanced_protection`
              )
            )
          );
        ctx.state.domain.has_recipient_verification = boolean(
          ctx.request.body.has_recipient_verification
        );

        break;
      }

      case 'ignore_mx_check': {
        // require paid plan
        if (ctx.state.domain.plan === 'free')
          throw Boom.paymentRequired(
            ctx.translateError(
              'PLAN_UPGRADE_REQUIRED',
              ctx.state.l(
                `/my-account/domains/${punycode.toASCII(
                  ctx.state.domain.name
                )}/billing?plan=enhanced_protection`
              )
            )
          );
        ctx.state.domain.ignore_mx_check = boolean(
          ctx.request.body.ignore_mx_check
        );

        break;
      }

      case 'allow_subdomain_forwarding': {
        // require paid plan
        if (ctx.state.domain.plan === 'free')
          throw Boom.paymentRequired(
            ctx.translateError(
              'PLAN_UPGRADE_REQUIRED',
              ctx.state.l(
                `/my-account/domains/${punycode.toASCII(
                  ctx.state.domain.name
                )}/billing?plan=enhanced_protection`
              )
            )
          );
        ctx.state.domain.allow_subdomain_forwarding = boolean(
          ctx.request.body.allow_subdomain_forwarding
        );

        break;
      }

      case 'has_delivery_logs': {
        // require paid plan
        if (ctx.state.domain.plan === 'free')
          throw Boom.paymentRequired(
            ctx.translateError(
              'PLAN_UPGRADE_REQUIRED',
              ctx.state.l(
                `/my-account/domains/${punycode.toASCII(
                  ctx.state.domain.name
                )}/billing?plan=enhanced_protection`
              )
            )
          );
        ctx.state.domain.has_delivery_logs = boolean(
          ctx.request.body.has_delivery_logs
        );

        break;
      }

      case 'require_tls_inbound': {
        // require paid plan
        if (ctx.state.domain.plan === 'free')
          throw Boom.paymentRequired(
            ctx.translateError(
              'PLAN_UPGRADE_REQUIRED',
              ctx.state.l(
                `/my-account/domains/${punycode.toASCII(
                  ctx.state.domain.name
                )}/billing?plan=enhanced_protection`
              )
            )
          );
        ctx.state.domain.require_tls_inbound = boolean(
          ctx.request.body.require_tls_inbound
        );

        break;
      }

      case 'has_tunnel': {
        // require paid plan
        if (ctx.state.domain.plan === 'free')
          throw Boom.paymentRequired(
            ctx.translateError(
              'PLAN_UPGRADE_REQUIRED',
              ctx.state.l(
                `/my-account/domains/${punycode.toASCII(
                  ctx.state.domain.name
                )}/billing?plan=enhanced_protection`
              )
            )
          );
        ctx.state.domain.has_tunnel = boolean(ctx.request.body.has_tunnel);

        break;
      }

      case 'custom_s3_storage': {
        // require paid plan
        if (ctx.state.domain.plan === 'free')
          throw Boom.paymentRequired(
            ctx.translateError(
              'PLAN_UPGRADE_REQUIRED',
              ctx.state.l(
                `/my-account/domains/${punycode.toASCII(
                  ctx.state.domain.name
                )}/billing?plan=enhanced_protection`
              )
            )
          );

        ctx.state.domain.has_custom_s3 = boolean(
          ctx.request.body.has_custom_s3
        );

        if (ctx.state.domain.has_custom_s3) {
          if (isSANB(ctx.request.body.s3_endpoint))
            ctx.state.domain.s3_endpoint = ctx.request.body.s3_endpoint;
          for (const field of ['s3_access_key_id', 's3_secret_access_key']) {
            if (isSANB(ctx.request.body[field])) {
              ctx.state.domain[field] = ctx.request.body[field];
              // (also when it is the same, for a key stored in plain text)
              ctx.state.domain.markModified(field);
            }
          }

          if (isSANB(ctx.request.body.s3_region))
            ctx.state.domain.s3_region = ctx.request.body.s3_region;
          if (isSANB(ctx.request.body.s3_bucket))
            ctx.state.domain.s3_bucket = ctx.request.body.s3_bucket;

          //
          // Validate that the bucket is not publicly accessible
          // before allowing the user to save the configuration
          //
          if (
            isSANB(ctx.state.domain.s3_endpoint) &&
            isSANB(ctx.state.domain.s3_bucket)
          ) {
            await validateCustomS3Target(ctx);
            try {
              const isPublic = await checkS3BucketAccess(
                ctx.state.domain.s3_endpoint,
                ctx.state.domain.s3_bucket,
                10000,
                ctx.resolver
              );
              if (isPublic) {
                throw Boom.badRequest(
                  ctx.translateError('CUSTOM_S3_PUBLIC_BUCKET')
                );
              }
            } catch (err) {
              if (err.isBoom) throw err;
              // If the check itself fails (network error, etc.),
              // log it but allow the save to proceed
              ctx.logger.warn(err);
            }
          }
        }

        break;
      }
      // No default
    }

  // custom verification IFF allowed
  if (
    !ctx.api &&
    ctx.request.body._section === 'custom_verification_template'
  ) {
    // require paid plan
    if (
      ctx.state.domain.plan === 'free' ||
      !ctx.state.domain.has_custom_verification
    )
      throw Boom.paymentRequired(
        ctx.translateError(
          'PLAN_UPGRADE_REQUIRED',
          ctx.state.l(
            `/my-account/domains/${punycode.toASCII(
              ctx.state.domain.name
            )}/billing?plan=enhanced_protection`
          )
        )
      );
    for (const prop of ['name', 'email', 'subject', 'redirect', 'html']) {
      if (_.isString(ctx.request.body[`custom_verification_${prop}`])) {
        ctx.state.domain.custom_verification[prop] = isSANB(
          ctx.request.body[`custom_verification_${prop}`]
        )
          ? ctx.request.body[`custom_verification_${prop}`]
          : '';
      }
    }
  }

  // TODO: eventually let users customize the text portion (for now we use html-to-text)

  ctx.state.domain.locale = ctx.locale;
  //
  // Mail Server Tunnel and a custom SMTP port are two ways to reach the
  // domain's own mail server (through the tunnel app, or by connecting to
  // it), so only one of them is set
  //
  if (
    (ctx.state.domain.isModified('has_tunnel') ||
      ctx.state.domain.isModified('smtp_port')) &&
    ctx.state.domain.has_tunnel &&
    isSANB(ctx.state.domain.smtp_port) &&
    ctx.state.domain.smtp_port !== '25'
  )
    throw Boom.badRequest(ctx.translateError('TUNNEL_CUSTOM_PORT_CONFLICT'));

  ctx.state.domain.skip_verification = true;

  // Set audit metadata for domain update tracking
  ctx.state.domain.__audit_metadata = {
    user: ctx.state.user,
    ip: ctx.ip,
    userAgent: ctx.get('User-Agent')
  };

  ctx.state.domain = await ctx.state.domain.save();

  if (typeof ctx.request.body.max_quota_per_alias !== 'undefined')
    clearAliasQuotaCache(ctx.client, ctx.state.domain._id)
      .then()
      .catch((err) => ctx.logger.fatal(err));

  // clear cache for settings (used by SMTP)
  if (ctx.state.domain.plan !== 'free' && ctx.state.domain.has_txt_record)
    ctx.client
      .del(`v1_settings:${ctx.state.domain.name}`)
      .then()
      .catch((err) => ctx.logger.fatal(err));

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
}

module.exports = updateDomain;
