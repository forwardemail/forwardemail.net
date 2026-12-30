/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const Boom = require('@hapi/boom');
const mongoose = require('mongoose');
const isSANB = require('is-string-and-not-blank');
const _ = require('#helpers/lodash');

const isEmail = require('#helpers/is-email');
const sendVerificationEmail = require('#helpers/send-verification-email');
const config = require('#config');
const { Users, Aliases } = require('#models');

const ALIAS_SETTINGS_SCHEMA = Aliases.schema.path('settings')?.schema;
const ALIAS_SETTINGS_PATHS = ALIAS_SETTINGS_SCHEMA
  ? Object.keys(ALIAS_SETTINGS_SCHEMA.paths).filter((path) => path !== '_id')
  : [];
const OPTIONAL_STRING_SETTINGS = [
  {
    path: 'mail.archive_folder',
    errorKey: 'SETTINGS_ARCHIVE_FOLDER_INVALID'
  },
  {
    path: 'mail.sent_folder',
    errorKey: 'SETTINGS_SENT_FOLDER_INVALID'
  },
  {
    path: 'mail.drafts_folder',
    errorKey: 'SETTINGS_DRAFTS_FOLDER_INVALID'
  }
];
const isOptionalString = (value) =>
  value === null || value === undefined || isSANB(value);

function serializeAliasSettings(alias) {
  const sourceSettings = alias?.settings || {};
  const settingsDoc = new Aliases({ settings: sourceSettings }).settings;
  return settingsDoc?.toObject ? settingsDoc.toObject() : {};
}

function serializeAliasResponse(alias, ctx) {
  const storageUsed = alias.has_imap ? alias.storage_used || 0 : 0;
  const maxQuotaPerAlias = alias.has_imap
    ? alias.max_quota ||
      alias.domain.max_quota_per_alias ||
      config.maxQuotaPerAlias
    : 0;

  return {
    id: alias.id,
    object: 'alias',
    name: alias.name,
    email: `${alias.name}@${alias.domain.name}`,
    domain_id: alias.domain.id,
    domain_name: alias.domain.name,
    storage_used: storageUsed,
    storage_quota: maxQuotaPerAlias,
    has_imap: alias.has_imap,
    has_pgp: alias.has_pgp,
    public_key: alias.public_key,
    has_smime: alias.has_smime,
    smime_certificate: alias.smime_certificate,
    has_wkd_disabled: alias.has_wkd_disabled,
    locale: alias.locale || ctx.locale,
    created_at: alias.created_at,
    updated_at: alias.updated_at,
    settings: serializeAliasSettings(alias)
  };
}

async function updateAliasSettingsForContext(ctx, body) {
  const user = ctx.state?.user;
  if (!user || !user.alias_id)
    throw Boom.unauthorized(ctx.translateError('SETTINGS_ALIAS_AUTH_REQUIRED'));

  if (!mongoose.isValidObjectId(user.alias_id))
    throw Boom.unauthorized(ctx.translateError('SETTINGS_INVALID_ALIAS_ID'));

  if (body && typeof body !== 'object')
    throw Boom.badRequest(ctx.translateError('INVALID_REQUEST_BODY'));

  const alias = await Aliases.findById(user.alias_id)
    .populate('domain', 'id name plan max_quota_per_alias')
    .exec();
  if (!alias)
    throw Boom.unauthorized(ctx.translateError('SETTINGS_INVALID_ALIAS_ID'));
  if (!alias.domain)
    throw Boom.notFound(ctx.translateError('DOMAIN_DOES_NOT_EXIST'));

  const updates = {};
  if (body?.settings && _.isPlainObject(body.settings)) {
    for (const path of ALIAS_SETTINGS_PATHS) {
      const value = _.get(body.settings, path);
      if (value === undefined) continue;
      updates[path] = value;
    }
  }

  for (const { path, errorKey } of OPTIONAL_STRING_SETTINGS) {
    if (!Object.prototype.hasOwnProperty.call(updates, path)) continue;
    if (!isOptionalString(updates[path])) {
      throw Boom.badRequest(ctx.translateError(errorKey));
    }
  }

  //
  // Preferences are merged by name: only those sent change, and `null`
  // removes one.  Two devices that each save another preference then keep
  // both, where replacing the whole object would lose one of them.
  //
  if (Object.prototype.hasOwnProperty.call(updates, 'preferences')) {
    if (!_.isPlainObject(updates.preferences))
      throw Boom.badRequest(ctx.translateError('SETTINGS_PREFERENCES_INVALID'));
    const preferences = new Map(
      Object.entries(alias.settings?.preferences || {})
    );
    for (const [name, value] of Object.entries(updates.preferences)) {
      if (value === null) preferences.delete(name);
      else preferences.set(name, value);
    }

    // (names and values are validated by the model when it is saved)
    updates.preferences = Object.fromEntries(preferences);
  }

  for (const [path, value] of Object.entries(updates)) {
    if (value === undefined) continue;
    alias.set(`settings.${path}`, value);
  }

  try {
    await alias.save();
  } catch (err) {
    //
    // A setting that the model refuses has a message of its own, already in
    // the locale of the alias.  Answer with it as written (kept by the
    // validator in `properties`): validation errors are otherwise shown with
    // all but their first letter in lower case (e.g. "imap atom rules").
    //
    const errors = Object.entries(err?.errors || {});
    if (
      err?.name === 'ValidationError' &&
      errors.length > 0 &&
      errors.every(
        ([path, error]) =>
          path.startsWith('settings.') &&
          typeof error?.properties?.message === 'string'
      )
    ) {
      const error = Boom.badRequest(
        _.uniq(errors.map(([, error]) => error.properties.message)).join(' ')
      );
      error.no_translate = true;
      throw error;
    }

    throw err;
  }

  return alias;
}

async function create(ctx) {
  const { body } = ctx.request;

  // (the same check our mail servers apply, so the address can get mail)
  if (!isSANB(body.email) || !isEmail(body.email))
    throw Boom.badRequest(ctx.translateError('INVALID_EMAIL'));

  if (!isSANB(body.password))
    throw Boom.badRequest(ctx.translateError('INVALID_PASSWORD'));

  // register the user
  const query = { email: body.email, locale: ctx.locale };
  query[config.userFields.hasVerifiedEmail] = false;
  query[config.userFields.hasSetPassword] = true;
  query[config.userFields.pendingRecovery] = false;
  query[config.lastLocaleField] = ctx.locale;

  ctx.state.user = await Users.register(query, body.password);

  // send a verification email if needed
  if (!ctx.state.user[config.userFields.hasVerifiedEmail])
    ctx.state.user = await sendVerificationEmail(ctx);

  // send the response
  const object = ctx.state.user.toObject();
  object[config.userFields.apiToken] =
    ctx.state.user[config.userFields.apiToken];
  ctx.body = object;
}

async function retrieve(ctx) {
  // Check if this is alias authentication (has session.db)
  if (ctx.state?.session?.db) {
    // Alias authentication - return alias/mailbox information
    // Fetch the alias with populated user information
    const alias = await Aliases.findById(ctx.state.user.alias_id)
      .populate('user', `id email plan ${config.userFields.isBanned}`)
      .populate('domain', 'id name plan max_quota_per_alias')
      .lean()
      .exec();

    if (!alias) throw Boom.notFound(ctx.translateError('ALIAS_DOES_NOT_EXIST'));
    if (!alias.domain)
      throw Boom.notFound(ctx.translateError('DOMAIN_DOES_NOT_EXIST'));
    if (!alias.user) throw Boom.notFound(ctx.translateError('INVALID_USER'));

    ctx.body = serializeAliasResponse(alias, ctx);
  } else {
    // User authentication - return user account information
    ctx.body = ctx.state.user.toObject();
  }
}

async function disableAPIToken(ctx) {
  ctx.state.user[config.userFields.apiTokenDisabled] = true;
  ctx.state.user = await ctx.state.user.save();
  ctx.body = { [config.userFields.apiTokenDisabled]: true };
}

async function update(ctx) {
  const { body } = ctx.request;

  if (ctx.state?.session?.db) {
    const alias = await updateAliasSettingsForContext(ctx, body);

    if (!alias) throw Boom.notFound(ctx.translateError('ALIAS_DOES_NOT_EXIST'));

    ctx.body = serializeAliasResponse(alias, ctx);
    return;
  }

  //
  // the login email is only changed through the web flow (which requires
  // the password and a confirmation link sent to the new address), since
  // otherwise a leaked API token could be used to take over the account
  // (the current value is accepted as a no-op for clients that echo it back)
  //
  if (
    _.isString(body.email) &&
    body.email.trim().toLowerCase() !==
      String(ctx.state.user.email || '')
        .trim()
        .toLowerCase()
  )
    throw Boom.badRequest(
      ctx.translateError('EMAIL_CHANGE_NOT_ALLOWED_VIA_API')
    );

  if (_.isString(body[config.passport.fields.givenName]))
    ctx.state.user[config.passport.fields.givenName] =
      body[config.passport.fields.givenName];

  if (_.isString(body[config.passport.fields.familyName]))
    ctx.state.user[config.passport.fields.familyName] =
      body[config.passport.fields.familyName];

  if (_.isString(body.avatar_url)) ctx.state.user.avatar_url = body.avatar_url;

  if (_.isString(body[config.userFields.defaultForwardingAddress])) {
    ctx.state.user[config.userFields.defaultForwardingAddress] = isSANB(
      body[config.userFields.defaultForwardingAddress]
    )
      ? body[config.userFields.defaultForwardingAddress].trim()
      : undefined;
  }

  ctx.state.user = await ctx.state.user.save();
  ctx.body = ctx.state.user.toObject();
}

module.exports = {
  create,
  retrieve,
  disableAPIToken,
  update,
  updateAliasSettingsForContext
};
