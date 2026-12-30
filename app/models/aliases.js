/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { Buffer } = require('node:buffer');
const punycode = require('node:punycode');

const Boom = require('@hapi/boom');
const Redis = require('@ladjs/redis');
const sharedConfig = require('@ladjs/shared-config');
const RE2 = require('re2');
const bytes = require('@forwardemail/bytes');
const regexParser = require('regex-parser');
const isFQDN = require('is-fqdn');
const isSANB = require('is-string-and-not-blank');
const mongoose = require('mongoose');
const mongooseCommonPlugin = require('mongoose-common-plugin');
const ms = require('ms');
const reservedAdminList = require('reserved-email-addresses-list/admin-list.json');
const reservedEmailAddressesList = require('reserved-email-addresses-list');
const slug = require('speakingurl');
const striptags = require('striptags');
const { boolean } = require('boolean');
const { generateSlug } = require('random-word-slugs');
const { isIP, isURL } = require('@forwardemail/validator');
const _ = require('#helpers/lodash');

// <https://github.com/Automattic/mongoose/issues/5534>
mongoose.Error.messages = require('@ladjs/mongoose-error-messages');

const isEmail = require('#helpers/is-email');
const config = require('#config');
const createPassword = require('#helpers/create-password');
const createTangerine = require('#helpers/create-tangerine');
const emailHelper = require('#helpers/email');
const getCertInfo = require('#helpers/get-cert-info');
const getKeyInfo = require('#helpers/get-key-info');
const getUsernameVariants = require('#helpers/get-username-variants');
const i18n = require('#helpers/i18n');
const logger = require('#helpers/logger');
const { detectInvisibleUnicode } = require('#helpers/detect-invisible-unicode');
const { guardTokenPaths } = require('#helpers/token-guard');
const {
  addRevocationDeleteHooks,
  addRevocationQueryHooks,
  revokeFromModel
} = require('#helpers/credential-revocation');
const PushTokens = require('#models/push-tokens');

const REGEX_FLAG_ENDINGS = ['/gi', '/ig', '/g', '/i', '/'];

// <https://1loc.dev/string/check-if-a-string-consists-of-a-repeated-character-sequence/>
const consistsRepeatedSubstring = (str) =>
  `${str}${str}`.indexOf(str, 1) !== str.length;

// <https://github.com/validatorjs/validator.js/blob/master/src/lib/isEmail.js>
const quotedEmailUserUtf8 = new RE2(
  // eslint-disable-next-line no-control-regex
  /^([\s\u0001-\u0008\u000E-\u001F!\u0023-\u005B\u005D-\u007F\u00A0-\uD7FF\uF900-\uFDCF\uFDF0-\uFFEF]|(\\[\u0001-\u0009\u000B-\u007F\u00A0-\uD7FF\uF900-\uFDCF\uFDF0-\uFFEF]))*$/i
);

const Token = new mongoose.Schema({
  description: {
    type: String,
    select: false,
    maxlength: 150,
    trim: true
  },
  salt: {
    type: String,
    select: false,
    required: true
  },
  hash: {
    type: String,
    select: false,
    required: true
  },
  has_pbkdf2_migration: {
    type: Boolean,
    default: false,
    select: false
  }
});

Token.plugin(mongooseCommonPlugin, {
  object: 'token',
  omitCommonFields: false,
  omitExtraFields: [
    '_id',
    '__v',
    'description',
    'salt',
    'hash',
    'has_pbkdf2_migration'
  ],
  uniqueId: false,
  locale: false
});

//
// Apple Push Notification Service registration entry.
//
// Populated by:
//   - IMAP XAPPLEPUSHSERVICE command (Mail) — see `helpers/imap/on-xapplepushservice.js`
//   - CalDAV / CardDAV `POST /apns` subscription endpoint (Calendar, Contacts)
//     per Apple `caldav-pubsubdiscovery.txt` extension — see
//     `helpers/dav-apns-subscribe.js`
//
// Filtered by `subtopic` when pushes are sent so a Mail-only registration
// does NOT receive Calendar/Contact pushes (and vice versa) — pushes sent
// with the wrong topic+account-id pair are silently dropped by iOS
// dataaccessd, so without this filter pushes appear to fire but never
// reach the user.
//
const APS = new mongoose.Schema({
  account_id: {
    type: String,
    index: true
  },
  device_token: {
    type: String,
    index: true
  },
  subtopic: {
    type: String,
    enum: [
      'com.apple.mobilemail',
      'com.apple.mobilecal',
      'com.apple.mobileaddressbook'
    ]
  },
  // Mail-only: list of mailbox paths the device is subscribed to.
  mailboxes: [String],
  // Mail-only: APNs topic the IMAP server gave the device in its
  // XAPPLEPUSHSERVICE reply; the device only accepts pushes on that topic,
  // so pushes are sent on it (absent on rows registered before it was kept)
  topic: String,
  // CalDAV/CardDAV-only: opaque push key advertised to the client via
  // <CS:pushkey>; iOS sends it back in the registration POST so the server
  // knows which collection (calendar / addressbook) to associate the
  // device token with.  Forward Email derives this from the alias_id +
  // a stable per-collection token; treated as opaque here.
  key: {
    type: String,
    index: true
  }
});

APS.plugin(mongooseCommonPlugin, {
  object: 'aps',
  omitCommonFields: false,
  omitExtraFields: ['_id', '__v'],
  uniqueId: false,
  locale: false
});

const COLOR_REGEX = /^#([A-Fa-f\d]{6}|[A-Fa-f\d]{8})$/;
// Allow standard atom characters plus leading "\" or "$" so we can return reserved conflicts instead of 400s
const KEYWORD_REGEX = /^([A-Za-z\d]|[\\$])[\w.-]*$/;
const normalizeLabelKeyword = (keyword) =>
  String(keyword || '')
    .trim()
    .toLowerCase();
const isValidLabelKeyword = (keyword) =>
  isSANB(keyword) && KEYWORD_REGEX.test(normalizeLabelKeyword(keyword));
const isValidLabelColor = (color) => COLOR_REGEX.test(String(color).trim());

function getLocale(doc) {
  if (!doc) return undefined;
  if (doc.locale) return doc.locale;
  if (typeof doc.ownerDocument === 'function') {
    const owner = doc.ownerDocument();
    if (owner?.locale) return owner.locale;
  }

  return i18n.config.defaultLocale;
}

//
// Preferences of the mail apps (e.g. the theme or the email signature), kept
// with the alias so that every device signed in to it has the same ones.
//
// They mean nothing to the server, so each is a string under a plain name
// and the whole is small: the alias is read on every sign-in.  A name that
// reads like a key or a password is refused, since those stay on the device.
//
const PREFERENCES = {
  maxKeys: 100,
  maxValueLength: 32768,
  maxBytes: 131072
};
const PREFERENCE_NAME_REGEX = /^[a-z][a-z\d_]{0,63}$/;
const PREFERENCE_SECRET_REGEX =
  /pgp|passphrase|password|passwd|secret|token|credential|private_key/;
const PREFERENCE_RESERVED_NAMES = new Set([
  'constructor',
  'prototype',
  'hasownproperty',
  'tostring',
  'valueof'
]);
const isValidPreferenceName = (name) =>
  typeof name === 'string' &&
  PREFERENCE_NAME_REGEX.test(name) &&
  !PREFERENCE_SECRET_REGEX.test(name) &&
  !PREFERENCE_RESERVED_NAMES.has(name);

function validatePreferences(value) {
  if (value === undefined || value === null) return true;
  if (!_.isPlainObject(value)) return false;
  const names = Object.keys(value);
  if (names.length > PREFERENCES.maxKeys) return false;
  let size = 0;
  for (const name of names) {
    const item = value[name];
    if (!isValidPreferenceName(name)) return false;
    if (typeof item !== 'string' || item.length > PREFERENCES.maxValueLength)
      return false;
    size += Buffer.byteLength(name) + Buffer.byteLength(item);
    if (size > PREFERENCES.maxBytes) return false;
  }

  return true;
}

function validateLabelSettingsMinimal(value) {
  if (value === undefined || value === null) return true;
  if (!_.isPlainObject(value)) return false;
  return _.every(value, (item, keyword) => {
    if (!isValidLabelKeyword(keyword)) return false;
    if (!_.isPlainObject(item)) return false;
    if (item.color === undefined || item.color === null) return true;
    return isValidLabelColor(item.color);
  });
}

const AliasSettings = new mongoose.Schema(
  {
    mail: {
      archive_folder: {
        type: String,
        trim: true,
        default: null,
        validate: {
          validator(value) {
            return value === null || value === undefined || isSANB(value);
          },
          message() {
            return i18n.translate(
              'SETTINGS_ARCHIVE_FOLDER_INVALID',
              getLocale(this)
            );
          }
        }
      },
      sent_folder: {
        type: String,
        trim: true,
        default: null,
        validate: {
          validator(value) {
            return value === null || value === undefined || isSANB(value);
          },
          message() {
            return i18n.translate(
              'SETTINGS_SENT_FOLDER_INVALID',
              getLocale(this)
            );
          }
        }
      },
      drafts_folder: {
        type: String,
        trim: true,
        default: null,
        validate: {
          validator(value) {
            return value === null || value === undefined || isSANB(value);
          },
          message() {
            return i18n.translate(
              'SETTINGS_DRAFTS_FOLDER_INVALID',
              getLocale(this)
            );
          }
        }
      }
    },
    label_settings: {
      type: Object,
      default: () => ({}),
      validate: {
        validator(value) {
          return validateLabelSettingsMinimal(value);
        },
        message() {
          return i18n.translate(
            'SETTINGS_LABEL_KEYWORD_INVALID',
            getLocale(this)
          );
        }
      }
    },
    preferences: {
      type: Object,
      default: () => ({}),
      validate: {
        validator(value) {
          return validatePreferences(value);
        },
        message() {
          return i18n.translate(
            'SETTINGS_PREFERENCES_INVALID',
            getLocale(this)
          );
        }
      }
    },
    aliases: {
      defaults: {
        type: Object,
        default: () => ({}),
        set(value) {
          this.__aliasesDefaultsWasArray = Array.isArray(value);
          return value;
        },
        validate: {
          validator(value) {
            if (value === undefined || value === null) return true;
            if (this.__aliasesDefaultsWasArray) return false;
            return value instanceof Map || _.isPlainObject(value);
          },
          message() {
            return i18n.translate(
              'SETTINGS_ALIASES_DEFAULTS_MUST_BE_OBJECT',
              getLocale(this)
            );
          }
        }
      }
    }
  },
  { _id: false, minimize: false }
);

const Aliases = new mongoose.Schema({
  // if a rekey operation is being performed then don't allow auth or read/write
  is_rekey: {
    type: Boolean,
    default: false
  },

  // timestamp when the rekey operation was initiated
  // (used by cleanup job and startup recovery to detect stuck rekeys)
  rekey_started_at: {
    type: Date
  },

  // Previous tokens are retained only while an asynchronous rekey is running.
  // They allow failure and crash recovery to atomically restore the password
  // that still decrypts the live SQLite mailbox.
  rekey_previous_tokens: {
    type: [Token],
    default: [],
    select: false
  },

  // Correlates a queued job to one specific password-rotation attempt. The
  // worker claims this operation before altering SQLite so a lost WSP reply
  // can safely roll back only work that never started.
  rekey_id: {
    type: String,
    select: false
  },
  rekey_processing: {
    type: Boolean,
    default: false,
    select: false
  },

  // When the (single) sqlite-worker claimed the operation.  Recovery measures
  // the age of claimed work from here, not from `rekey_started_at`: a job can
  // wait in the Redis queue for a long time before it is picked up.
  rekey_claimed_at: {
    type: Date,
    select: false
  },

  // Inode of the rekeyed copy, recorded immediately before it is renamed
  // over the live database (a rename preserves the inode).  Recovery can
  // therefore tell with certainty whether the swap happened -- the live file
  // carries this inode -- and finalize the rotation (the mailbox can only be
  // decrypted with the NEW password) instead of restoring the previous
  // tokens.  Stored as a string since inode numbers may exceed 2^53.
  rekey_swap_ino: {
    type: String,
    select: false
  },
  rekey_swapped_at: {
    type: Date,
    select: false
  },

  // alias specific max quota (set by admins only)
  max_quota: {
    type: Number,
    min: 0,
    //
    // NOTE: hard-coded max of 100 GB (safeguard)
    //
    max: bytes('100GB')
  },

  // per-alias SMTP outbound rate limit (0 = use domain limit)
  smtp_limit: {
    type: Number,
    default: 0,
    min: 0
  },

  // per-alias SMTP suspension (set when alias exceeds its smtp_limit)
  is_smtp_suspended: {
    type: Boolean,
    default: false,
    index: true
  },
  smtp_suspended_sent_at: {
    type: Date,
    index: true
  },

  //
  // vacation responder support
  // (uses SMTP credits and requires SMTP to be setup/approved)
  //
  vacation_responder: {
    is_enabled: {
      type: Boolean,
      default: false
    },
    start_date: Date,
    end_date: Date,
    subject: {
      type: String,
      trim: true,
      maxlength: 100
    },
    message: {
      type: String,
      trim: true,
      maxlength: 1000
    }
    // TODO: for CardDAV in future (but would require some plaintext non-encrypted access or hash approach)
    // respond_to_contacts_only: true | false
  },

  // apple push notification support
  // <https://github.com/nodemailer/wildduck/issues/711>
  aps: [APS],

  // pgp encryption support
  has_pgp: {
    type: Boolean,
    default: false
  },
  public_key: {
    type: String,
    trim: true
  },
  pgp_error_sent_at: {
    type: Date,
    index: true
  },

  // s/mime encryption support
  has_smime: {
    type: Boolean,
    default: false
  },
  smime_certificate: {
    type: String,
    trim: true
  },
  smime_error_sent_at: {
    type: Date,
    index: true
  },

  // per-alias WKD opt-out (disables automatic WKD public key lookup)
  has_wkd_disabled: {
    type: Boolean,
    default: false
  },

  has_imap: {
    type: Boolean,
    default: false,
    index: true
  },
  emailed_instructions: {
    type: String,
    trim: true,
    lowercase: true,
    validate: (value) => (typeof value === 'string' ? isEmail(value) : true)
  },
  imap_not_enabled_sent_at: Date,
  welcome_email_sent_at: Date,
  imap_backup_at: Date,
  last_vacuum_at: Date,
  //
  // NOTE: storage is checked and updated by `cleanup-sqlite.js` (runs `updateStorageUsed`
  //       for every alias) and threshold notifications are sent at 50/60/70/80/90/100%.
  //
  // TODO: on copy and on move need in-memory storage checks
  //
  // NOTE: this storage is updated in real-time after writes are performed
  //       and it contains the sum of fs.stat -> stat.size for each of the following:
  //
  //       - $id.sqlite (actual encrypted database for alias)
  //       - $id-wal.sqlite (WAL)
  //       - $id-shm.sqlite (SHM)
  //
  //       - $id-tmp.sqlite (temporary encrypted database for alias)
  //       - $id-tmp-wal.sqlite (WAL)
  //       - $id-tmp-shm.sqlite (SHM)
  //
  //       - $id.sqlite (R2 backup) <--- excluded for now
  //
  storage_used: {
    type: Number,
    default: 0,
    index: true
  },
  // tracks whether the alias has been migrated to base64 attachment storage
  // (one-time migration from hex encoding to base64 for 33% storage savings)
  has_storage_format_migration: {
    type: Boolean,
    default: false
  },
  // (set once a pass finds no rows left in the old format: the flag above
  //  was also set after passes whose paging skipped rows, see
  //  `helpers/get-database.js`)
  has_storage_format_migration_v2: {
    type: Boolean,
    default: false
  },
  // tracks whether VACUUM INTO auto_vacuum migration has been completed
  has_auto_vacuum_migration: {
    type: Boolean,
    default: false
  },
  // this is an object that looks like:
  // {
  //   '50': new Date(),
  //   '60': new Date()
  // }
  // and it is when the threshold email for that percentage was sent
  // (e.g. 50% of storage used, please upgrade your storage now)
  storage_thresholds_sent_at: mongoose.Schema.Types.Mixed,
  storage_location: {
    type: String,
    default: config.defaultStoragePath,
    enum: [config.defaultStoragePath],
    trim: true,
    lowercase: true,
    index: true
  },
  // Retention period in days (0-365) for Trash and Junk mailbox cleanup. Set to 0 to use automatic storage-based scaling.
  retention: {
    type: Number,
    default: 0,
    min: 0,
    max: 365
  },
  is_api: {
    type: Boolean,
    default: false
  },
  user: {
    type: mongoose.Schema.ObjectId,
    ref: 'Users',
    required: true,
    index: true
  },
  domain: {
    type: mongoose.Schema.ObjectId,
    ref: 'Domains',
    required: true,
    index: true
  },
  // asterisk "*" means wildcard
  // however note that "*" is a valid email character
  // but we have specific app logic that restricts this for us
  name: {
    type: String,
    required: true,
    lowercase: true,
    trim: true,
    index: true,
    validate: {
      validator(value) {
        if (detectInvisibleUnicode(value)) {
          throw Boom.badRequest(
            i18n.translateError('ALIAS_NAME_INVISIBLE_UNICODE', this.locale)
          );
        }

        return true;
      }
    }
  },
  description: {
    type: String,
    maxlength: 150,
    trim: true
  },
  labels: [
    {
      type: String,
      trim: true,
      maxlength: 150
    }
  ],
  is_enabled: {
    type: Boolean,
    default: true
  },
  error_code_if_disabled: {
    type: Number,
    default: 250,
    enum: [250, 421, 550]
  },
  has_recipient_verification: {
    type: Boolean,
    default: false
  },
  settings: AliasSettings,
  // recipients that are verified (ones that have clicked email link)
  // the API endpoint for lookups uses this as well as the UI on FE front-end side
  verified_recipients: [
    {
      type: String,
      trim: true,
      lowercase: true,
      validate: {
        validator(value) {
          if (detectInvisibleUnicode(value)) {
            throw Boom.badRequest(
              i18n.translateError(
                'VERIFIED_RECIPIENT_INVISIBLE_UNICODE',
                this.locale
              )
            );
          }

          return isEmail(value);
        }
      }
    }
  ],
  // this is an array of emails that have been sent a verification email
  pending_recipients: [
    {
      type: String,
      trim: true,
      lowercase: true,
      validate: {
        validator(value) {
          if (detectInvisibleUnicode(value)) {
            throw Boom.badRequest(
              i18n.translateError(
                'PENDING_RECIPIENT_INVISIBLE_UNICODE',
                this.locale
              )
            );
          }

          return isEmail(value);
        }
      }
    }
  ],
  recipients: [
    {
      index: true,
      type: String,
      trim: true,
      // must be IP or FQDN or email
      validate: {
        validator(value) {
          if (detectInvisibleUnicode(value)) {
            throw Boom.badRequest(
              i18n.translateError('RECIPIENT_INVISIBLE_UNICODE', this.locale)
            );
          }

          return (
            isIP(value) ||
            isFQDN(value) ||
            isEmail(value) ||
            isURL(value, config.isURLOptions)
          );
        },
        message:
          'Recipient must be a valid email address, fully-qualified domain name ("FQDN"), IP address, or webhook URL'
      }
    }
  ],
  tokens: [Token]
});

// compound index
Aliases.index({ domain: 1, is_enabled: 1, user: 1, _id: 1 });
Aliases.index({ user: 1, domain: 1 });
Aliases.index({ _id: 1, domain: 1 });
Aliases.index({ name: 1, domain: 1 });
Aliases.index(
  { is_rekey: 1, rekey_started_at: 1 },
  { partialFilterExpression: { is_rekey: true } }
);
Aliases.index(
  { has_recipient_verification: 1, domain: 1 },
  { partialFilterExpression: { has_recipient_verification: true } }
);

// a token is only ever saved with its salt and hash (see the helper)
guardTokenPaths(Aliases, ['tokens', 'rekey_previous_tokens']);

// whether a key or certificate was set, or its encryption was turned on (one
// that expires later must not refuse every other change to the alias)
function isKeyChanged(alias, key, has) {
  return alias.isModified(key) || (alias[has] && alias.isModified(has));
}

// validate PGP key if any
Aliases.pre('save', async function (next) {
  if (!this.public_key || !isKeyChanged(this, 'public_key', 'has_pgp'))
    return next();

  try {
    await getKeyInfo(this.public_key, this.locale);
    next();
  } catch (err) {
    next(err);
  }
});

// validate S/MIME certificate if any
Aliases.pre('save', async function (next) {
  if (
    !this.smime_certificate ||
    !isKeyChanged(this, 'smime_certificate', 'has_smime')
  )
    return next();

  try {
    await getCertInfo(this.smime_certificate, this.locale);
    next();
  } catch (err) {
    next(err);
  }
});

Aliases.pre('validate', function (next) {
  // Boolean helper for fast querying against an indexed boolean
  this.is_smtp_suspended = _.isDate(this.smtp_suspended_sent_at);
  next();
});

//
// Security hardening for smtp_limit:
// - Ensure smtp_limit is always a non-negative integer
// - Changing smtp_limit does NOT auto-clear smtp_suspended_sent_at
//   (suspension must be explicitly cleared by an admin)
// - The daily count is derived from actual Emails documents,
//   not a resettable counter, so changing the limit alone
//   cannot be used to circumvent rate limiting
// - The domain-level cap (alias cannot exceed domain's SMTP limit)
//   is enforced at the controller layer where domain context is available
//
Aliases.pre('validate', function (next) {
  // Ensure smtp_limit is a valid non-negative integer
  if (
    typeof this.smtp_limit !== 'number' ||
    !Number.isFinite(this.smtp_limit)
  ) {
    this.smtp_limit = 0;
  }

  if (this.smtp_limit < 0) {
    this.smtp_limit = 0;
  }

  // Ensure smtp_limit is always an integer (no decimals)
  this.smtp_limit = Math.floor(this.smtp_limit);

  next();
});

Aliases.pre('validate', function (next) {
  // if storage used was below zero then set to zero
  if (this.storage_used < 0) this.storage_used = 0;

  // if alias doesn't have IMAP, storage_used should be 0
  // (non-IMAP aliases only forward emails and have no database)
  if (!this.has_imap) this.storage_used = 0;

  // if name was not a string then generate a random one
  if (!isSANB(this.name)) {
    //
    // NOTE: previously we generated a random string
    //       however these strings were not memorable
    //
    // this.name = randomstring({
    //   characters: 'abcdefghijklmnopqrstuvwxyz0123456789',
    //   length: 10
    // });
    //
    this.name = generateSlug(2, {
      format: 'kebab',
      categories: {
        noun: [
          'animals',
          'business',
          'education',
          'food',
          'health',
          'media',
          'place',
          'profession',
          'science',
          'sports',
          'technology',
          'thing',
          'time',
          'transportation'
        ]
      }
    });
  }

  // trim and convert to lowercase
  this.name = this.name.trim().toLowerCase();

  // require alias name
  if (
    !quotedEmailUserUtf8.test(this.name) ||
    (!this.name.startsWith('/') && this.name.includes('+'))
  )
    return next(Boom.badRequest('Alias name was invalid.'));

  //
  // TODO: allow + symbol if the domain is not global
  //       and if the owner of the alias also owns the non + version or if the non + version does not exist yet
  //

  // if it consists of wildcards only then convert to wildcard "*" single asterisk
  if (
    !this.name.startsWith('/') &&
    this.name.includes('*') &&
    consistsRepeatedSubstring(this.name)
  )
    this.name = '*';

  // add wildcard as first label
  if (this.name === '*') this.labels.unshift('catch-all');
  this.labels = _.compact(
    _.uniq(this.labels.map((label) => slug(striptags(label))))
  );
  if (this.name !== '*') this.labels = _.without(this.labels, 'catch-all');

  // alias must not start with ! exclamation (since that denotes it is ignored)
  if (this.name.indexOf('!') === 0)
    return next(
      Boom.badRequest('Alias must not start with an exclamation point.')
    );

  // make all recipients kinds unique by email address, FQDN, or IP
  for (const prop of [
    'recipients',
    'verified_recipients',
    'pending_recipients'
  ]) {
    if (!_.isArray(this[prop])) this[prop] = [];
    this[prop] = _.compact(
      _.uniq(
        this[prop].map((r) => {
          // some webhooks are case-sensitive
          if (isEmail(r)) return r.toLowerCase().trim();
          return r.trim();
        })
      )
    );
  }

  // all recipients must be emails if it requires verification
  if (
    this.has_recipient_verification &&
    this.recipients.some((r) => !isEmail(r))
  )
    return next(
      Boom.badRequest(
        'Alias with recipient verification must have email-only recipients.'
      )
    );

  // labels must be slugified and unique
  if (!_.isArray(this.labels)) this.labels = [];
  // description must be plain text
  if (isSANB(this.description)) this.description = striptags(this.description);
  if (!isSANB(this.description)) this.description = undefined;

  next();
});

// vacation responder support
Aliases.pre('validate', function (next) {
  //
  // vacation responder cannot be enabled
  // on regular expressions nor wildcard matches
  //
  if (
    this?.vacation_responder?.is_enabled &&
    (this.name === '*' || (isSANB(this.name) && this.name.startsWith('/')))
  )
    return next(
      Boom.badRequest(i18n.translateError('VACATION_RESPONDER_NAME_SPECIFIC'))
    );

  // strip tags/html from subject
  if (isSANB(this?.vacation_responder?.subject))
    this.vacation_responder.subject = striptags(
      this.vacation_responder.subject
    );
  // strip tags/html from message
  if (isSANB(this?.vacation_responder?.message))
    this.vacation_responder.message = striptags(
      this.vacation_responder.message
    );
  // if start_date AND end_date both set, ensure start_date is before
  if (
    _.isDate(this?.vacation_responder?.start_date) &&
    _.isDate(this?.vacation_responder?.end_date) &&
    new Date(this.vacation_responder.start_date).getTime() >
      new Date(this.vacation_responder.end_date)
  )
    return next(
      Boom.badRequest(
        i18n.translateError('VACATION_RESPONDER_DATE_ISSUE', this.locale)
      )
    );
  next();
});

// prevent wildcards from being disabled
// (they either need deleted or enabled, too confusing otherwise)
Aliases.pre('validate', function (next) {
  if (this.name === '*' && !this.is_enabled)
    return next(
      Boom.badRequest(
        'Alias that is a catch-all must be enabled or deleted entirely to be disabled.'
      )
    );
  next();
});

// user cannot have imap enabled on a catchall nor regex
Aliases.pre('validate', function (next) {
  if (this.has_imap && (this.name === '*' || this.name.startsWith('/')))
    return next(
      Boom.badRequest(
        'You cannot enable IMAP for catch-all/regular expression alias names.  Please go back and create a unique/individual alias (e.g. "you@yourdomain.com") and try again.'
      )
    );
  next();
});

// validate regex aliases to prevent invalid patterns (e.g. perl operators like negative lookahead)
Aliases.pre('validate', function (next) {
  // only validate regex aliases
  if (!isSANB(this.name) || !this.name.startsWith('/')) return next();

  const hasTwoSlashes = this.name.lastIndexOf('/') !== this.name.indexOf('/');
  if (!hasTwoSlashes) return next();

  // find the regex flag ending
  let lastIndex;
  for (const ending of REGEX_FLAG_ENDINGS) {
    if (
      this.name.lastIndexOf(ending) !== -1 &&
      this.name.lastIndexOf(ending) !== 0
    ) {
      lastIndex = ending;
      break;
    }
  }

  if (!lastIndex) return next();

  let parsedRegex = this.name.slice(
    0,
    Math.max(0, this.name.lastIndexOf(lastIndex) + 1)
  );

  // add case insensitive flag since email addresses are case insensitive
  if (lastIndex === '/g' || lastIndex === '/') parsedRegex += 'i';

  // attempt to parse the regex with RE2 to validate it
  try {
    // eslint-disable-next-line no-new
    new RE2(regexParser(parsedRegex));
  } catch (err) {
    logger.debug(err, { parsedRegex, aliasName: this.name });
    return next(
      Boom.badRequest(
        i18n.translateError(
          'INVALID_REGEX_PATTERN',
          this.locale,
          _.escape(this.name),
          _.escape(err.message)
        )
      )
    );
  }

  next();
});

// this must be kept before other `pre('save')` hooks as
// it populates "id" String automatically for comparisons
Aliases.plugin(mongooseCommonPlugin, {
  object: 'alias',
  omitExtraFields: [
    'is_rekey',
    'is_api',
    'tokens',
    'rekey_started_at',
    'rekey_previous_tokens',
    'rekey_id',
    'rekey_processing',
    'rekey_claimed_at',
    'rekey_swap_ino',
    'rekey_swapped_at',
    'pgp_error_sent_at',
    'aps',
    'has_auto_vacuum_migration'
  ],
  defaultLocale: i18n.config.defaultLocale
});

Aliases.virtual('virtual_member')
  .get(function () {
    return this.__virtual_member;
  })
  .set(function (virtualMember) {
    this.__virtual_member = virtualMember;
  });

Aliases.virtual('is_new_user')
  .get(function () {
    return this.__is_new_user;
  })
  .set(function (isNewUser) {
    this.__is_new_user = boolean(isNewUser);
  });

Aliases.virtual('is_update')
  .get(function () {
    return this.__is_update;
  })
  .set(function (isUpdate) {
    this.__is_update = boolean(isUpdate);
  });

//
// Abuse prevention for accounts that have not passed KYC (attackers fan out
// phishing, e.g. replayed Google security alerts, by forwarding hundreds of
// aliases to 10 unrelated addresses each):
//
// - group addresses (each fans out again to its own members) are refused
// - new recipients past `MAX_EXTERNAL_RECIPIENTS` unique addresses outside
//   the user's own verified domains are refused, unless the alias requires
//   recipients to confirm first (has_recipient_verification)
//
// Recipients the account already forwards to are never refused (so existing
// aliases keep working), accounts older than 30 days are not limited, and the
// check holds a per-user lock until the save ends so parallel requests can not
// each pass it.  Admins are emailed once per user every 30 days.
//
const MAX_EXTERNAL_RECIPIENTS = 50;
const FANOUT_GRACE_ACCOUNT_AGE = ms('30d');
const FANOUT_LOCK_TTL = ms('30s');
const GROUP_HOSTS = ['groups.outlook.com', 'googlegroups.com'];
const RELEASE_FANOUT_LOCK =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";

let _fanoutClient;
function getFanoutClient() {
  if (!_fanoutClient)
    _fanoutClient = new Redis(sharedConfig('BREE').redis, logger);
  return _fanoutClient;
}

let _fanoutResolver;
function getFanoutResolver() {
  if (!_fanoutResolver)
    _fanoutResolver = createTangerine(getFanoutClient(), logger);
  return _fanoutResolver;
}

const getHost = (address) => address.slice(address.lastIndexOf('@') + 1);
const isGroupAddress = (address) => {
  const host = getHost(address);
  return GROUP_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
};

async function acquireFanoutLock(alias, userId) {
  const key = `recipient_fanout_lock:${userId}`;
  const token = `${alias._id}:${Date.now()}:${Math.random()}`;
  // wait up to about 15 seconds for another save of this user to end
  for (let i = 0; i < 600; i++) {
    if (await getFanoutClient().set(key, token, 'PX', FANOUT_LOCK_TTL, 'NX')) {
      alias.$locals.fanoutLock = { key, token };
      return;
    }

    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }

  throw Boom.conflict(
    i18n.translateError('RECIPIENT_FANOUT_BUSY', alias.locale)
  );
}

function releaseFanoutLock(alias) {
  const lock = alias?.$locals?.fanoutLock;
  if (!lock) return;
  delete alias.$locals.fanoutLock;
  getFanoutClient()
    .eval(RELEASE_FANOUT_LOCK, 1, lock.key, lock.token)
    .catch((err) => logger.fatal(err));
}

async function checkRecipientFanout(alias, domain, user) {
  if (
    !user ||
    user.group === 'admin' ||
    user.has_passed_kyc ||
    user.is_enterprise ||
    // (nor are the members of a team whose admin passed KYC)
    (!domain.is_global &&
      domain.members.some(
        (member) =>
          member.group === 'admin' &&
          member.user &&
          !member.user[config.userFields.isBanned] &&
          (member.user.has_passed_kyc || member.user.is_enterprise)
      )) ||
    (user.created_at &&
      Date.now() - new Date(user.created_at).getTime() >
        FANOUT_GRACE_ACCOUNT_AGE) ||
    !Array.isArray(alias.recipients) ||
    !(
      alias.isNew ||
      alias.isModified('recipients') ||
      alias.isModified('has_recipient_verification') ||
      alias.isModified('user')
    )
  )
    return;

  // (a domain name as a recipient forwards to the same name on that domain,
  //  so it is checked and counted like an address)
  const isAddress = (r) => isEmail(r) || isFQDN(r);
  const addresses = alias.recipients
    .filter((r) => isAddress(r))
    .map((r) => r.toLowerCase().trim());
  if (addresses.length === 0) return;

  //
  // Only a domain whose verification record its name's DNS holds now counts
  // as the user's own, looked up in DNS and not by its name or a stored flag
  // (anyone can add a domain named e.g. "gmail.com" to their account, and
  // several accounts can have a domain of one name).
  //
  const own = await conn.models.Domains.find({
    'members.user': user._id,
    is_global: { $ne: true }
  })
    .select('_id name')
    .lean()
    .exec();
  if (!domain.is_global) own.push({ _id: domain._id, name: domain.name });
  const names = [...new Set(own.map((d) => d.name))];
  const resolver = alias.$locals.resolver || getFanoutResolver();
  // (required here, since the models require helpers that require this)
  const { findForwardingDomain } = require('#helpers/arf-recipient-block');
  const verified = new Map();
  const isOwnName = (name) => {
    if (!verified.has(name))
      verified.set(
        name,
        findForwardingDomain(resolver, name).then(
          (found) =>
            Boolean(found) &&
            own.some((d) => String(d._id) === String(found._id)),
          () => false
        )
      );
    return verified.get(name);
  };

  // (each host is looked up once, and only when it is on a name of theirs)
  const externalHosts = new Map();
  const classify = async (list) => {
    for (const address of list) {
      const host = getHost(address);
      if (externalHosts.has(host)) continue;
      let isOwn = false;
      for (const name of names) {
        if (host !== name && !host.endsWith(`.${name}`)) continue;

        if (await isOwnName(name)) {
          isOwn = true;
          break;
        }
      }

      externalHosts.set(host, !isOwn);
    }
  };

  const isExternal = (address) => externalHosts.get(getHost(address)) !== false;

  await classify(addresses);
  const external = addresses.filter((address) => isExternal(address));
  if (external.length === 0) return;

  const getKnown = async () => {
    //
    // recipients this account already forwards to (this alias included), where
    // an alias that requires verification only counts its verified recipients
    // (so turning verification on, adding recipients, and turning it off again
    // does not let unconfirmed recipients through)
    //
    const [others, verified, previous] = await Promise.all([
      alias.constructor.distinct('recipients', {
        user: user._id,
        _id: { $ne: alias._id },
        has_recipient_verification: { $ne: true }
      }),
      alias.constructor.distinct('verified_recipients', {
        user: user._id,
        _id: { $ne: alias._id }
      }),
      alias.isNew
        ? null
        : alias.constructor
            .findById(alias._id)
            .select('recipients has_recipient_verification verified_recipients')
            .lean()
            .exec()
    ]);
    const clean = (list) => list.map((r) => String(r).toLowerCase().trim());
    const kept = clean([...others, ...verified]);
    return {
      // (what the user's other aliases forward to)
      kept,
      known: new Set([
        ...kept,
        // (the alias's own recipients are new to a user it is given to)
        ...clean(
          (alias.isModified('user')
            ? null
            : previous?.has_recipient_verification
            ? previous.verified_recipients
            : previous?.recipients) || []
        )
      ])
    };
  };

  //
  // a save that adds no new recipient needs no lock (most do not); one that
  // does is checked again once it holds the lock
  //
  let { known, kept } = await getKnown();
  if (external.every((address) => known.has(address))) return;
  await acquireFanoutLock(alias, user._id);
  ({ known, kept } = await getKnown());
  await classify(kept.filter((r) => isAddress(r)));
  const added = external.filter((address) => !known.has(address));
  if (added.length === 0) return;

  const group = added.find((address) => isGroupAddress(address));
  // (recipients this save removes from the alias do not count)
  const count = new Set([
    ...kept.filter((r) => isAddress(r) && isExternal(r)),
    ...external
  ]).size;

  if (
    !group &&
    (alias.has_recipient_verification || count <= MAX_EXTERNAL_RECIPIENTS)
  )
    return;

  releaseFanoutLock(alias);

  // email admins (once per user every 30 days) without holding up the request
  getFanoutClient()
    .set(`recipient_fanout:${user._id}`, '1', 'PX', ms('30d'), 'NX')
    .then((set) => {
      if (!set) return;
      return emailHelper({
        template: 'alert',
        message: {
          to: config.alertsEmail,
          subject: `Recipient fan-out blocked: ${user.email}`
        },
        locals: {
          message: `<a href="${
            config.urls.web
          }/admin/users?q=${encodeURIComponent(
            user.email
          )}" target="_blank" rel="noopener noreferrer">${_.escape(
            user.email
          )}</a> tried to forward <code>${_.escape(
            `${alias.name}@${domain.name}`
          )}</code> to ${
            group
              ? `a group address (<code>${_.escape(getHost(group))}</code>)`
              : `${count} addresses outside their own domains`
          } and was refused.  New recipients: <code>${_.escape(
            added.slice(0, 10).join(', ')
          )}</code>${added.length > 10 ? ' ...' : ''}`
        }
      });
    })
    .catch((err) => logger.fatal(err));

  throw Boom.badRequest(
    group
      ? i18n.translateError(
          'RECIPIENT_GROUP_ADDRESS_NOT_ALLOWED',
          alias.locale,
          getHost(group)
        )
      : i18n.translateError(
          'RECIPIENT_FANOUT_LIMIT',
          alias.locale,
          MAX_EXTERNAL_RECIPIENTS
        )
  );
}

Aliases.pre('save', async function (next) {
  const alias = this;
  try {
    const domainId =
      alias.domain && typeof alias.domain === 'object'
        ? alias.domain._id || alias.domain.id || alias.domain
        : alias.domain;
    const userId =
      alias.user && typeof alias.user === 'object'
        ? alias.user._id || alias.user.id || alias.user
        : alias.user;
    // domain and user must exist
    // user must be a member of the domain
    // name@domain.name must be unique for given domain
    const [domain, user] = await Promise.all([
      conn.models.Domains.findOne({
        $or: [
          {
            _id: domainId,
            // virtual helper from `jobs/ubuntu-sync-memberships.js`
            ...(alias.virtual_member ? {} : { 'members.user': userId })
          },
          {
            _id: domainId,
            is_global: true
          }
        ]
      })
        .populate(
          'members.user',
          `id plan has_passed_kyc is_enterprise ${config.userFields.isBanned} ${config.userFields.maxQuotaPerAlias} ${config.userFields.planExpiresAt} ${config.userFields.stripeSubscriptionID} ${config.userFields.paypalSubscriptionID}`
        )
        .lean()
        .exec(),
      conn.models.Users.findOne({
        _id: userId,
        [config.userFields.isBanned]: false
      })
        .lean()
        .select('id plan group email has_passed_kyc is_enterprise created_at')
        .exec()
    ]);

    if (!domain)
      throw Boom.badRequest(
        i18n.translateError('DOMAIN_DOES_NOT_EXIST_ANYWHERE', alias.locale)
      );

    if (!user && !alias.is_new_user)
      throw Boom.badRequest(i18n.translateError('INVALID_USER', alias.locale));

    // filter out a domain's members without actual users
    domain.members = domain.members.filter(
      (member) =>
        _.isObject(member.user) && !member.user[config.userFields.isBanned]
    );

    // find an existing alias match
    const match = await alias.constructor
      .findOne({
        _id: {
          $ne: alias._id
        },
        domain: domain._id,
        name: alias.name
      })
      .lean()
      .exec();

    if (match)
      throw Boom.badRequest(
        i18n.translateError('ALIAS_ALREADY_EXISTS', alias.locale)
      );

    // alias name must not contain @ symbol
    // (users sometimes enter their full email address instead of just the local part)
    if (
      this.name.endsWith(`@${domain.name}`) ||
      this.name.endsWith(`@${punycode.toASCII(domain.name)}`)
    )
      return next(
        Boom.badRequest(i18n.translateError('ALIAS_NAME_AT_SIGN', this.locale))
      );

    //
    // if the domain is global or is too large then we prohibit regex and catchall
    //
    if (domain.is_global && alias.name === '*')
      throw Boom.badRequest(
        i18n.translateError('CANNOT_CREATE_CATCHALL_ON_GLOBAL', alias.locale)
      );

    if (domain.is_global && alias.name.startsWith('/'))
      throw Boom.badRequest(
        i18n.translateError('CANNOT_CREATE_REGEX_ON_GLOBAL', alias.locale)
      );

    if (domain.is_global && alias.has_imap)
      throw Boom.badRequest(
        i18n.translateError('CANNOT_USE_IMAP_ON_GLOBAL', alias.locale)
      );

    if (domain.is_catchall_regex_disabled && alias.name === '*')
      throw Boom.badRequest(
        i18n.translateError('CANNOT_CREATE_CATCHALL_ON_DOMAIN', alias.locale)
      );

    if (domain.is_catchall_regex_disabled && alias.name.startsWith('/'))
      throw Boom.badRequest(
        i18n.translateError('CANNOT_CREATE_REGEX_ON_DOMAIN', alias.locale)
      );

    // if domain is global we prevent vacation responder
    if (domain.is_global) alias.vacation_responder = {};

    // if it starts with a forward slash then it must be a regex
    if (!alias.name.startsWith('/') && !isEmail(`${alias.name}@${domain.name}`))
      throw Boom.badRequest(i18n.translateError('INVALID_EMAIL', alias.locale));

    //
    // NOTE: we ensure that `alias.max_quota` cannot exceed the plan-level max
    //       (the domain's `max_quota_per_alias` is a default, not a hard cap;
    //        admins can set individual aliases higher up to the plan limit)
    //
    if (Number.isFinite(alias.max_quota)) {
      const adminMembers = domain.members.filter(
        (m) =>
          _.isObject(m.user) &&
          !m.user[config.userFields.isBanned] &&
          m.group === 'admin'
      );
      const planMax =
        adminMembers.length === 0
          ? config.maxQuotaPerAlias
          : _.max(
              adminMembers.map((m) =>
                typeof m.user[config.userFields.maxQuotaPerAlias] === 'number'
                  ? m.user[config.userFields.maxQuotaPerAlias]
                  : config.maxQuotaPerAlias
              )
            );
      const hardMax = _.clamp(planMax, 0, bytes('100GB'));
      if (alias.max_quota > hardMax)
        throw Boom.badRequest(
          i18n.translateError(
            'ALIAS_QUOTA_EXCEEDS_DOMAIN',
            alias.locale,
            `${alias.name}@${domain.name}`,
            bytes(alias.max_quota),
            bytes(hardMax)
          )
        );
    }

    //
    // Apply domain's alias_default_smtp_limit to newly created aliases
    // that don't already have an explicit smtp_limit set.
    // This allows domain admins to enforce a default sending limit
    // on all new aliases without manually configuring each one.
    //
    if (
      alias.isNew &&
      alias.smtp_limit === 0 &&
      domain.alias_default_smtp_limit > 0
    ) {
      alias.smtp_limit = domain.alias_default_smtp_limit;
    }

    // determine the domain membership for the user
    let member = domain.members.find((member) =>
      user
        ? member.user && member.user.id === user.id
        : member.user && member.user.id === alias.user.toString()
    );

    if (!member && (alias.is_new_user || domain.is_global))
      member = {
        user: {
          _id: user ? user._id : alias.user,
          id: user ? user.id : alias.user.toString()
        },
        group: 'user'
      };

    // virtual helper from `jobs/ubuntu-sync-memberships.js`
    if (!member && alias.virtual_member) member = alias.virtual_member;

    //
    // NOTE: because the user model has a pre save hook that adds a domain member
    //       but populate above is trying to populate it, we can assume it's new
    //
    if (!member)
      throw Boom.badRequest(
        i18n.translateError('INVALID_MEMBER', alias.locale)
      );

    //
    // a name that is another written form of someone else's alias (in
    // punycode, or with its accents decomposed, e.g. "xn--jos-dma" for
    // "josé") gets mail written to that alias instead of it, or as well
    // (see `getForwardingConfiguration`), so it is taken, also for an admin,
    // who can remove or take the other alias first
    // (aliases named so before can still be changed, not renamed so)
    //
    if (
      (alias.isNew || alias.isModified('name')) &&
      !alias.name.startsWith('/')
    ) {
      const names = getUsernameVariants.getQueryNames(
        getUsernameVariants(alias.name)
      );
      // (and its punycode, or the name it is the punycode of, as they are:
      //  for an alias saved neither composed nor decomposed)
      for (const convert of [punycode.toASCII, punycode.toUnicode]) {
        try {
          names.push(convert(alias.name));
        } catch {}
      }

      if (
        names.some((name) => name !== alias.name) &&
        (await alias.constructor.exists({
          _id: { $ne: alias._id },
          domain: domain._id,
          name: { $in: names },
          user: { $ne: userId }
        }))
      )
        throw Boom.badRequest(
          i18n.translateError('ALIAS_ALREADY_EXISTS', alias.locale)
        );
    }

    if (member.group !== 'admin') {
      // ubuntu-related aliases for non-admins cannot edit their username
      if (
        !alias.isNew &&
        domain.plan === 'team' &&
        domain.has_txt_record &&
        Object.keys(config.ubuntuTeamMapping).includes(domain.name)
      ) {
        const existingAlias = await alias.constructor.findById(alias._id);
        if (!existingAlias)
          throw Boom.badRequest(
            i18n.translateError('ALIAS_DOES_NOT_EXIST', alias.locale)
          );
        if (existingAlias.name !== alias.name)
          throw Boom.badRequest(
            i18n.translateError('UBUNTU_PERMISSIONS', alias.locale)
          );
      }

      // alias name cannot be a wildcard "*" if the user is not an admin
      if (alias.name === '*')
        throw Boom.badRequest(
          i18n.translateError('CATCHALL_ADMIN_REQUIRED', alias.locale)
        );

      // alias cannot be a regex if the user is not an admin
      if (alias.name.startsWith('/'))
        throw Boom.badRequest(
          i18n.translateError('CATCHALL_ADMIN_REQUIRED', alias.locale)
        );

      //
      // prevent regular users (non-admins) from registering reserved words
      // note that we don't take the approach here in the README I wrote
      // because we want to enforce more strict controls on people abusing this
      // (e.g. they could use `"admin@"@example.com` without the `.replace`)
      // <https://github.com/forwardemail/reserved-email-addresses-list>
      //

      const reservedMatch = getReservedMatch(alias.name, domain);

      if (reservedMatch) {
        const err = Boom.badRequest(
          i18n.translateError(
            'RESERVED_WORD_ADMIN_REQUIRED',
            alias.locale,
            config.urls.web
          )
        );
        err.is_reserved_word = true;
        throw err;
      }

      // if user is not admin of the domain and it is a global domain
      // then the user can only have up to 5 aliases at a time on the domain
      if (domain.is_global && !alias.is_new_user && user) {
        // user must be on a paid plan to use a global domain
        if (user.plan === 'free' && !alias.is_update) {
          const arr = await conn.models.Domains.aggregate([
            {
              $match: {
                is_global: true
              }
            },
            {
              $group: {
                _id: '$_id'
              }
            }
          ])
            .allowDiskUse(true)
            .exec();

          const aliasCount = await alias.constructor.countDocuments({
            user: user._id,
            domain: { $in: arr.map((v) => v._id) }
          });
          throw Boom.paymentRequired(
            i18n.translateError(
              aliasCount > 0
                ? 'PLAN_UPGRADE_REQUIRED_FOR_GLOBAL_DOMAINS_AND_DELETE_REQUIRED'
                : 'PLAN_UPGRADE_REQUIRED_FOR_GLOBAL_DOMAINS',
              alias.locale,
              `/${alias.locale}/my-account/billing/upgrade?plan=enhanced_protection`
            )
          );
        }

        if (user.group !== 'admin') {
          // user cannot exceed the max alias count on a global domain
          const aliasCount = await alias.constructor.countDocuments({
            user: user._id,
            domain: domain._id,
            name: {
              $ne: alias.name
            }
          });

          if (aliasCount > config.maxAliasPerGlobalDomain) {
            const err = Boom.badRequest(
              i18n.translateError(
                'REACHED_MAX_ALIAS_COUNT',
                alias.locale,
                config.maxAliasPerGlobalDomain
              )
            );
            err.is_max_alias_count = true;
            throw err;
          }
        }
      }
    }

    // if alias has more than X recipients allowed on the domain
    // if the value was unset or set to zero then use default
    // (this is a nice clean way to ensure 1:1 sync with `forward-email`
    const count =
      !domain.max_recipients_per_alias || domain.max_recipients_per_alias === 0
        ? config.maxForwardedAddresses
        : domain.max_recipients_per_alias;

    if (alias.recipients.length > count) {
      const err = Boom.badRequest(
        i18n.translateError('EXCEEDED_UNIQUE_COUNT', alias.locale, count)
      );
      err.exceeded_by_count = alias.recipients.length - count;
      err.has_exceeded_unique_count = true;
      throw err;
    }

    // limit forwarding to people outside the user's own domains
    // (e.g. phishing fanned out to lists of Gmail or Outlook Groups addresses)
    await checkRecipientFanout(alias, domain, user);

    //
    // prevent forwarding recipients that are recursive
    // if and only if the alias is enabled
    // (otherwise user's would just be recursively forwarding)
    //
    if (
      alias.is_enabled &&
      alias.name !== '*' &&
      !alias.name.startsWith('/') &&
      Array.isArray(alias.recipients) &&
      alias.recipients.length >= 0 &&
      alias.recipients.some(
        (r) => r.toLowerCase().trim() === `${alias.name}@${domain.name}`
      )
    )
      throw Boom.badRequest(
        i18n.translateError(
          'ALIAS_MUST_NOT_MATCH_RECIPIENT',
          alias.locale,
          `${alias.name}@${domain.name}`,
          `${alias.name}@${domain.name}`
        )
      );

    // domain must be on a paid plan in order to require verification
    if (domain.plan === 'free' && alias.has_recipient_verification)
      throw Boom.badRequest(
        i18n.translateError(
          'PAID_PLAN_REQUIRED_FOR_RECIPIENT_VERIFICATION',
          alias.locale
        )
      );

    // domain must not be a global plan in order to require verification
    if (domain.is_global && alias.has_recipient_verification)
      throw Boom.badRequest(
        i18n.translateError(
          'PAID_PLAN_REQUIRED_FOR_RECIPIENT_VERIFICATION',
          alias.locale
        )
      );

    next();
  } catch (err) {
    next(err);
  }
});

async function updateDomainCatchallRegexBooleans(alias) {
  try {
    const domain = await conn.models.Domains.findById(alias.domain)
      .select('is_catchall_regex_disabled')
      .lean()
      .exec();
    if (!domain) throw new Error('Domain does not exist');
    if (domain.is_catchall_regex_disabled) return;

    // (these use the index on `name` and `domain`, instead of a read of every
    //  alias of the domain)
    const [hasCatchall, hasRegex] = await Promise.all([
      alias.constructor.exists({ name: '*', domain: domain._id }),
      alias.constructor.exists({ name: /^\//, domain: domain._id })
    ]);

    await conn.models.Domains.findByIdAndUpdate(alias.domain, {
      $set: {
        has_catchall: Boolean(hasCatchall),
        has_regex: Boolean(hasRegex)
      }
    });
  } catch (err) {
    logger.fatal(err);
  }
}

Aliases.post('deleteOne', updateDomainCatchallRegexBooleans);
// release the recipient fan-out lock (see `checkRecipientFanout`)
Aliases.post('save', function (alias) {
  releaseFanoutLock(alias);
});
Aliases.post('save', function (err, alias, next) {
  releaseFanoutLock(alias);
  next(err);
});

Aliases.post('save', updateDomainCatchallRegexBooleans);

//
// Revoke what was granted with the alias's passwords (WebSockets and
// cached logins) when they change, it changes hands, or it is
// disabled (see helpers/credential-revocation.js).
//
// So too when IMAP is turned on or off: mail apps signed in to the empty
// INBOX of an alias without IMAP (see helpers/imap/index.js) sign in again
// and open the mailbox (which creates its default folders), and those
// signed in to the mailbox stop using it.
//
Aliases.pre('save', function (next) {
  this.$locals.revokeAccess =
    !this.isNew &&
    (this.isModified('tokens') ||
      this.isModified('user') ||
      this.isModified('domain') ||
      this.isModified('has_imap') ||
      (this.isModified('is_enabled') && !this.is_enabled));
  next();
});

Aliases.post('save', async function (alias) {
  if (!alias.$locals.revokeAccess) return;
  alias.$locals.revokeAccess = false;
  await revokeFromModel({ aliasIds: [alias._id] });
});

// (only a write to `tokens` as a whole: the hash migration on login
// updates `tokens.<n>.hash` in place and changes no password)
addRevocationQueryHooks(Aliases, (paths) =>
  paths.has('tokens') ||
  paths.has('user') ||
  paths.has('domain') ||
  paths.has('has_imap') ||
  (paths.has('is_enabled') && paths.get('is_enabled').value !== true)
    ? { aliasIds: true }
    : null
);

addRevocationDeleteHooks(Aliases, 'aliasIds');

//
// Push tokens follow their alias (the apps register them with
// POST /v1/push-tokens). Deleting an alias deletes its tokens, and when an
// alias moves to another owner (an admin who removes or demotes a member
// takes over the member's aliases), the tokens registered while the
// previous owner had it are deleted. The hooks cover how the code deletes and reassigns
// aliases: `alias.remove()`, `findByIdAndRemove` and the other
// find-and-delete queries, `deleteOne`, `deleteMany`, `save`, `updateOne`,
// `updateMany` and `findOneAndUpdate`. helpers/delete-stale-push-tokens.js
// (run by jobs/cleanup-database.js) deletes any token they miss.
//
async function deletePushTokens(aliasIds, newOwner) {
  if (!Array.isArray(aliasIds) || aliasIds.length === 0) return;
  const filter = { alias: { $in: aliasIds } };
  // (a token records the alias owner when it was registered, so tokens
  // registered under the new owner stay)
  if (newOwner) filter.user = { $ne: newOwner };
  try {
    await PushTokens.deleteMany(filter);
  } catch (err) {
    logger.fatal(err, { aliasIds });
  }
}

// The aliases a query matches, collected before the write (the same way as
// the revocation hooks above). A failed lookup must not stop the write.
async function getMatchedAliasIds(query, single = false) {
  try {
    if (!single) return await query.model.distinct('_id', query.getFilter());
    // (the alias a deleteOne, updateOne or findOneAndUpdate will change)
    const { sort } = query.getOptions();
    const alias = await query.model
      .findOne(query.getFilter())
      .sort(sort)
      .select('_id')
      .lean()
      .exec();
    return alias ? [alias._id] : [];
  } catch (err) {
    logger.fatal(err);
    return [];
  }
}

Aliases.post('remove', async function (alias) {
  await deletePushTokens([alias._id]);
});

for (const operation of ['findOneAndRemove', 'findOneAndDelete']) {
  Aliases.post(operation, async function (alias) {
    if (alias) await deletePushTokens([alias._id]);
  });
}

for (const operation of ['deleteOne', 'deleteMany']) {
  Aliases.pre(operation, async function () {
    this._pushTokenAliasIds = await getMatchedAliasIds(
      this,
      operation === 'deleteOne'
    );
  });

  Aliases.post(operation, async function () {
    const aliasIds = this._pushTokenAliasIds;
    this._pushTokenAliasIds = null;
    await deletePushTokens(aliasIds);
  });
}

Aliases.pre('save', function (next) {
  this.$locals.newPushTokenOwner =
    !this.isNew && this.isModified('user') ? this.user : null;
  next();
});

Aliases.post('save', async function (alias) {
  const newOwner = alias.$locals.newPushTokenOwner;
  if (!newOwner) return;
  alias.$locals.newPushTokenOwner = null;
  await deletePushTokens([alias._id], newOwner);
});

for (const operation of ['updateOne', 'updateMany', 'findOneAndUpdate']) {
  Aliases.pre(operation, async function () {
    this._pushTokenOwnerChange = null;
    const update = this.getUpdate() || {};
    // (a top-level `user` wins over `$set.user`, as Mongoose applies it)
    const newOwner = update.user || (update.$set && update.$set.user);
    if (!newOwner) return;
    this._pushTokenOwnerChange = {
      newOwner,
      aliasIds: await getMatchedAliasIds(this, operation !== 'updateMany')
    };
  });

  Aliases.post(operation, async function () {
    const change = this._pushTokenOwnerChange;
    this._pushTokenOwnerChange = null;
    if (change) await deletePushTokens(change.aliasIds, change.newOwner);
  });
}

//
// NOTE: `Aliases.getStorageUsed` below still returns pooled storage
//       (sum of all aliases across all domains sharing the same admins)
//       via `Domains.getStorageUsed`. It is kept for backward compatibility
//       but is NOT used by `isOverQuota` anymore.
//
// NOTE: `isOverQuota` performs a dual check:
//       1. Alias-specific: alias.storage_used + size > getMaxQuota(domainId, aliasId)
//          This catches an individual alias exceeding its own per-alias cap.
//       2. Domain pool: domainStorageUsed + size > getMaxQuota(domainId)
//          This catches the domain's total usage (sum of all aliases on the domain)
//          exceeding the domain-level quota, even if the individual alias is under
//          its own cap. This handles the case where other aliases have consumed
//          the domain's shared storage pool.
//
async function getStorageUsed(alias, locale = i18n.config.defaultLocale) {
  return conn.models.Domains.getStorageUsed(
    alias.domain,
    alias.locale || locale
  );
}

//
// Whether a name is one only an admin of a domain may have (other than "*"
// and regular expressions, see `isAdminOnlyName`): a reserved word, e.g.
// "admin" or "postmaster" (also as a look-alike, e.g. in fullwidth letters),
// or one of the domain's restricted names on the team plan
//
function getReservedMatch(name, domain) {
  //
  // prevent regular users (non-admins) from registering reserved words
  // note that we don't take the approach here in the README I wrote
  // because we want to enforce more strict controls on people abusing this
  // (e.g. they could use `"admin@"@example.com` without the `.replace`)
  // <https://github.com/forwardemail/reserved-email-addresses-list>
  //
  const string = name.replace(/[^\da-z]/g, '');
  let reservedMatch = reservedEmailAddressesList.find(
    (addr) => addr === string
  );

  //
  // the lists also hold look-alike forms (e.g. "аdmin" with a Cyrillic
  // "а"), which the ASCII-only `string` above cannot match, so the
  // name itself (NFKC, e.g. fullwidth letters as ASCII) is checked too
  //
  const normalizedName = name.normalize('NFKC').toLowerCase();
  if (!reservedMatch)
    reservedMatch =
      reservedEmailAddressesList.find((addr) => addr === normalizedName) ||
      reservedAdminList.find((addr) => addr === normalizedName);

  if (!reservedMatch) {
    if (
      domain.plan === 'team' &&
      domain.has_txt_record &&
      Object.keys(config.ubuntuTeamMapping).includes(domain.name)
    ) {
      reservedMatch = reservedAdminList.find((addr) => addr === string);
    } else {
      reservedMatch = reservedAdminList.find(
        (addr) =>
          addr === string || string.startsWith(addr) || string.endsWith(addr)
      );
    }
  }

  if (
    !reservedMatch &&
    domain.plan === 'team' &&
    Array.isArray(domain.restricted_alias_names) &&
    domain.restricted_alias_names.length > 0
  )
    reservedMatch = domain.restricted_alias_names.find((restrictedName) => {
      if (restrictedName.normalize('NFKC') === normalizedName) return true;
      // (compared like the reserved lists above, so a restricted
      // "billing-team" also covers "billing.team" and "billingteam";
      // only for an ASCII name, as stripping the letters of another
      // script, e.g. "josé" to "jos", would cover an unrelated name)
      if (!/^[ -~]+$/.test(restrictedName)) return false;
      const restricted = restrictedName.replace(/[^\da-z]/g, '');
      return restricted !== '' && restricted === string;
    });

  return reservedMatch;
}

//
// Whether a name is one only an admin of the domain may have: the catch-all
// "*", a regular expression, or a reserved or restricted name (see
// `getReservedMatch`); an admin set back to a user, or removed, has theirs
// reassigned (see `app/controllers/web/my-account/update-member.js`)
//
function isAdminOnlyName(name, domain) {
  if (typeof name !== 'string' || name === '') return false;
  return (
    name === '*' ||
    name.startsWith('/') ||
    Boolean(getReservedMatch(name, domain))
  );
}

Aliases.statics.getStorageUsed = getStorageUsed;

Aliases.statics.isAdminOnlyName = isAdminOnlyName;

Aliases.statics.isOverQuota = async function (
  alias,
  size = 0,
  client,
  reset = false
) {
  let maxQuotaPerAlias;
  let domainMaxQuota;

  // check cache for quota config values only
  // NOTE: storage usage values (storageUsed, domainStorageUsed) are NOT cached
  //       because they change frequently (every append/delete) and caching them
  //       leads to stale reads; quota config values change rarely (admin updates)
  if (client && !reset) {
    try {
      const cache = await client.get(`alias_quota_v3:${alias.id}`);
      if (cache) {
        const json = JSON.parse(cache);
        if (typeof json.maxQuotaPerAlias === 'number')
          maxQuotaPerAlias = json.maxQuotaPerAlias;

        if (typeof json.domainMaxQuota === 'number')
          domainMaxQuota = json.domainMaxQuota;
      }
    } catch (err) {
      logger.fatal(err);
    }
  }

  const domainId = alias?.domain?._id || alias.domain;

  // Fetch the domain document ONCE with the superset of populated fields
  // needed by both getMaxQuota and getStorageUsed (eliminates 2 redundant
  // Domains.findById().populate('members.user') MongoDB round-trips).
  const domain = await conn.models.Domains.findById(domainId)
    .populate(
      'members.user',
      `_id id plan ${config.userFields.isBanned} ${config.userFields.hasVerifiedEmail} ${config.userFields.maxQuotaPerAlias} ${config.userFields.planExpiresAt} ${config.userFields.stripeSubscriptionID} ${config.userFields.paypalSubscriptionID}`
    )
    .lean()
    .exec();

  // Fetch storage usage (always fresh) and any uncached quota config in parallel
  const [storageUsed, _maxQuotaPerAlias, domainStorageUsed, _domainMaxQuota] =
    await Promise.all([
      // Alias-specific storage_used (always fetched fresh, not cached)
      conn.models.Aliases.findOne({ id: alias.id })
        .select('storage_used')
        .lean()
        .exec()
        .then((doc) =>
          doc && typeof doc.storage_used === 'number' ? doc.storage_used : 0
        ),
      // Alias-specific quota cap (getMaxQuota with alias id for per-alias limit)
      maxQuotaPerAlias === undefined
        ? conn.models.Domains.getMaxQuota(domainId, alias.id, undefined, {
            domain
          })
        : maxQuotaPerAlias,
      // Total storage used by all aliases on this domain (always fetched fresh)
      conn.models.Domains.getStorageUsed(
        domainId,
        alias.locale || i18n.config.defaultLocale,
        true, // aliasesOnly = true (this domain's aliases only, not pooled across admin's domains)
        { domain }
      ),
      // Domain-level quota (the plan's, not the default cap of each alias)
      domainMaxQuota === undefined
        ? conn.models.Domains.getMaxQuota(domainId, undefined, undefined, {
            domain,
            pooled: true
          })
        : domainMaxQuota
    ]);

  maxQuotaPerAlias = _maxQuotaPerAlias;
  domainMaxQuota = _domainMaxQuota;

  //
  // Dual check:
  // 1. Is this alias over its own per-alias cap?
  // 2. Is the domain's total usage (all aliases) over the domain-level quota?
  //    This catches the case where other aliases have consumed the shared pool.
  //
  const aliasOverQuota = storageUsed + size > maxQuotaPerAlias;
  const domainOverQuota = domainStorageUsed + size > domainMaxQuota;
  const isOverQuota = aliasOverQuota || domainOverQuota;

  // log fatal error to admins (so they will get notified by email/text)
  if (isOverQuota) {
    if (aliasOverQuota)
      logger.fatal(
        new Error(
          `Alias ${alias.id} is over its per-alias quota (${bytes(
            storageUsed + size
          )}/${bytes(maxQuotaPerAlias)})`
        )
      );
    if (domainOverQuota)
      logger.fatal(
        new Error(
          `Alias ${alias.id} is over domain quota (domain total: ${bytes(
            domainStorageUsed + size
          )}/${bytes(domainMaxQuota)})`
        )
      );
  }

  // cache quota config values for 1d (only when size === 0 to avoid stale data during writes)
  if (size === 0)
    client
      .set(
        `alias_quota_v3:${alias.id}`,
        JSON.stringify({
          maxQuotaPerAlias,
          domainMaxQuota
        }),
        'PX',
        ms('1d')
      )
      .then()
      .catch((err) => logger.fatal(err));

  return { storageUsed, isOverQuota, maxQuotaPerAlias };
};

Aliases.methods.createToken = async function (
  description = '',
  existingPassword,
  userInputs = []
) {
  if (this.name === '*')
    throw Boom.badRequest(
      i18n.translateError('CANNOT_CREATE_TOKEN_FOR_CATCHALL', this.locale)
    );
  if (this.name.startsWith('/'))
    throw Boom.badRequest(
      i18n.translateError('CANNOT_CREATE_TOKEN_FOR_REGEX', this.locale)
    );
  const { password, salt, hash, has_pbkdf2_migration } = await createPassword(
    existingPassword,
    userInputs
  );
  this.tokens.push({
    description,
    salt,
    hash,
    has_pbkdf2_migration
  });
  return password;
};

const conn = mongoose.connections.find(
  (conn) => conn[Symbol.for('connection.name')] === 'MONGO_URI'
);
if (!conn) throw new Error('Mongoose connection does not exist');
module.exports = conn.model('Aliases', Aliases);
