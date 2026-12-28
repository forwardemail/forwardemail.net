/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { Buffer } = require('node:buffer');
const crypto = require('node:crypto');
const { isIP } = require('node:net');
const { promisify } = require('node:util');

const Boom = require('@hapi/boom');
const Redis = require('@ladjs/redis');
const bytes = require('@forwardemail/bytes');
const countryList = require('country-list');
const cryptoRandomString = require('crypto-random-string');
const dayjs = require('dayjs-with-plugins');
const isFQDN = require('is-fqdn');
const isSANB = require('is-string-and-not-blank');
const mongoose = require('mongoose');
const mongooseCommonPlugin = require('mongoose-common-plugin');
const mongooseOmitCommonFields = require('mongoose-omit-common-fields');
const ms = require('ms');
const passportLocalMongoose = require('passport-local-mongoose');
const authenticatePassword = require('passport-local-mongoose/lib/authenticate');
const passportLocalMongooseErrors = require('passport-local-mongoose/lib/errors');
const safeStringify = require('fast-safe-stringify');
const sanitizeHtml = require('sanitize-html');
const sharedConfig = require('@ladjs/shared-config');
const striptags = require('striptags');
const validator = require('@forwardemail/validator');
const { authenticator } = require('otplib');
const { boolean } = require('boolean');
const { isURL } = require('@forwardemail/validator');

// <https://github.com/Automattic/mongoose/issues/5534>
mongoose.Error.messages = require('@ladjs/mongoose-error-messages');

const Payments = require('./payments');

const TimezoneHandler = require('#helpers/timezone-handler');
const _ = require('#helpers/lodash');
const config = require('#config');
const createTangerine = require('#helpers/create-tangerine');
const email = require('#helpers/email');
const getGmailVariantsQuery = require('#helpers/get-gmail-variants-query');
const { isSameAuditValue } = require('#helpers/audit-changes');
const env = require('#config/env');
const {
  encrypt,
  decryptIfEncrypted,
  hashToken
} = require('#helpers/encrypt-decrypt');
const enterpriseBilling = require('#helpers/enterprise-billing');
const getUbuntuMembersMap = require('#helpers/get-ubuntu-members-map');
const i18n = require('#helpers/i18n');
const isDenylisted = require('#helpers/is-denylisted');
const isEmail = require('#helpers/is-email');
const logger = require('#helpers/logger');
const syncUbuntuUser = require('#helpers/sync-ubuntu-user');
const {
  addRevocationQueryHooks,
  revokeFromModel
} = require('#helpers/credential-revocation');

// TODO: use a global redis/resolver approach like global mongoose
const breeSharedConfig = sharedConfig('BREE');
const client = new Redis(breeSharedConfig.redis, logger);
const resolver = createTangerine(client, logger);

const timezoneHandler = new TimezoneHandler();

if (config.passportLocalMongoose.usernameField !== 'email') {
  throw new Error(
    'User model and @ladjs/passport requires that the usernameField is email.'
  );
}

const countries = countryList.getNames().sort();
const options = { length: 10, type: 'numeric' };
const { fields } = config.passport;
const omitExtraFields = [
  ..._.without(mongooseOmitCommonFields.underscored.keys, 'email'),
  'has_passed_kyc',
  'passkeys',
  // (enterprise billing is for admins: notes and payment links are internal)
  'is_enterprise',
  'enterprise_start_date',
  'enterprise_billing_frequency',
  'enterprise_billing_amount',
  'enterprise_notes',
  'enterprise_last_paid_at',
  'enterprise_reminder_due_at',
  'enterprise_reminder_sent_at',
  'enterprise_agreement',
  config.userFields.domainCount,
  config.userFields.aliasCount,
  // TODO: change to allowlist
  config.userFields.isRateLimitWhitelisted,
  config.userFields.apiToken,
  config.userFields.apiTokenHash,
  config.userFields.apiTokenDisabled,
  config.userFields.resetTokenExpiresAt,
  config.userFields.resetToken,
  config.userFields.changeEmailTokenExpiresAt,
  config.userFields.changeEmailToken,
  config.userFields.changeEmailNewAddress,
  config.userFields.hasSetPassword,
  config.userFields.hasVerifiedEmail,
  config.userFields.emailProofPending,
  config.userFields.verificationPinExpiresAt,
  config.userFields.verificationPin,
  config.userFields.verificationPinSentAt,
  config.userFields.welcomeEmailSentAt,
  config.userFields.otpRecoveryKeys,
  config.userFields.pendingRecovery,
  config.userFields.isBanned,
  config.userFields.banReason,
  config.userFields.accountUpdates,
  config.userFields.hasPendingAccountUpdates,
  config.userFields.twoFactorReminderSentAt,
  config.userFields.featureReminderSentAt,
  config.userFields.pastDueReliefSentAt,
  config.userFields.dailyLogAlertSentAt,
  config.userFields.planSetAt,
  config.userFields.planExpiresAt,
  // fields.otpEnabled,
  fields.otpToken,
  config.userFields.launchEmailSentAt,
  config.userFields.stripeCustomerID,
  config.userFields.stripeSubscriptionID,
  config.userFields.paypalPayerID,
  config.userFields.paypalSubscriptionID,
  config.userFields.addressHTML,
  config.userFields.hasDenylistRequests,
  config.userFields.approvedDomains,
  config.userFields.isRemoved,
  config.userFields.smtpLimit,
  config.userFields.smtpReputationTier,
  config.userFields.smtpReputationCleanDays,
  config.userFields.smtpReputationEvaluatedAt,
  config.userFields.smtpReputationCeilingAlertedAt,
  config.userFields.smtpReputationPaidSince,
  config.userFields.smtpReputationPeak,
  config.userFields.smtpReputationPeakDomains,
  config.userFields.smtpReputationNextPeak,
  config.userFields.smtpReputationHoldUntil,
  config.userFields.smtpReputationHoldReason,
  config.userFields.smtpReputationLendHoldUntil,
  config.userFields.smtpReputationReports,
  config.userFields.smtpReputationResetAt,
  config.userFields.smtpReputationReviewedAt,
  config.userFields.smtpBaselineDaily,
  config.userFields.smtpBaselineAt,
  config.userFields.smtpBaselineHourly,
  config.userFields.smtpThrottledAt,
  config.userFields.smtpThrottledDays,

  config.userFields.apiPastDueSentAt,
  config.userFields.apiRestrictedSentAt,

  // Signup attribution fields (analytics)
  'signup_referrer',
  'signup_referrer_source',
  'signup_landing_page',
  'signup_utm_source',
  'signup_utm_medium',
  'signup_utm_campaign',
  'signup_utm_content',
  'signup_utm_term'
];

function isNameValue(value) {
  // allow null values and empty strings
  if (!value || (typeof value === 'string' && !isSANB(value))) return true;
  // it should not be an email, url, fqdn, or IP
  if (isFQDN(value) || isIP(value) || isURL(value) || isEmail(value))
    return false;
  return true;
}

const Passkey = new mongoose.Schema({
  nickname: {
    type: String,
    maxlength: 150,
    trim: true
  },
  credentialId: {
    type: String,
    trim: true
  },
  publicKey: {
    type: String,
    trim: true
  },
  // sha256 is publicKey converted to base64 and then sha256 hashed
  sha256: String
});

Passkey.plugin(mongooseCommonPlugin, {
  object: 'passkey',
  omitCommonFields: false,
  omitExtraFields: ['_id', '__v'],
  uniqueId: false,
  locale: false
});

let map;

if (config.env === 'production') {
  // cache the ubuntu members map immediately
  (async () => {
    try {
      map = await getUbuntuMembersMap();
    } catch (err) {
      logger.fatal(err);
    }
  })();

  // every 5 minutes update the ubuntu members map
  setInterval(async () => {
    try {
      map = await getUbuntuMembersMap();
    } catch (err) {
      logger.fatal(err);
    }
  }, ms('5m'));
}

const Users = new mongoose.Schema({
  //
  // has passed kyc (know your customer)
  // (set to true by default)
  //
  // TODO: if user has >= 5 domains already approved then auto-approves
  // TODO: automatically set `has_passed_kyc` to `true` for all existing with `has_smtp` and >= 5 domains
  //
  has_passed_kyc: {
    type: Boolean,
    default: false,
    index: true
  },

  //
  // Enterprise accounts are billed by invoice instead of through Stripe or
  // PayPal.  An admin sets this in Admin > Users: the account is then always
  // on the Team plan, its plan does not expire, and it gets no billing
  // emails (see the plan expiry hook below).  Admins are reminded when a
  // payment is due (see jobs/enterprise-billing-reminder.js), and record
  // its payments (payments with the method `enterprise`).
  //
  is_enterprise: {
    type: Boolean,
    default: false,
    index: true
  },
  // the first billing period starts on this date
  enterprise_start_date: Date,
  enterprise_billing_frequency: {
    type: String,
    enum: enterpriseBilling.FREQUENCIES
  },
  // per billing period
  enterprise_billing_amount: {
    type: Number, // cents (not dollars)
    min: 0,
    max: enterpriseBilling.MAX_AMOUNT,
    validate: (value) => Number.isInteger(value)
  },
  // internal (never shown to the customer)
  enterprise_notes: {
    type: String,
    trim: true,
    maxlength: 5000
  },
  // a date in the billing period last paid for
  // (the next payment is due at the start of the period after it)
  enterprise_last_paid_at: Date,
  // the due date admins were last reminded of, and when
  enterprise_reminder_due_at: Date,
  enterprise_reminder_sent_at: Date,
  //
  // the signed enterprise agreement (one PDF, e.g. from DocuSign): an admin
  // uploads it, and it is downloaded by admins and by the customer from
  // their Billing page while the account is enterprise
  //
  enterprise_agreement: {
    //
    // (not read with the account: only a download selects it, so read the
    // other paths by name, since selecting `enterprise_agreement` as a
    // whole brings the file with it, and set them by name too, since
    // assigning the whole object without `data` removes the file)
    //
    data: {
      type: Buffer,
      select: false,
      validate: (value) =>
        !value || value.length <= enterpriseBilling.MAX_AGREEMENT_SIZE
    },
    name: {
      type: String,
      trim: true,
      maxlength: 255
    },
    size: Number,
    uploaded_at: Date,
    uploaded_by: {
      type: mongoose.Schema.ObjectId,
      ref: 'Users'
    }
  },

  // Session Management (rudimentary)
  sessions: [String], // simple Array of session ID's currently signed in

  // Newsletter opt-in
  has_newsletter: {
    type: Boolean,
    default: true,
    index: true
  },

  //
  // users have complained that they want opted out of certain emails
  // like the marketing and two-factor auth reminder emails
  //
  // - feature-reminder
  // - two-factor-reminder
  // - welcome
  //
  // NOTE: daily-log-alert and weekly-dmarc-report are opted out by default
  //       to reduce email noise for new users
  //
  opt_out_templates: {
    type: [
      {
        type: String,
        lowercase: true,
        trim: true,
        enum: config.optOutTemplates
      }
    ],
    index: true,
    default: ['daily-log-alert', 'weekly-dmarc-report']
  },

  // Timezone
  // (automatically updated client-side via POST /my-account/timezone)
  timezone: {
    type: String,
    default: 'UTC'
  },

  // Signup attribution (where the user originally came from)
  // These fields are set once at signup and never modified
  signup_referrer: {
    type: String,
    maxlength: 255 // Domain only, not full URL for privacy
  },
  signup_referrer_source: {
    type: String,
    maxlength: 50, // Categorized: 'search', 'social', 'direct', etc.
    index: true
  },
  signup_landing_page: {
    type: String,
    maxlength: 500 // The first page the user landed on
  },
  signup_utm_source: {
    type: String,
    maxlength: 100,
    index: true
  },
  signup_utm_medium: {
    type: String,
    maxlength: 100
  },
  signup_utm_campaign: {
    type: String,
    maxlength: 100,
    index: true
  },
  signup_utm_content: {
    type: String,
    maxlength: 100
  },
  signup_utm_term: {
    type: String,
    maxlength: 100
  },

  // Passkeys
  passkeys: [Passkey],
  // Plan
  plan: {
    type: String,
    enum: ['free', 'enhanced_protection', 'team'],
    default: 'free',
    index: true
  },
  // Group permissions
  group: {
    type: String,
    default: 'user',
    enum: ['admin', 'user'],
    lowercase: true,
    trim: true,
    index: true
  },
  email: {
    type: String,
    required: true,
    index: true,
    trim: true,
    lowercase: true,
    unique: true,
    validate: (value) => validator.isEmail(value)
  },
  scheduled_send_sent_at: Date,
  smtp_rate_limit_sent_at: Date,
  holiday_2025_email_sent_at: Date
});

// Additional variable based properties to add to the schema
const object = {};

object[config.userFields.maxQuotaPerAlias] = {
  type: Number,
  default: config.maxQuotaPerAlias,
  min: 0,
  //
  // NOTE: hard-coded max of 200 GB (safeguard)
  //
  max: bytes('200GB')
};

//
// Daily SMTP limit an admin set.
// Values at or above the first reputation tier act as a floor
// (the sender gets whichever is higher: this or their reputation threshold).
// Values below the first reputation tier act as a restriction.
// (see `helpers/get-user-smtp-limit.js`)
//
object[config.userFields.smtpLimit] = {
  type: Number,
  default: config.smtpLimitMessages,
  min: 10,
  max: 10000000
};

//
// Reputation-based outbound SMTP threshold
// (updated daily by `jobs/update-smtp-reputation.js`)
//
// NOTE: these fields have no defaults on purpose, so saving a user loaded
//       before the job first evaluated them cannot overwrite the job's values
//
object[config.userFields.smtpReputationTier] = {
  type: Number,
  min: 0
};

// consecutive clean sending days on the current tier
object[config.userFields.smtpReputationCleanDays] = {
  type: Number,
  min: 0
};

// start of the last day evaluated (prevents double counting a day)
object[config.userFields.smtpReputationEvaluatedAt] = Date;

// last time admins were alerted that this sender reached the soft ceiling
object[config.userFields.smtpReputationCeilingAlertedAt] = Date;

// start of the user's current unbroken paid period (null if not paying)
object[config.userFields.smtpReputationPaidSince] = Date;

// busiest day in the utilization lookback, in qualifying recipients (unique,
// delivered, outside the sender's own domains) as of the last evaluation
object[config.userFields.smtpReputationPeak] = {
  type: Number,
  min: 0
};

// most distinct recipient domains on a day in the lookback
object[config.userFields.smtpReputationPeakDomains] = {
  type: Number,
  min: 0
};

// busiest day in the lookback among the days with the recipient domains the
// next tier requires (what moving up looks at, see
// `helpers/update-smtp-reputation.js`)
object[config.userFields.smtpReputationNextPeak] = {
  type: Number,
  min: 0
};

// moving up is paused until this time (after spam/virus reports or a severe
// bounce rate)
object[config.userFields.smtpReputationHoldUntil] = Date;

// why moving up is paused: `reports` (spam/virus reports, a admin-approved
// minimum does not apply meanwhile) or `bounces` (a severe bounce rate)
object[config.userFields.smtpReputationHoldReason] = {
  type: String,
  enum: ['reports', 'bounces', null]
};

// until this time this user does not lend their threshold to Team plan
// domains they are an admin of (after spam/virus reports about members who
// borrowed it reached the reset rate)
object[config.userFields.smtpReputationLendHoldUntil] = Date;

// last time this sender was reset while sending (for admins reviewing them)
object[config.userFields.smtpReputationResetAt] = Date;

// last time an admin reviewed this sender's reputation (reports and
// suspensions from before then no longer count)
object[config.userFields.smtpReputationReviewedAt] = Date;

// recent spam/virus verdicts from truth sources against this sender's mail
// (see `helpers/record-smtp-reputation-report.js`)
object[config.userFields.smtpReputationReports] = {
  type: [
    {
      _id: false,
      date: Date,
      email: mongoose.Schema.Types.ObjectId,
      recipient: String,
      truth_source: String,
      category: String,
      // (what the report counts under, see `getReportKey`)
      key: String,
      // (about a member who borrowed this user's threshold, which only
      // counts toward a bad day, as a rate of the recipients the member sent
      // to in the last 24 hours)
      borrowed: Boolean,
      sender: mongoose.Schema.Types.ObjectId,
      sender_recipients: Number
    }
  ],
  default: undefined
};

// busiest day of sending in the recent baseline window (unusual pattern slowdown)
object[config.userFields.smtpBaselineDaily] = {
  type: Number,
  min: 0
};

// busiest hour of sending in the recent baseline window
object[config.userFields.smtpBaselineHourly] = {
  type: Number,
  min: 0
};

// day of the busiest day in the baseline window (a stale baseline no longer counts)
object[config.userFields.smtpBaselineAt] = Date;

// last time this sender was slowed down for an unusual sending pattern
object[config.userFields.smtpThrottledAt] = Date;

// days this sender was slowed down (not clean sending days)
object[config.userFields.smtpThrottledDays] = {
  type: [Date],
  default: undefined
};

// Custom receipt email
object[config.userFields.receiptEmail] = {
  type: String,
  trim: true,
  lowercase: true,
  validate: (value) => !value || validator.isEmail(value)
};

// Stripe
object[config.userFields.stripeCustomerID] = {
  type: String,
  index: true
};
object[config.userFields.stripeSubscriptionID] = {
  type: String,
  index: true
};

// Paypal
object[config.userFields.paypalPayerID] = {
  type: String,
  index: true
};
object[config.userFields.paypalSubscriptionID] = {
  type: String,
  index: true
};

// Two factor auth reminders
object[config.userFields.twoFactorReminderSentAt] = {
  type: Date,
  index: true
};

// Feature reminder (e.g. SMTP/IMAP not being used)
object[config.userFields.featureReminderSentAt] = {
  type: Date,
  index: true
};

// Past due relief (users get 1 yr free after 6 months past due)
object[config.userFields.pastDueReliefSentAt] = {
  type: Date,
  index: true
};

// Daily log alert email sent timestamp
object[config.userFields.dailyLogAlertSentAt] = {
  type: Date,
  index: true
};

// Api past due reminders
object[config.userFields.apiPastDueSentAt] = Date;
object[config.userFields.apiRestrictedSentAt] = Date;

// Payment reminders
object[config.userFields.paymentReminderInitialSentAt] = Date;
object[config.userFields.paymentReminderFollowUpSentAt] = Date;
object[config.userFields.paymentReminderFinalNoticeSentAt] = Date;
object[config.userFields.paymentReminderTerminationNoticeSentAt] = Date;

// VISA trial subscription requirement notifications
object[config.userFields.stripeTrialSentAt] = Date;
object[config.userFields.paypalTrialSentAt] = Date;

// When the user upgraded to a paid plan
object[config.userFields.planSetAt] = {
  type: Date,
  required: true,
  default() {
    return new Date(this._id.getTimestamp() || Date.now());
  }
};

// When the user's plan expires
object[config.userFields.planExpiresAt] = {
  type: Date,
  index: true
};

// User fields
object[config.userFields.isRemoved] = {
  type: Boolean,
  default: false
};

object[config.userFields.isBanned] = {
  type: Boolean,
  default: false,
  index: true
};

object[config.userFields.banReason] = {
  type: String,
  trim: true
};

object[config.userFields.fullEmail] = {
  type: String,
  required: true,
  trim: true
};

object[config.userFields.defaultDomain] = {
  type: mongoose.Schema.ObjectId,
  ref: 'Domains'
};

// Default forwarding address for new aliases
// (accepts email, FQDN, IP, or webhook URL — same as alias recipients)
object[config.userFields.defaultForwardingAddress] = {
  type: String,
  trim: true,
  validate: {
    validator(value) {
      if (!value) return true;
      return (
        isIP(value) ||
        isFQDN(value) ||
        isEmail(value) ||
        isURL(value, config.isURLOptions)
      );
    },
    message:
      'Default forwarding address must be a valid email address, fully-qualified domain name ("FQDN"), IP address, or webhook URL'
  }
};

object[config.userFields.domainCount] = {
  type: Number,
  min: 0,
  index: true
};

object[config.userFields.aliasCount] = {
  type: Number,
  min: 0,
  index: true
};

// Rate limit whitelisting
// TODO: change to allowlist
object[config.userFields.isRateLimitWhitelisted] = {
  type: Boolean,
  default: false
};

object[config.userFields.hasDenylistRequests] = {
  type: Boolean,
  default: false
};

object[config.userFields.approvedDomains] = [
  {
    type: String,
    trim: true,
    lowercase: true,
    validate: (value) => isFQDN(value)
  }
];

//
// Secrets that are shown or used again (the API token, the two-factor secret
// and recovery keys, the email change link and the verification code) are
// encrypted at rest and decrypted when read (see the last `pre('save')` hook).
// Reading a field of a document gives the plaintext as before; a lean query
// gives what is stored (decrypt it with `decryptIfEncrypted`).
//

// Api token for basic auth
// (no `lowercase`: it would change the stored ciphertext; tokens are
// lowercase hex and are matched case-insensitively, see `findByApiToken`)
object[config.userFields.apiToken] = {
  type: String,
  required: true,
  trim: true,
  unique: true,
  index: true,
  get: decryptIfEncrypted
};

// (the digest the API token is found by, see `findByApiToken`)
object[config.userFields.apiTokenHash] = {
  type: String,
  index: true
};

object[config.userFields.apiTokenDisabled] = {
  type: Boolean,
  default: false,
  index: true
};

object[config.userFields.otpRecoveryKeys] = {
  type: Array,
  get: (keys) =>
    Array.isArray(keys) ? keys.map((key) => decryptIfEncrypted(key)) : keys
};

// Password reset
// (only a digest of the token is stored, see `forgotPassword` in auth.js)
object[config.userFields.resetTokenExpiresAt] = Date;
object[config.userFields.resetToken] = {
  type: String,
  index: true
};

// Email change
object[config.userFields.changeEmailTokenExpiresAt] = {
  type: Date,
  index: true
};
object[config.userFields.changeEmailToken] = {
  type: String,
  index: true,
  get: decryptIfEncrypted
};
object[config.userFields.changeEmailNewAddress] = {
  type: String,
  trim: true,
  lowercase: true,
  validate: (value) => !value || validator.isEmail(value)
};

// Welcome email
object[config.userFields.welcomeEmailSentAt] = {
  type: Date,
  index: true
};

// Launch email (before 11/23/2020 10:00 AM)
object[config.userFields.launchEmailSentAt] = Date;

// Account verification
object[config.userFields.hasSetPassword] = {
  type: Boolean,
  default: false // Manually set to true during web/API signup
};
object[config.userFields.hasVerifiedEmail] = {
  type: Boolean,
  default: true, // Manually set to false during web/API signup
  index: true
};
//
// Set on an account created with an address it has not verified, until the
// address is verified with its PIN or by signing in with Google, GitHub,
// Apple or Ubuntu. A paid plan counts the address as verified (see the
// pre-save hook) but proves nothing about who owns it, so what gives access
// on behalf of the owner (passkeys, two-factor, the clean-up when the owner
// takes the account over) checks this too (see isEmailProven in
// helpers/clear-unverified-sign-ins.js).
//
// (no default: accounts created before it are as they were)
//
object[config.userFields.emailProofPending] = Boolean;
object[config.userFields.verificationPinExpiresAt] = Date;
object[config.userFields.verificationPinSentAt] = Date;
object[config.userFields.verificationPin] = {
  type: String,
  trim: true,
  get: decryptIfEncrypted,
  // (the stored value is validated, which is encrypted once saved)
  validate(value) {
    value = decryptIfEncrypted(value);
    return isSANB(value) && value.replace(/\D/g, '').length === 6;
  }
};

object[config.userFields.pendingRecovery] = {
  type: Boolean,
  default: false
};

// List of account updates that are batched every 1 min.
object[config.userFields.accountUpdates] = {
  type: Array
};
object[config.userFields.hasPendingAccountUpdates] = {
  type: Boolean,
  default: false
};

// Shared field names with @ladjs/passport for consistency
object[fields.displayName] = {
  type: String,
  required: true,
  trim: true,
  // (it is the email address of a user without a name)
  maxlength: 254,
  validate(value) {
    return isNameValue(value) || isEmail(value);
  }
};
object[fields.givenName] = {
  type: String,
  trim: true,
  maxlength: 35,
  validate: isNameValue
};
object[fields.familyName] = {
  type: String,
  trim: true,
  maxlength: 35,
  validate: isNameValue
};
object[fields.avatarURL] = {
  type: String,
  trim: true,
  validate: (value) => validator.isURL(value)
};
// Apple
object[fields.appleProfileID] = {
  type: String,
  index: true
};
object[fields.appleAccessToken] = String;
object[fields.appleRefreshToken] = String;
// Google
object[fields.googleProfileID] = {
  type: String,
  index: true
};
object[fields.googleAccessToken] = String;
object[fields.googleRefreshToken] = String;
// Github
object[fields.githubProfileID] = {
  type: String,
  index: true
};
object[fields.githubAccessToken] = String;
object[fields.githubRefreshToken] = String;
// ubuntu
object[fields.ubuntuProfileID] = {
  type: String,
  index: true
};
object[fields.ubuntuUsername] = {
  type: String,
  index: true
};
object.last_ubuntu_sync = Date;

object[fields.otpEnabled] = {
  type: Boolean,
  default: false
};
object[fields.otpToken] = {
  type: String,
  get: decryptIfEncrypted
};

// Shared field names with @ladjs/i18n and email-templates
object[config.lastLocaleField] = {
  type: String,
  default: i18n.config.defaultLocale
};

//
// Preferred locale setting - allows users to explicitly set their language preference
// When set, this overrides automatic locale detection from browser headers
//
object.preferred_locale = {
  type: String,
  enum: ['', ...i18n.config.locales],
  default: ''
};

//
// company information
//
object[config.userFields.companyName] = {
  type: String,
  trim: true,
  maxlength: 255,
  validate(value) {
    // allow company names to be website dot com's
    return isNameValue(value) || isFQDN(value);
  }
};
for (const prop of [
  config.userFields.addressLine1,
  config.userFields.addressLine2,
  config.userFields.addressCity,
  config.userFields.addressState,
  config.userFields.addressZip,
  config.userFields.companyVAT
]) {
  object[prop] = {
    type: String,
    trim: true,
    maxlength: 255,
    validate: isNameValue
  };
}

object[config.userFields.addressCountry] = {
  type: String,
  enum: ['None', ...countries],
  default: 'None'
};

// Finally add the fields
Users.add(object);

//
// If preferred_locale is set, override last_locale with it
// This ensures the user's explicit language preference is used for all
// locale-dependent operations including emails
//
Users.pre('validate', function (next) {
  if (isSANB(this.preferred_locale)) {
    this[config.lastLocaleField] = this.preferred_locale;
  }

  next();
});

// validate timezone
Users.pre('validate', function (next) {
  // if not set yet then default to UTC
  if (!isSANB(this.timezone)) {
    this.timezone = 'UTC';
    return next();
  }

  try {
    const normalized = timezoneHandler.normalizeTimezone(this.timezone);
    const works = timezoneHandler.testTimezone(normalized);
    this.timezone = works ? normalized : 'UTC';
  } catch (err) {
    logger.fatal(err);
    this.timezone = 'UTC';
  }

  next();
});

// Set plan at date to a default value
// of when user was created or >= their first payment
Users.pre('validate', async function (next) {
  // NOTE: this is a fallback in case our migration script hasn't run yet
  if (!_.isDate(this[config.userFields.planSetAt])) {
    const payment = await Payments.findOne(
      {
        user: this._id
      },
      null,
      { sort: { invoice_at: 1 } }
    );

    this[config.userFields.planSetAt] = payment
      ? new Date(payment.invoice_at)
      : new Date(this._id.getTimestamp() || Date.now());
  }

  next();
});

//
// Start of the current plan as told by the payments since the stored start
// date (sorted by invoice_at), when that date is stale: only payments for
// other plans come before the last payment for another plan, so the current
// plan started with its first payment after that one.  Returns null when
// the stored date is consistent (no other plan paid for since, or the
// current plan was already paid for before the other plan's payment, e.g. a
// leftover subscription renewal) or no payment for the current plan follows.
//
function getCurrentPlanSetAt(plan, payments) {
  // (a refunded payment for another plan is no evidence of a switch)
  let lastOther = -1;
  for (const [i, payment] of payments.entries()) {
    if (payment.plan !== plan && !(payment.amount_refunded > 0)) lastOther = i;
  }

  if (lastOther === -1) return null;
  if (payments.slice(0, lastOther).some((payment) => payment.plan === plan))
    return null;
  const next = payments
    .slice(lastOther + 1)
    .find((payment) => payment.plan === plan);
  return next ? new Date(next.invoice_at) : null;
}

// Plan expires at should get updated everytime the user is saved
Users.pre('save', async function (next) {
  const user = this;

  //
  // An admin of a self-hosted install runs it: the first account to sign up
  // (see `register` in app/controllers/web/auth.js) or one an admin made an
  // admin.  Their address counts as verified and proven, since a new install
  // cannot email them a code: its own mail is sent through a domain that an
  // admin has to add first, and the mail servers only let a domain with a
  // verified admin sign in (see helpers/validate-domain.js).
  //
  if (config.isSelfHosted && user.group === 'admin') {
    user[config.userFields.hasVerifiedEmail] = true;
    user[config.userFields.emailProofPending] = undefined;
  }

  // (see emailProofPending: an address verified here, before a paid plan
  // counts it as verified below, is proven)
  if (user.isNew && !user[config.userFields.hasVerifiedEmail])
    user[config.userFields.emailProofPending] = true;
  else if (
    user.isModified(config.userFields.hasVerifiedEmail) &&
    user[config.userFields.hasVerifiedEmail]
  )
    user[config.userFields.emailProofPending] = undefined;

  // If self-hosted then always set to a date in the future
  if (config.isSelfHosted) {
    user[config.userFields.planExpiresAt] = dayjs().add(50, 'year').toDate();
    return next();
  }

  //
  // An enterprise account is billed by invoice: it is always on the Team
  // plan, which does not expire, so nothing that looks at the plan or its
  // expiry (payment reminders, past due notices, paid features) treats it
  // as unpaid.  It is also not rate limited, and the date its plan started
  // stays what it was (e.g. when a late webhook of a payment from before
  // would move it).  An admin set it up under a signed agreement, so it has
  // passed KYC.
  //
  if (user.is_enterprise) {
    user.plan = 'team';
    user.has_passed_kyc = true;
    if (!user.isNew) user.unmarkModified(config.userFields.planSetAt);
    user[config.userFields.isRateLimitWhitelisted] = true;
    user[config.userFields.hasVerifiedEmail] = true;
    user[config.userFields.planExpiresAt] = dayjs().add(50, 'year').toDate();
    user[config.userFields.apiPastDueSentAt] = undefined;
    user[config.userFields.apiRestrictedSentAt] = undefined;
    user[config.userFields.paymentReminderInitialSentAt] = undefined;
    user[config.userFields.paymentReminderFollowUpSentAt] = undefined;
    user[config.userFields.paymentReminderFinalNoticeSentAt] = undefined;
    user[config.userFields.paymentReminderTerminationNoticeSentAt] = undefined;
    return next();
  }

  // If user has a paid plan then consider their email verified
  if (user.plan !== 'free') user[config.userFields.hasVerifiedEmail] = true;

  // If user is on the free plan then return early
  if (user.plan === 'free') {
    user[config.userFields.planExpiresAt] = new Date(
      user[config.userFields.planSetAt]
    );
    return next();
  }

  try {
    //
    // the way to calculate plan expiry is to
    // take the sum of all payment durations where the payment invoice
    // is >= the user's current plan set at date
    // and then add this sum to the user's plan set at
    //
    // NOTE: we don't care about the amount, e.g. we could have refunded
    //       a customer because we had an outage, but we don't want
    //       that to effect their plan's expiration since refunds are on us
    //
    // NOTE: if a user did get a refund from changing plans,
    //       then their plan set at will change, so that takes care of that
    //
    const allPayments = await Payments.find({
      user: user._id,
      invoice_at: {
        $gte: new Date(user[config.userFields.planSetAt])
      }
    })
      .sort({ invoice_at: 1, _id: 1 })
      .lean()
      .exec();

    //
    // A plan start date older than the switch to the current plan is
    // stale: a payment for another plan after it means the plan changed
    // later, and the current plan then started with its first payment after
    // that one.  (A plan switch recorded by a path that did not also move
    // the start date left it at the previous plan's start, so only the new
    // plan's payments since then counted, and the plan showed as expired
    // with months "outstanding" that were paid for under the old plan.)
    // If no payment for the current plan follows, the date is left as is.
    //
    const planSetAt = getCurrentPlanSetAt(user.plan, allPayments);
    if (
      planSetAt &&
      planSetAt.getTime() >
        new Date(user[config.userFields.planSetAt]).getTime()
    ) {
      logger.warn('stale plan start date corrected', {
        user: user._id,
        plan: user.plan,
        old_plan_set_at: user[config.userFields.planSetAt],
        new_plan_set_at: planSetAt
      });
      user[config.userFields.planSetAt] = planSetAt;
    }

    // Payments must match the user's current plan
    // (not the ones recorded while it was an enterprise account: those
    // were for invoices, not for time on the plan)
    const payments = allPayments.filter(
      (payment) =>
        payment.method !== 'enterprise' &&
        payment.plan === user.plan &&
        new Date(payment.invoice_at).getTime() >=
          new Date(user[config.userFields.planSetAt]).getTime()
    );

    //
    // set the new expiry
    //
    // NOTE: we can't do `_.sumBy` because people pay by the month, not by the # of days in a month (e.g. 30d)
    //
    // (the months are added to the start date at once: added one payment at
    // a time, a short month carried its last day into every month after it,
    // e.g. a plan started on January 31 then expired on the 28th of each
    // month while its renewal was charged on the last day of the month)
    //
    let months = 0;
    for (const payment of payments) {
      //
      // payments cannot be counted for credit that were
      // disputed/refunded on stripe or paypal (excluding beta and plan conversions)
      // (except for ones which we've manually adjusted or grandfathered in)
      //
      if (
        !payment.is_refund_credit_allowed &&
        payment.amount_refunded > 0 &&
        !['free_beta_program', 'plan_conversion'].includes(payment.method)
      ) {
        continue;
      }

      const [count, unit] = config.durationMapping[payment.duration.toString()];
      months += Number(count) * (unit.startsWith('year') ? 12 : 1);
    }

    user[config.userFields.planExpiresAt] = dayjs(
      user[config.userFields.planSetAt]
    )
      .add(months, 'month')
      .toDate();

    // If the new expiry is in the future then reset the API past due sent at reminder
    // and also reset all billing reminders that have been sent
    if (
      new Date(user[config.userFields.planExpiresAt]).getTime() >= Date.now()
    ) {
      user[config.userFields.apiPastDueSentAt] = undefined;
      user[config.userFields.apiRestrictedSentAt] = undefined;
      // Only reset the reminders if it is past the reminder period
      // NOTE: if you change this then also update `jobs/billing.js`
      if (
        new Date(user[config.userFields.planExpiresAt]).getTime() >=
        dayjs().add(1, 'month').toDate().getTime()
      ) {
        user[config.userFields.paymentReminderInitialSentAt] = undefined;
        user[config.userFields.paymentReminderFollowUpSentAt] = undefined;
        user[config.userFields.paymentReminderFinalNoticeSentAt] = undefined;
        user[config.userFields.paymentReminderTerminationNoticeSentAt] =
          undefined;
      }
    }

    next();
  } catch (err) {
    next(err);
  }
});

// Sanitize input (striptags)
Users.pre('validate', function (next) {
  for (const prop of [
    fields.givenName,
    fields.familyName,
    config.userFields.companyName,
    config.userFields.addressLine1,
    config.userFields.addressLine2,
    config.userFields.addressCity,
    config.userFields.addressState,
    config.userFields.addressZip,
    config.userFields.companyVAT
  ]) {
    if (isSANB(this[prop])) {
      this[prop] = striptags(this[prop]);
    }

    if (!isSANB(this[prop])) {
      this[prop] = undefined;
    }
  }

  next();
});

//
// if the user does not have a subscription then
// unset visa trial subscription requirement notifications
//
Users.pre('save', function (next) {
  if (!isSANB(this[config.userFields.stripeSubscriptionID])) {
    this[config.userFields.stripeTrialSentAt] = undefined;
  }

  if (!isSANB(this[config.userFields.paypalSubscriptionID])) {
    this[config.userFields.paypalTrialSentAt] = undefined;
  }

  next();
});

//
// allow user to have up to X passkeys at once
//
Users.pre('save', function (next) {
  if (
    Array.isArray(this.passkeys) &&
    this.passkeys.length > config.passkeyLimit
  ) {
    const error = Boom.badRequest(
      i18n.api.t(
        {
          phrase: config.i18n.phrases.PASSKEYS_MAX_LIMIT_EXCEEDED,
          locale: this[config.lastLocaleField]
        },
        config.passkeyLimit
      )
    );
    error.no_translate = true;
    return next(error);
  }

  next();
});

Users.virtual(config.userFields.addressHTML).get(function () {
  const companyName = this[config.userFields.companyName];
  const name = [
    this[config.passport.fields.givenName],
    this[config.passport.fields.familyName]
  ]
    .filter(Boolean)
    .join(' ');
  const array = [
    companyName || name ? `<strong>${companyName || name}</strong>` : null,
    this[config.userFields.addressLine1],
    this[config.userFields.addressLine2],
    [
      this[config.userFields.addressCity],
      this[config.userFields.addressState],
      this[config.userFields.addressZip]
    ]
      .filter(Boolean)
      .join(', '),
    this[config.userFields.addressCountry] &&
    this[config.userFields.addressCountry] !== 'None'
      ? this[config.userFields.addressCountry]
      : null
  ];
  return sanitizeHtml(array.filter(Boolean).join('<br />'), {
    allowedTags: ['strong', 'br'],
    allowedAttributes: []
  });
});

Users.virtual(config.userFields.verificationPinHasExpired).get(function () {
  return boolean(
    !this[config.userFields.verificationPinExpiresAt] ||
      new Date(this[config.userFields.verificationPinExpiresAt]).getTime() <
        Date.now()
  );
});

//
// TODO: this should be moved to redis or its own package under forwardemail or @ladjs
//
// const disposableDomains = new Set();
// async function crawlDisposable() {
//   try {
//     const response = await retryRequest(
//       'https://raw.githubusercontent.com/disposable/disposable-email-domains/master/domains.json',
//       { resolver }
//     );
//
//     const json = await response.body.json();
//     if (!Array.isArray(json) || json.length === 0) {
//       throw new Error('Disposable did not crawl data.');
//     }
//
//     for (const d of json) {
//       disposableDomains.add(d);
//     }
//   } catch (err) {
//     logger.error(err);
//   }
// }

// setInterval(crawlDisposable, ms('1d'));
// crawlDisposable();

//
// One Gmail account can only have one user: Gmail ignores dots and anything
// after a plus sign (+), and googlemail.com is the same as gmail.com, so e.g.
// "first.last+1@gmail.com" cannot sign up (or change to that address) when
// "firstlast@gmail.com" already has an account
// (only when the email is new or changed, so existing users can still save)
//
Users.pre('save', async function (next) {
  if (!this.isNew && !this.isModified('email')) return next();

  try {
    const query = getGmailVariantsQuery(this.email);
    if (!query) return next();

    const exists = await this.constructor.exists({
      ...query,
      _id: { $ne: this._id }
    });
    if (!exists) return next();

    const error = Boom.badRequest(
      i18n.api.t({
        phrase: config.i18n.phrases.GMAIL_ACCOUNT_ALREADY_EXISTS,
        locale: this[config.lastLocaleField]
      })
    );
    error.no_translate = true;
    next(error);
  } catch (err) {
    next(err);
  }
});

// This ensures that `email` was already validated, trimmed, lowercased
Users.pre('save', async function (next) {
  // Only do this for new users signing up
  // (we will most likely deprecate disposable; see jobs/check-disposable)
  if (!this.isNew) {
    return next();
  }

  /*
  const domain = this.email.split('@')[1];
  if (disposableDomains.size === 0) {
    await crawlDisposable();
  }

  if (disposableDomains.has(domain)) {
    const error = Boom.badRequest(
      i18n.api.t({
        phrase: config.i18n.phrases.DISPOSABLE_EMAIL_NOT_ALLOWED,
        locale: this[config.lastLocaleField]
      })
    );
    error.no_translate = true;
    return next(error);
  }
  */

  // Check if email is denylisted
  try {
    await isDenylisted(this.email, client, resolver);
  } catch (err) {
    // If isDenylisted throws an error, the email is denylisted
    if (err.name === 'DenylistError') {
      // Ban the user immediately
      this[config.userFields.isBanned] = true;

      // Send admin notification email about the banned user
      email({
        template: 'alert',
        message: {
          to: config.alertsEmail,
          subject: `User Banned: Denylisted Email Detected - ${this.email}`
        },
        locals: {
          message: `
<h3>User Banned Due to Denylisted Email</h3>
<div class="table-responsive"><table border="1" cellpadding="5" cellspacing="0">
  <tr><th>Field</th><th>Value</th></tr>
  <tr><td>User Email</td><td>${this.email}</td></tr>
  <tr><td>User ID</td><td>${this._id || 'Not yet assigned'}</td></tr>
  <tr><td>Denylist Value</td><td>${
    err.message || 'Email address is denylisted'
  }</td></tr>
  <tr><td>Timestamp</td><td>${new Date().toISOString()}</td></tr>
  <tr><td>Action Taken</td><td>User banned immediately, signup prevented</td></tr>
</table></div>
<p><strong>Reason:</strong> The email address was found in the denylist during signup attempt.</p>
          `.trim()
        }
      })
        .then(() => {
          logger.info(`Admin notification sent for banned user: ${this.email}`);
        })
        .catch((emailErr) => {
          logger.error(
            'Error sending admin notification for banned user:',
            emailErr
          );
        });

      // Create a user-friendly error message
      const error = Boom.forbidden(
        i18n.api.t({
          phrase: config.i18n.phrases.ACCOUNT_BANNED,
          locale: this[config.lastLocaleField]
        })
      );
      error.no_translate = true;
      return next(error);
    }

    // If it's some other error, log it and continue
    logger.error('Error checking denylist for new user:', err);
  }

  // TODO: prevent user from signing up with one of our global vanity names
  next();
});

Users.pre('validate', async function (next) {
  try {
    // Create api token if doesn't exist
    if (!isSANB(this[config.userFields.apiToken])) {
      this[config.userFields.apiToken] = await cryptoRandomString.async({
        length: 24
      });
    }

    // Set the user's display name to their email address
    // but if they have a name or surname set then use that
    this[fields.displayName] = this.email;
    if (isSANB(this[fields.givenName]) || isSANB(this[fields.familyName])) {
      this[fields.displayName] = `${this[fields.givenName] || ''} ${
        this[fields.familyName] || ''
      }`;
    }

    // Set the user's full email address (incl display name)
    this[config.userFields.fullEmail] =
      this[fields.displayName] && this[fields.displayName] !== this.email
        ? `${this[fields.displayName]} <${this.email}>`
        : this.email;

    // If otp authentication values no longer valid
    // then disable it completely
    if (
      !Array.isArray(this[config.userFields.otpRecoveryKeys]) ||
      !this[config.userFields.otpRecoveryKeys] ||
      this[config.userFields.otpRecoveryKeys].length === 0 ||
      !this[config.passport.fields.otpToken]
    ) {
      this[fields.otpEnabled] = false;
    }

    if (
      !Array.isArray(this[config.userFields.otpRecoveryKeys]) ||
      this[config.userFields.otpRecoveryKeys].length === 0
    ) {
      this[config.userFields.otpRecoveryKeys] = await Promise.all(
        Array.from({ length: 10 })
          .fill()
          .map(() => cryptoRandomString.async(options))
      );
    }

    if (!this[config.passport.fields.otpToken]) {
      this[config.passport.fields.otpToken] = authenticator.generateSecret();
    }

    next();
  } catch (err) {
    next(err);
  }
});

//
// NOTE: you should not call this method directly
// instead you should use the helper located at
// `../helpers/send-verification-email.js`
//
Users.methods.updateVerificationPin = async function (ctx, revert = false) {
  if (revert) {
    this[config.userFields.verificationPinExpiresAt] =
      this[`__${config.userFields.verificationPinExpiresAt}`];
    this[config.userFields.verificationPin] =
      this[`__${config.userFields.verificationPin}`];
    await this.save();
    return this;
  }

  // Store old values in case we have to revert
  this[`__${config.userFields.verificationPinExpiresAt}`] =
    this[config.userFields.verificationPinExpiresAt];
  this[`__${config.userFields.verificationPin}`] =
    this[config.userFields.verificationPin];

  // Set new values if necessary
  if (
    !this[config.userFields.verificationPinExpiresAt] ||
    this[config.userFields.verificationPinHasExpired] ||
    !isSANB(this[config.userFields.verificationPin])
  ) {
    this[config.userFields.verificationPinExpiresAt] = new Date(
      Date.now() + config.verificationPinTimeoutMs
    );
    this[config.userFields.verificationPin] = await cryptoRandomString.async(
      config.verificationPin
    );
  }

  const diff = this[config.userFields.verificationPinSentAt]
    ? Date.now() -
      new Date(this[config.userFields.verificationPinSentAt]).getTime()
    : false;

  const sendNewEmail =
    this[config.userFields.verificationPinHasExpired] ||
    !this[config.userFields.verificationPinSentAt] ||
    (diff && diff >= config.verificationPinEmailIntervalMs);

  // Ensure the user waited as long as necessary to send a new pin email
  if (!sendNewEmail) {
    const message = i18n.api.t(
      {
        phrase: config.i18n.phrases.EMAIL_VERIFICATION_INTERVAL,
        locale: this[config.lastLocaleField]
      },
      dayjs
        .duration(config.verificationPinEmailIntervalMs - diff, 'milliseconds')
        .locale(this[config.lastLocaleField])
        .humanize()
    );
    if (ctx) {
      const error = Boom.badRequest(message);
      error.no_translate = true;
      throw error;
    }

    const error = new Error(message);
    error.no_translate = true;
    throw error;
  }

  // Save the updated pin
  await this.save();

  return this;
};

//
// NOTE: this can come before passport-local-mongoose because
//       the username field of "email" is already marked as unique
//
Users.plugin(mongooseCommonPlugin, {
  object: 'user',
  omitCommonFields: false,
  omitExtraFields,
  defaultLocale: i18n.config.defaultLocale,
  mongooseHidden: {
    virtuals: {
      [config.userFields.verificationPinHasExpired]: 'hide'
    }
  }
});

Users.plugin(passportLocalMongoose, config.passportLocalMongoose);

//
// Account passwords are PBKDF2 hashes (passport-local-mongoose), and the
// plugin has one iteration count for every hash, stored nowhere.  A new hash
// records its own in its salt, "<iterations>$<random hex>" (the salt is only
// ever the PBKDF2 salt string, so this needs no other field), and a salt
// without "$" is from before, hashed with the plugin's `iterations`.  Such a
// password is rehashed with `pbkdf2Iterations` (and the one-block
// `pbkdf2Keylen`) at its next successful authentication, so existing logins
// keep working throughout.
//
const pbkdf2 = promisify(crypto.pbkdf2);
const randomBytes = promisify(crypto.randomBytes);
const REGEX_SALT_ITERATIONS = /^(\d{1,8})\$/;

// the iterations and key length a salt was hashed with
function getSaltOptions(salt) {
  const options = config.passportLocalMongoose;
  const match =
    typeof salt === 'string' ? REGEX_SALT_ITERATIONS.exec(salt) : null;
  return match
    ? {
        iterations: Number.parseInt(match[1], 10),
        keylen: options.pbkdf2Keylen
      }
    : { iterations: options.iterations, keylen: options.keylen };
}

//
// (a rehash keeps the random part of the salt, which OTP remember-me cookies
// are bound to, so only a new password revokes them, see otp-remember-me.js)
//
async function hashPassword(password, random) {
  const options = config.passportLocalMongoose;
  if (!random) {
    const bytes = await randomBytes(options.saltlen);
    random = bytes.toString(options.encoding);
  }

  const salt = `${options.pbkdf2Iterations}$${random}`;
  const hash = await pbkdf2(
    password,
    salt,
    options.pbkdf2Iterations,
    options.pbkdf2Keylen,
    options.digestAlgorithm
  );
  return { salt, hash: hash.toString(options.encoding) };
}

// (the plugin's setPassword, with the hash above; both fields are set only
// once the hash is computed, so a failure leaves the document as it was)
Users.methods.setPassword = function (password, cb) {
  const options = config.passportLocalMongoose;
  const promise = (async () => {
    if (!password)
      throw new passportLocalMongooseErrors.MissingPasswordError(
        options.errorMessages.MissingPasswordError
      );
    await options.passwordValidatorAsync(password);
    const { salt, hash } = await hashPassword(password);
    this.set(options.saltField, salt);
    this.set(options.hashField, hash);
    return this;
  })();

  if (!cb) return promise;
  promise.then((result) => cb(null, result)).catch((err) => cb(err));
};

// (the plugin's authenticate, with the iterations its salt records)
Users.methods.authenticate = function (password, cb) {
  const options = config.passportLocalMongoose;
  const promise = (async () => {
    let user = this;
    if (!user.get(options.saltField)) {
      user = await this.constructor.findByUsername(
        this.get(options.usernameField),
        true
      );
      if (!user)
        return {
          user: false,
          error: new passportLocalMongooseErrors.IncorrectUsernameError(
            options.errorMessages.IncorrectUsernameError
          )
        };
    }

    const salt = user.get(options.saltField);
    const { iterations, keylen } = getSaltOptions(salt);
    const result = await authenticatePassword(user, password, {
      ...options,
      iterations,
      keylen
    });

    //
    // rehash an older hash now that the password is known to be right;
    // only if the salt is still the one checked (a password changed in
    // between is left alone), and a failure here never fails the login
    //
    if (result.user && iterations < options.pbkdf2Iterations) {
      try {
        const next = await hashPassword(
          password,
          salt.replace(REGEX_SALT_ITERATIONS, '')
        );
        await user.constructor.updateOne(
          { _id: user._id, [options.saltField]: salt },
          {
            $set: {
              [options.saltField]: next.salt,
              [options.hashField]: next.hash
            }
          }
        );
      } catch (err) {
        logger.error(err);
      }
    }

    return result;
  })();

  if (!cb) return promise;
  promise
    .then(({ user, error }) => cb(null, user, error))
    .catch((err) => cb(err));
};

const redactedAccountUpdateFields = new Set(
  config.accountUpdateRedactedFields.map((field) => _.get(config, field))
);

Users.post('init', (doc) => {
  for (const field of config.accountUpdateFields) {
    const fieldName = _.get(config, field);
    doc[`__${fieldName}`] = doc[fieldName];
  }
});

Users.pre('save', function (next) {
  // Account removal anonymizes several audited fields at once.  Do not recreate
  // pending work after the removal controller explicitly clears this queue.
  if (this[config.userFields.isRemoved]) {
    this[config.userFields.accountUpdates] = [];
    this[config.userFields.hasPendingAccountUpdates] = false;
    return next();
  }

  // Filter by allowed field updates (otp enabled, profile updates, etc)
  //
  // NOTE: values are compared by value rather than with `!==`; an ObjectId
  //       field such as the default domain is cast to a new instance on every
  //       assignment, which queued an "Account update" email saying the field
  //       changed from X to X each time the profile form was saved.
  //
  // NOTE: a field that was never loaded or never set is skipped (as before),
  //       but a falsy previous value is not, so turning on two-factor
  //       authentication (false -> true) is reported just like turning it off.
  for (const field of config.accountUpdateFields) {
    const fieldName = _.get(config, field);
    const previous = this[`__${fieldName}`];
    if (previous === null || previous === undefined) continue;
    if (isSameAuditValue(previous, this[fieldName])) continue;
    //
    // (a redacted value, e.g. the API token, is only ever shown as redacted,
    // so a digest is queued instead of the value itself: it still tells a
    // change from a change back, see collapseAuditChanges)
    //
    const isRedacted = redactedAccountUpdateFields.has(fieldName);
    this[config.userFields.accountUpdates].push({
      fieldName,
      current:
        isRedacted && isSANB(this[fieldName])
          ? hashToken(this[fieldName])
          : this[fieldName],
      previous: isRedacted && isSANB(previous) ? hashToken(previous) : previous
    });
    this[config.userFields.hasPendingAccountUpdates] = true;
    // Revert so we don't get into infinite loop
    this[`__${fieldName}`] = this[fieldName];
  }

  next();
});

//
// when ubuntu users sign in we need to check their membership
// (and probably need some automated job that checks this for active memberships)
//

Users.pre('save', async function (next) {
  if (
    !isSANB(this[fields.ubuntuProfileID]) ||
    !isSANB(this[fields.ubuntuUsername])
  )
    return next();

  try {
    if (!(map instanceof Map)) map = await getUbuntuMembersMap();
    await syncUbuntuUser(this, map);
    this.last_ubuntu_sync = new Date();
  } catch (err) {
    // NOTE: do not stamp last_ubuntu_sync on failure — doing so would
    // poison the staleness check and prevent future retries from working
    // (the map createdAt would appear older than last_ubuntu_sync).
    logger.fatal(err);
  }

  next();
});

Users.pre('save', function (next) {
  this._isNew = this.isNew;
  next();
});

//
// Revoke what was granted with the user's API token when it changes or is
// disabled, and everything granted to the account (including through its
// aliases' passwords) when it is banned or removed (see
// helpers/credential-revocation.js).
//
Users.pre('save', function (next) {
  const { apiToken, apiTokenDisabled, isBanned, isRemoved } = config.userFields;
  const account =
    !this.isNew &&
    ((this.isModified(isBanned) && this[isBanned]) ||
      (this.isModified(isRemoved) && this[isRemoved]));
  const token =
    !this.isNew &&
    (account ||
      this.isModified(apiToken) ||
      (this.isModified(apiTokenDisabled) && this[apiTokenDisabled]));
  this.$locals.revokeAccess = account || token ? { account, token } : null;
  next();
});

// (API tokens are lowercase hex, and were always matched case-insensitively)
function getApiTokenHash(token) {
  return hashToken(String(token).trim().toLowerCase());
}

function encryptIfPlaintext(value) {
  return isSANB(value) && decryptIfEncrypted(value) === value
    ? encrypt(value)
    : value;
}

//
// Encrypt the secrets listed with the API token above when they are set (a
// value stored before this is encrypted by scripts/encrypt-user-secrets.js).
//
// NOTE: only a field this save changes is written, as before, so a document
//       loaded before another request changed a secret (e.g. reset the API
//       token, or used a recovery key) does not put the old one back
//
// NOTE: this is the last `pre('save')` hook, so that the hooks above only see
//       a change of the value itself (e.g. the revocation of what the API
//       token granted, or an account update email), not of its ciphertext
//
Users.pre('save', function (next) {
  try {
    if (env.HELPER_ENCRYPTION_KEY) {
      for (const field of [
        config.userFields.apiToken,
        config.userFields.changeEmailToken,
        config.userFields.verificationPin,
        fields.otpToken
      ]) {
        if (!this.isNew && !this.isModified(field)) continue;
        const value = this.get(field, null, { getters: false });
        const encrypted = encryptIfPlaintext(value);
        if (encrypted !== value) this.set(field, encrypted);
      }

      const keys = this.get(config.userFields.otpRecoveryKeys, null, {
        getters: false
      });
      if (
        Array.isArray(keys) &&
        (this.isNew || this.isModified(config.userFields.otpRecoveryKeys))
      ) {
        const encrypted = keys.map((key) => encryptIfPlaintext(key));
        if (encrypted.some((key, i) => key !== keys[i]))
          this.set(config.userFields.otpRecoveryKeys, encrypted);
      }
    }

    if (this.isNew || this.isModified(config.userFields.apiToken)) {
      const token = this[config.userFields.apiToken];
      const hash = isSANB(token) ? getApiTokenHash(token) : undefined;
      if (this[config.userFields.apiTokenHash] !== hash)
        this[config.userFields.apiTokenHash] = hash;
    }

    next();
  } catch (err) {
    next(err);
  }
});

//
// The user with an API token (it is found by its digest, or by the token
// itself while it is stored as it was before it was encrypted at rest).
//
Users.statics.findByApiToken = function (token) {
  const value = String(token).trim().toLowerCase();
  return this.findOne({
    $or: [
      { [config.userFields.apiTokenHash]: getApiTokenHash(value) },
      {
        [config.userFields.apiToken]: value,
        [config.userFields.apiTokenHash]: { $exists: false }
      }
    ]
  });
};

// NOTE: assigning a field the value it already has (e.g.
//       `user.api_token = user.api_token`) counts as a change of an encrypted
//       field (the stored value is the ciphertext), and a change of the API
//       token revokes what it granted, so only assign a new value

addRevocationQueryHooks(Users, (paths) => {
  const { apiToken, apiTokenDisabled, isBanned, isRemoved } = config.userFields;
  const isTrue = (path) =>
    paths.has(path) &&
    paths.get(path).operator === '$set' &&
    paths.get(path).value === true;
  const account = isTrue(isBanned) || isTrue(isRemoved);
  const token = account || paths.has(apiToken) || isTrue(apiTokenDisabled);
  if (!token) return null;
  return account ? { accountIds: true, tokenIds: true } : { tokenIds: true };
});

Users.post('save', async function (user) {
  const revoke = user.$locals.revokeAccess;
  if (!revoke) return;
  user.$locals.revokeAccess = null;
  await revokeFromModel({
    accountIds: revoke.account ? [user._id] : [],
    tokenIds: revoke.token ? [user._id] : []
  });
});

Users.post('save', async (user, next) => {
  if (!user._isNew) return next();

  // logger.info('user created', {
  //   user: user.toObject()
  // });

  // return early if possible
  if (!user[fields.ubuntuUsername] || !user[fields.ubuntuProfileID])
    return next();

  try {
    // if user was ubuntu then notify admins of any ubuntu domain
    const domains = await conn.models.Domains.find({
      name: { $in: Object.keys(config.ubuntuTeamMapping) },
      plan: 'team',
      has_txt_record: true
    })
      .lean()
      .exec();

    // return early if possible
    if (domains.length === 0) return next();

    // check as long as user has at least one alias
    const count = await conn.models.Aliases.countDocuments({
      user: user._id,
      domain: { $in: domains.map((d) => d._id) }
    });

    // return early if possible
    if (count === 0) return next();

    const ids = [];
    for (const domain of domains) {
      for (const m of domain.members) {
        if (m.group === 'admin') ids.push(m.user.toString());
      }
    }

    // return early if possible
    if (ids.length === 0) return next();

    // get all the admin emails
    const to = await user.constructor.distinct('email', {
      id: {
        $in: ids
      },
      [config.userFields.hasVerifiedEmail]: true,
      [config.userFields.isBanned]: false
    });

    if (to.length === 0) return next();

    await email({
      template: 'alert',
      message: {
        to,
        bcc: config.alertsEmail,
        subject: `🎉 ~${
          user[fields.ubuntuUsername]
        } signed into Forward Email with Launchpad!`
      },
      locals: {
        message: `~${user[fields.ubuntuUsername]} signed in with email ${
          user.email
        } and is a member of ${count} team${count.length === 1 ? '' : 's'}.`
      }
    });
  } catch (err) {
    logger.fatal(err);
  }

  next();
});

//
// since PayPal refuses to respond and help us block paypal cashapp email/phishing scammers
// and postmark refuses to do any sort of KYC process to prevent these spammers
//
Users.post('save', async (user, next) => {
  try {
    if (!isSANB(user[config.userFields.paypalPayerID])) return next();
    if (user[config.userFields.isBanned]) return next();
    if (
      !config.paypalPayerIdsBlocked.has(user[config.userFields.paypalPayerID])
    )
      return next();
    await user.constructor.findByIdAndUpdate(user._id, {
      $set: {
        [config.userFields.isBanned]: true
      }
    });
    const message = `${user.email} with PayPal Payer ID ${
      user[config.userFields.paypalPayerID]
    } banned`;
    await email({
      template: 'alert',
      message: {
        to: config.alertsEmail,
        subject: message
      },
      locals: { message }
    });
  } catch (err) {
    logger.fatal(err);
  }

  next();
});

Users.index(
  { [config.userFields.paymentReminderFollowUpSentAt]: 1 },
  {
    partialFilterExpression: {
      [config.userFields.paymentReminderFollowUpSentAt]: { $exists: true }
    }
  }
);

Users.index(
  {
    [config.userFields.hasPendingAccountUpdates]: 1,
    [config.userFields.hasVerifiedEmail]: 1,
    [config.userFields.isBanned]: 1
  },
  {
    partialFilterExpression: {
      [config.userFields.hasPendingAccountUpdates]: true
    }
  }
);

Users.index(
  {
    [config.userFields.stripeTrialSentAt]: 1,
    _id: 1
  },
  {
    partialFilterExpression: {
      [config.userFields.stripeSubscriptionID]: { $exists: true }
    }
  }
);

Users.index(
  {
    [config.userFields.paypalTrialSentAt]: 1,
    _id: 1
  },
  {
    partialFilterExpression: {
      [config.userFields.paypalSubscriptionID]: { $exists: true }
    }
  }
);

// Text search index for email field to enable efficient email searching
Users.index({ email: 'text' });

// the reputation job finds users not yet evaluated through a day
Users.index({ [config.userFields.smtpReputationEvaluatedAt]: 1 });

// Compound indexes for Admin > Analytics signup attribution queries.
// Without these, the aggregation pipelines do full collection scans on
// created_at which causes the page to time out on large Users collections.
Users.index(
  { created_at: -1, signup_referrer: 1 },
  { partialFilterExpression: { signup_referrer: { $exists: true } } }
);
Users.index(
  { created_at: -1, signup_landing_page: 1 },
  { partialFilterExpression: { signup_landing_page: { $exists: true } } }
);
Users.index(
  { created_at: -1, signup_utm_source: 1 },
  { partialFilterExpression: { signup_utm_source: { $exists: true } } }
);

async function getBannedUserIdSet(client) {
  let bannedUserIds = [];
  bannedUserIds = await client.get('banned_user_ids');
  if (
    bannedUserIds &&
    typeof bannedUserIds === 'string' &&
    bannedUserIds.length > 0
  ) {
    bannedUserIds = new Set(JSON.parse(bannedUserIds));
  } else {
    bannedUserIds = await this.distinct('id', {
      [config.userFields.isBanned]: true
    });
    client
      .set('banned_user_ids', safeStringify(bannedUserIds), 'PX', ms('1h'))
      .then()
      .catch((err) => {
        logger.fatal(err);
      });
    bannedUserIds = new Set(bannedUserIds);
  }

  return bannedUserIds;
}

Users.statics.getBannedUserIdSet = getBannedUserIdSet;

const conn = mongoose.connections.find(
  (conn) => conn[Symbol.for('connection.name')] === 'MONGO_URI'
);
if (!conn) {
  throw new Error('Mongoose connection does not exist');
}

module.exports = conn.model('Users', Users);
