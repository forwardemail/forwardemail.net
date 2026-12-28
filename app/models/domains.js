/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const crypto = require('node:crypto');
const os = require('node:os');
const punycode = require('node:punycode');
const { Buffer } = require('node:buffer');
const { isIP } = require('node:net');
const { promisify } = require('node:util');

const { setTimeout } = require('node:timers/promises');
const { HeadBucketCommand } = require('@aws-sdk/client-s3');
const Boom = require('@hapi/boom');
const RE2 = require('re2');
const bytes = require('@forwardemail/bytes');
const cryptoRandomString = require('crypto-random-string');
const dayjs = require('dayjs-with-plugins');
const getDmarcRecord = require('mailauth/lib/dmarc/get-dmarc-record');
const isBase64 = require('is-base64');
const isFQDN = require('is-fqdn');
const isSANB = require('is-string-and-not-blank');
const mongoose = require('mongoose');
const mongooseCommonPlugin = require('mongoose-common-plugin');
const ms = require('ms');
const pTimeout = require('p-timeout');
const pMap = require('p-map');
const revHash = require('rev-hash');
const striptags = require('striptags');
const { boolean } = require('boolean');
const { convert } = require('html-to-text');
const { isPort, isURL } = require('@forwardemail/validator');
const Redis = require('@ladjs/redis');
const sharedConfig = require('@ladjs/shared-config');

const pkg = require('../../package.json');
const _ = require('#helpers/lodash');

const isEmail = require('#helpers/is-email');
const isValidDomainLength = require('#helpers/is-valid-domain-length');
const normalizeWildcardTLD = require('#helpers/normalize-wildcard-tld');
const { isPrivateHostResolved } = require('#helpers/is-private-host');
const isValidS3BucketName = require('#helpers/is-valid-s3-bucket-name');
const {
  isSameAuditValue,
  normalizeAuditValue
} = require('#helpers/audit-changes');
const env = require('#config/env');
const config = require('#config');
const i18n = require('#helpers/i18n');
const logger = require('#helpers/logger');
const parseRootDomain = require('#helpers/parse-root-domain');
const retryRequest = require('#helpers/retry-request');
const verificationRecordOptions = require('#config/verification-record');
const checkDomainAndAct = require('#helpers/check-domain-and-act');
const { setDomainCheckPending } = require('#helpers/domain-check-verdict');
const {
  createDomainCheckResolvers
} = require('#helpers/create-family-resolver');
const emailHelper = require('#helpers/email');
const getCloudflareRadarFeedbackUrl = require('#helpers/get-cloudflare-radar-feedback-url');
const getDomainNameRestrictions = require('#helpers/get-domain-name-restrictions');
const {
  createCustomS3Client,
  getS3ErrorMessage
} = require('#helpers/get-s3-client');
const isTimeoutError = require('#helpers/is-timeout-error');
const { isTemporaryDnsError } = require('#helpers/is-retryable-error');
const {
  encrypt,
  decrypt,
  decryptIfEncrypted
} = require('#helpers/encrypt-decrypt');
const {
  hasReputableDNS,
  respondsToHTTP
} = require('#helpers/check-domain-reputation');
const { isWithinGracePeriod } = require('#helpers/is-within-grace-period');
const { guardTokenPaths } = require('#helpers/token-guard');
const { revokeFromModel } = require('#helpers/credential-revocation');

const concurrency = os.cpus().length;
const CACHE_TYPES = ['NS', 'MX', 'TXT'];
const CLOUDFLARE_PURGE_CACHE_URL = 'https://1.1.1.1/api/v1/purge';
const USER_AGENT = `${pkg.name}/${pkg.version}`;

//
// Lazy-initialised Redis client and the domain check's resolvers (see
// `helpers/create-family-resolver`) for the post-save domain categorisation
// hook.  Initialised on first use so that module loading in the test
// environment never opens real connections.
// TODO: use a global redis/resolver approach like global mongoose
//
let _domainClient;
let _domainCheckResolvers;

function getDomainClient() {
  if (!_domainClient) {
    const breeSharedConfig = sharedConfig('BREE');
    _domainClient = new Redis(breeSharedConfig.redis, logger);
  }

  return _domainClient;
}

//
// The claim of a new domain, for each of its members and its name, held from
// just before it is saved until it is known to be the only one (see the
// post-save hook that removes a domain already on an account): another of the
// name for one of them, saved at the same time, is refused. Without Redis, or
// an answer from it in time, a domain is saved without one.
//
const domainClaims = new WeakMap();
const DOMAIN_CLAIM_TTL = ms('30s');
const DOMAIN_CLAIM_TIMEOUT = ms('2s');
const RELEASE_DOMAIN_CLAIM = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

function getMemberUsers(domain) {
  return [
    ...new Set(
      (Array.isArray(domain.members) ? domain.members : [])
        .map((member) => String(member?.user?._id || member?.user || ''))
        .filter(Boolean)
    )
  ].sort();
}

async function releaseDomainClaims(keys, token) {
  try {
    const client = getDomainClient();
    await pTimeout(
      Promise.all(
        keys.map((key) => client.eval(RELEASE_DOMAIN_CLAIM, 1, key, token))
      ),
      DOMAIN_CLAIM_TIMEOUT
    );
  } catch (err) {
    // (it ends by itself)
    logger.warn(err);
  }
}

async function claimNewDomain(domain) {
  const users = getMemberUsers(domain);
  if (users.length === 0 || typeof domain.name !== 'string') return;
  const keys = [];
  let taken = false;
  try {
    const client = getDomainClient();
    for (const user of users) {
      const key = `domain_claim:${user}:${crypto
        .createHash('sha256')
        .update(domain.name)
        .digest('hex')}`;
      // (kept only when it was this one's: one asked for and not answered
      //  in time is given up below, should it be made after all)
      keys.push(key);
      const claimed = await pTimeout(
        client.set(key, String(domain._id), 'PX', DOMAIN_CLAIM_TTL, 'NX'),
        DOMAIN_CLAIM_TIMEOUT
      );
      if (claimed !== 'OK') {
        keys.pop();
        taken = true;
        break;
      }
    }
  } catch (err) {
    logger.warn(err);
    await releaseDomainClaims(keys, String(domain._id));
    return;
  }

  if (taken) {
    await releaseDomainClaims(keys, String(domain._id));
    throw Boom.badRequest(
      i18n.translateError('DOMAIN_ALREADY_EXISTS', domain.locale)
    );
  }

  domainClaims.set(domain, keys);
}

async function releaseNewDomain(domain) {
  const keys = domainClaims.get(domain);
  if (!keys) return;
  domainClaims.delete(domain);
  await releaseDomainClaims(keys, String(domain._id));
}

function getDomainCheckResolvers() {
  if (!_domainCheckResolvers)
    _domainCheckResolvers = createDomainCheckResolvers(
      getDomainClient(),
      logger
    );
  return _domainCheckResolvers;
}

// <https://github.com/validatorjs/validator.js/blob/master/src/lib/isEmail.js>
const quotedEmailUserUtf8 = new RE2(
  // eslint-disable-next-line no-control-regex
  /^([\s\u0001-\u0008\u000E-\u001F!\u0023-\u005B\u005D-\u007F\u00A0-\uD7FF\uF900-\uFDCF\uFDF0-\uFFEF]|(\\[\u0001-\u0009\u000B-\u007F\u00A0-\uD7FF\uF900-\uFDCF\uFDF0-\uFFEF]))*$/i
);

// <https://github.com/nodejs/node/blob/08dd4b1723b20d56fbedf37d52e736fe09715f80/lib/dns.js#L296-L320>
// <https://docs.rs/c-ares/4.0.3/c_ares/enum.Error.html>
const DNS_RETRY_CODES = new Set([
  'EADDRGETNETWORKPARAMS',
  'EBADFAMILY',
  'EBADFLAGS',
  'EBADHINTS',
  'EBADNAME',
  'EBADQUERY',
  'EBADRESP',
  'EBADSTR',
  'ECANCELED',
  'ECANCELLED',
  'ECONNREFUSED',
  'EDESTRUCTION',
  'EFILE',
  'EFORMERR',
  'ELOADIPHLPAPI',
  // NOTE: ENODATA is handled by error handling below
  // 'ENODATA',
  'ENOMEM',
  'ENONAME',
  // NOTE: ENOTFOUND is handled by error handling below
  // 'ENOTFOUND',
  'ENOTIMP',
  'ENOTINITIALIZED',
  'EOF',
  'EREFUSED',
  // NOTE: ESERVFAIL indicates the NS does not work
  'ESERVFAIL',
  'ETIMEOUT'
]);

const EXCHANGES = config.exchanges
  .map((exchange) => `<li><code>0 ${exchange}</code> (0 = Priority)</li>`)
  .join('');

// <https://github.com/Automattic/mongoose/issues/5534>
mongoose.Error.messages = require('@ladjs/mongoose-error-messages');

//
// TODO: this should be moved to redis or its own package under forwardemail or @ladjs
//
/*
const disposableDomains = new Set();

async function crawlDisposable() {
  try {
    const response = await retryRequest(
      'https://raw.githubusercontent.com/disposable/disposable-email-domains/master/domains.json',
      { resolver }
    );

    const json = await response.body.json();
    if (!Array.isArray(json) || json.length === 0) {
      throw new Error('Disposable did not crawl data.');
    }

    for (const d of json) {
      disposableDomains.add(d);
    }
  } catch (err) {
    logger.error(err);
  }
}
*/

const REGEX_VERIFICATION = new RE2(/[^\da-z]/i);

const conn = mongoose.connections.find(
  (conn) => conn[Symbol.for('connection.name')] === 'MONGO_URI'
);
if (!conn) {
  throw new Error('Mongoose connection does not exist');
}

const Token = new mongoose.Schema({
  user: {
    type: mongoose.Schema.ObjectId,
    ref: 'Users',
    index: true,
    required: true
  },
  description: {
    type: String,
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
  omitExtraFields: ['_id', '__v', 'salt', 'hash', 'has_pbkdf2_migration'],
  uniqueId: false,
  locale: false
});

const Member = new mongoose.Schema({
  user: {
    type: mongoose.Schema.ObjectId,
    ref: 'Users',
    index: true
  },
  group: {
    type: String,
    default: 'user',
    enum: ['admin', 'user'],
    lowercase: true,
    trim: true,
    index: true
  }
});

Member.plugin(mongooseCommonPlugin, {
  object: 'member',
  omitCommonFields: false,
  omitExtraFields: ['_id', '__v'],
  uniqueId: false,
  locale: false
});

const Invite = new mongoose.Schema({
  email: {
    type: String,
    required: true,
    index: true,
    trim: true,
    lowercase: true,
    validate: (value) => isEmail(value)
  },
  group: {
    type: String,
    default: 'user',
    enum: ['admin', 'user'],
    lowercase: true,
    trim: true
  },
  token: {
    type: String,
    index: true
  },
  expires_at: {
    type: Date,
    required: true,
    index: true
  }
});

Invite.plugin(mongooseCommonPlugin, {
  object: 'invite',
  omitCommonFields: false,
  omitExtraFields: ['_id', '__v'],
  uniqueId: false,
  locale: false
});

const Domains = new mongoose.Schema({
  // opt-in delivery logs (success)
  has_delivery_logs: {
    type: Boolean,
    default: false
  },

  // domain specific max quota per alias
  max_quota_per_alias: {
    type: Number,
    min: 0,
    //
    // NOTE: hard-coded max of 100 GB (safeguard)
    //
    max: bytes('100GB')
  },
  // URL to POST to when a bounce is detected from outbound SMTP servers
  // (NOTE: see additional validation below where we prevent localhost and private IP's from being webhooks)
  bounce_webhook: {
    type: String,
    trim: true,
    validate: (value) =>
      typeof value === 'string' ? isURL(value, config.isURLOptions) : true
  },
  // once a week we email courtesy email in case bounce webhook error
  bounce_webhook_sent_at: Date,
  has_newsletter: {
    type: Boolean,
    default: false,
    index: true
  },
  newsletter_sent_at: Date,

  // <https://github.com/forwardemail/free-email-forwarding/issues/235>
  webhook_key: {
    type: String
  },

  ignore_mx_check: {
    type: Boolean,
    default: false
  },

  //
  // opt-in wildcard subdomain forwarding (paid plans only)
  //
  // when enabled, an email sent to any subdomain of this domain that has NO
  // forward-email / forward-email-site-verification TXT records of its own
  // will fall back to the records published at the registrable root domain,
  // letting a single apex configuration transparently cover every subdomain
  // (this also makes paid-plan subdomain verification inherit the apex
  // forward-email-site-verification record).  it is intentionally off by
  // default and never applies to the free plan.
  //
  allow_subdomain_forwarding: {
    type: Boolean,
    default: false
  },

  retention_days: {
    type: Number,
    min: 0,
    max: 30,
    default: 0
  },

  // booleans for lookup optimizations
  has_regex: { type: Boolean, default: true },
  has_catchall: { type: Boolean, default: true },

  //
  // NOTE: allowlist/denylist are stored in DB as an array
  //       but when rendered we join by \n in a <textarea>
  //       and allow users to use comma, space, or newline to delimit
  //       (we automatically filter for to lowercase and uniqueness, and compact)
  //
  allowlist: [String],
  denylist: [String],

  // restricted alias names for admins only (prevents non-admin from using)
  restricted_alias_names: [String],

  // Spam Scanner settings (see `protectionOf` in `helpers/spam-scanner.js`):
  // mail linking to a host Cloudflare blocks for adult content is blocked
  // only when enabled; program attachments are blocked unless disabled
  has_adult_content_protection: {
    type: Boolean,
    default: false
  },
  // (no longer a setting: mail linking to a host Cloudflare blocks as
  //  phishing or malware is always blocked; kept so API clients that send or
  //  read it keep working)
  has_phishing_protection: {
    type: Boolean,
    default: true
  },
  has_executable_protection: {
    type: Boolean,
    default: true
  },
  // (no longer a setting: viruses are blocked whenever ClamAV is turned on,
  //  SPAM_SCANNER_CLAMAV; kept so API clients that send or read it keep
  //  working)
  has_virus_protection: {
    type: Boolean,
    default: true
  },

  // On larger domains with 1K+ aliases (or global domains)
  // we prohibit catch-all aliases
  is_catchall_regex_disabled: {
    type: Boolean,
    default: false
  },

  //
  // domains can be individually suspended by admins
  // or automatically by SMTP outbound responses
  // (e.g. automatic spam responses from Gmail/Apple)
  // (note that this only currently affects outbound SMTP)
  //
  smtp_emails_blocked: [
    {
      type: String,
      trim: true,
      lowercase: true,
      validate: (value) => isEmail(value)
    }
  ],
  smtp_last_checked_at: Date,
  smtp_verified_at: Date,
  has_smtp: {
    type: Boolean,
    default: false,
    index: true
  },
  smtp_suspended_sent_at: {
    // (indexed below with options; a plain index here would take its name)
    type: Date
  },
  is_smtp_suspended: {
    type: Boolean,
    default: false,
    index: true
  },
  // delivered outbound messages per (UTC) day in the baseline window, used to
  // ramp up new domains (see `helpers/get-smtp-sending-limits.js`)
  smtp_daily_counts: {
    type: [
      {
        _id: false,
        day: Date,
        count: Number
      }
    ],
    default: undefined
  },
  // when `smtp_daily_counts` was first computed (unset until then)
  smtp_daily_counts_at: Date,

  // When the txt/mx was last checked at
  last_checked_at: Date,

  // If the user was suspended for non-payment, the date of notice sent
  email_suspended_sent_at: Date,

  is_api: {
    type: Boolean,
    default: false
  },
  plan: {
    type: String,
    enum: ['free', 'enhanced_protection', 'team'],
    default: 'free',
    index: true
  },
  max_recipients_per_alias: {
    type: Number,
    default: 0,
    min: 0,
    max: 1000
  },
  // Default SMTP limit applied to newly created aliases on this domain.
  // 0 means disabled (aliases use the domain/user limit as before).
  // Cannot exceed the domain's effective SMTP limit (highest admin smtp_limit).
  alias_default_smtp_limit: {
    type: Number,
    default: 0,
    min: 0
  },
  smtp_port: {
    type: String,
    default: '25',
    validator: (value) => isPort(value)
  },
  alias_count: {
    type: Number,
    min: 0,
    index: true
  },
  members: [Member],
  invites: [Invite],
  name: {
    type: String,
    required: true,
    lowercase: true,
    trim: true,
    index: true
  },
  dkim_modulus_length: {
    type: Number,
    default: config.defaultModulusLength,
    enum: [1024, 2048]
  },
  dkim_key_selector: {
    type: String,
    default: () => `fe-${revHash(dayjs().format('YYYYMMDDHHmmss'))}`
  },
  dkim_private_key: String,
  // Rendered as base64 in front-end
  dkim_public_key: mongoose.Schema.Types.Buffer,
  return_path: {
    type: String,
    default: config.returnPath
  },
  has_mx_record: {
    type: Boolean,
    default: false,
    index: true
  },
  has_txt_record: {
    type: Boolean,
    default: false,
    index: true
  },
  is_global: {
    type: Boolean,
    default: false,
    index: true
  },
  verification_record: {
    type: String,
    index: true,
    required: true,
    unique: true
  },

  //
  // outbound smtp related
  //
  has_dkim_record: {
    type: Boolean,
    default: false,
    index: true
  },
  has_return_path_record: {
    type: Boolean,
    default: false,
    index: true
  },
  has_dmarc_record: {
    type: Boolean,
    default: false,
    index: true
  },
  // tracks if DMARC policy is set to p=reject (recommended)
  has_strict_dmarc: {
    type: Boolean,
    default: false,
    index: true
  },
  has_spf_record: {
    type: Boolean,
    default: false,
    index: true
  },
  // tracks if autoconfig CNAME is set (for Thunderbird autodiscovery)
  has_autoconfig_record: {
    type: Boolean,
    default: false,
    index: true
  },
  // tracks if autodiscover CNAME is set (for Outlook autodiscovery)
  has_autodiscover_record: {
    type: Boolean,
    default: false,
    index: true
  },
  missing_smtp_sent_at: Date,
  restrictions_reminder_sent_at: Date,
  onboard_email_sent_at: Date,
  verified_email_sent_at: Date,
  missing_txt_sent_at: Date,
  multiple_exchanges_sent_at: Date,
  //
  // Require TLS for inbound connections
  // When enabled, the server will reject emails that are not sent over TLS
  // This provides enhanced security for domains that require encrypted connections
  //
  require_tls_inbound: {
    type: Boolean,
    default: false,
    index: true
  },

  //
  // Mail Server Tunnel (for a mail server behind CGNAT, e.g. Starlink)
  // When enabled, mail for addresses of this domain that have no mailbox or
  // forwarding of their own is delivered to the owner's own mail server
  // through the tunnel app (see `helpers/tunnel.js`)
  //
  has_tunnel: {
    type: Boolean,
    default: false,
    index: true
  },
  // (see `jobs/tunnel-alerts.js`)
  tunnel_issue_at: Date,
  tunnel_issue_state: String,
  tunnel_alert_sent_at: Date,

  // Default option to require `has_recipient_verification`
  // on all aliases for verification emails to send
  has_recipient_verification: {
    type: Boolean,
    // If true then aliases default to true
    // (if not explicitly set, e.g. via API request)
    default: false
  },
  // Premium alias verification template
  // (manually enabled by admins only upon request)
  has_custom_verification: {
    type: Boolean,
    default: false
  },
  custom_verification: {
    name: {
      type: String,
      trim: true
    },
    email: {
      type: String,
      trim: true,
      lowercase: true,
      validate: (value) => isEmail(value) || value === ''
    },
    subject: {
      type: String,
      trim: true
    },
    html: {
      type: String,
      trim: true
    },
    text: {
      type: String,
      trim: true
    },
    redirect: {
      type: String,
      trim: true,
      validate: (value) => isURL(value) || value === ''
    }
  },
  // Nameservers (Array of either IP or FQDN)
  ns: [
    {
      type: String,
      validate: (value) => isIP(value) || isFQDN(value)
    }
  ],
  tokens: [Token],

  //
  // Custom S3-compatible storage configuration for backups
  // Allows users to bring their own S3-compatible storage provider
  // (e.g. Amazon S3, Backblaze B2, Cloudflare R2, DigitalOcean Spaces, MinIO)
  // All sensitive fields (access keys) are encrypted at rest
  //
  has_custom_s3: {
    type: Boolean,
    default: false
  },
  s3_endpoint: {
    type: String,
    trim: true,
    validate: (value) =>
      typeof value === 'string'
        ? value === '' || isURL(value, config.isURLOptions)
        : true
  },
  s3_access_key_id: {
    type: String,
    select: false
  },
  s3_secret_access_key: {
    type: String,
    select: false
  },
  s3_region: {
    type: String,
    trim: true,
    default: 'auto'
  },
  s3_bucket: {
    type: String,
    trim: true
  },

  //
  // Domain audit log for tracking setting changes
  // Batched and sent to domain admins periodically
  //
  domain_updates: [
    {
      fieldName: String,
      current: mongoose.Schema.Types.Mixed,
      previous: mongoose.Schema.Types.Mixed,
      redacted: Boolean,
      changedAt: Date,
      // Audit metadata
      changedBy: {
        type: mongoose.Schema.ObjectId,
        ref: 'Users'
      },
      changedByEmail: String,
      ip: String,
      userAgent: String,
      // Admin/System change flags (for privacy protection)
      // When isAdmin is true, admin details are hidden from end users
      isAdmin: {
        type: Boolean,
        default: false
      },
      // When isSystem is true, change was made by system (auto-approval, jobs, etc.)
      isSystem: {
        type: Boolean,
        default: false
      }
    }
  ],
  domain_updates_sent_at: Date,
  has_pending_domain_updates: {
    type: Boolean,
    default: false
  }
});

// Domain compound index for auth query
Domains.index({ name: 1, verification_record: 1, plan: 1 });

// Member user index
Domains.index({ 'members.user': 1, 'members.group': 1 });

Domains.index(
  { has_pending_domain_updates: 1 },
  {
    partialFilterExpression: {
      has_pending_domain_updates: true
    }
  }
);

Domains.index({ plan: 1, has_txt_record: 1, _id: 1 });
Domains.index({ plan: 1, has_mx_record: 1, has_txt_record: 1, _id: 1 });
Domains.index({ last_checked_at: 1, _id: 1 });

Domains.index(
  { smtp_suspended_sent_at: 1 },
  {
    partialFilterExpression: {
      smtp_suspended_sent_at: { $exists: true }
    }
  }
);

Domains.index({ 'members.user': 1, 'members.group': 1 });

Domains.index({
  name: 1,
  verification_record: 1
});

Domains.index({
  name: 1,
  verification_record: 1,
  plan: 1
});

// Shared tangerine resolver
Domains.virtual('resolver')
  .get(function () {
    return this.__resolver;
  })
  .set(function (resolver) {
    this.__resolver = resolver;
  });

Domains.virtual('link')
  .get(function () {
    return this.__link;
  })
  .set(function (link) {
    this.__link = link;
  });

Domains.virtual('skip_payment_check')
  .get(function () {
    return this.__skip_payment_check;
  })
  .set(function (skipPaymentCheck) {
    this.__skip_payment_check = boolean(skipPaymentCheck);
  });

Domains.virtual('skip_verification')
  .get(function () {
    return this.__skip_verification;
  })
  .set(function (skipVerification) {
    this.__skip_verification = boolean(skipVerification);
  });

Domains.virtual('skip_ns_check')
  .get(function () {
    return this.__skip_ns_check;
  })
  .set(function (skipNsCheck) {
    this.__skip_ns_check = boolean(skipNsCheck);
  });

Domains.pre('remove', function (next) {
  if (this.is_global) {
    return next(
      Boom.badRequest(
        i18n.translateError('CANNOT_REMOVE_GLOBAL_DOMAIN', this.locale)
      )
    );
  }

  next();
});

// a catch-all token is only ever saved with its salt and hash (see the helper)
guardTokenPaths(Domains, ['tokens']);

//
// A member who is removed or is no longer an admin loses API token access to
// the domain's other aliases, so what their API token was granted is revoked
// (their API token WebSockets reconnect if they still have access).
//
function getMemberGroups(members) {
  const groups = new Map();
  for (const member of Array.isArray(members) ? members : []) {
    const user = member?.user?._id || member?.user;
    if (user) groups.set(user.toString(), member.group);
  }

  return groups;
}

Domains.post('init', function (domain) {
  if (domain.isSelected('members'))
    domain.$locals.memberGroups = getMemberGroups(domain.members);
});

Domains.pre('save', function (next) {
  this.$locals.revokeWebSocketUsers = [];
  if (!this.isNew && this.isModified('members') && this.$locals.memberGroups) {
    const current = getMemberGroups(this.members);
    for (const [user, group] of this.$locals.memberGroups) {
      if (
        !current.has(user) ||
        (group === 'admin' && current.get(user) !== 'admin')
      )
        this.$locals.revokeWebSocketUsers.push(user);
    }
  }

  next();
});

Domains.post('save', async function (domain) {
  const users = domain.$locals.revokeWebSocketUsers;
  domain.$locals.revokeWebSocketUsers = [];
  domain.$locals.memberGroups = getMemberGroups(domain.members);
  if (Array.isArray(users) && users.length > 0)
    await revokeFromModel({ tokenIds: users });
});

// generate webhook_key if one does not exist
Domains.pre('validate', function (next) {
  if (isSANB(this.webhook_key)) return next();
  try {
    this.webhook_key = encrypt(crypto.randomBytes(16).toString('hex'));
    next();
  } catch (err) {
    next(err);
  }
});

// Encrypt custom S3 credentials and validate S3 configuration
// Both access key ID and secret access key are encrypted at rest
// (similar to how catch-all tokens are protected, but using
// reversible encryption since credentials must be recoverable
// to authenticate with the S3 provider)
//
// After encryption, if credentials were modified, we validate them
// by performing a HeadBucket call to ensure the bucket exists and
// the credentials are correct. If validation fails, has_custom_s3
// is set to false (auto-disabled).
//
Domains.pre('validate', async function (next) {
  try {
    //
    // Encrypt the credentials that were set (also while custom S3 is off, as
    // they are kept for when it is turned on).
    //
    // A client re-sending the credentials it already saved (e.g. an API PUT
    // with the full settings) is not a change: keep the stored ciphertext so
    // the domain admins are not emailed that the keys were updated and the
    // bucket is not re-validated for nothing.
    //
    for (const field of ['s3_access_key_id', 's3_secret_access_key']) {
      if (!isSANB(this[field]) || !this.isModified(field)) continue;
      const stored = this[`__${field}`];
      const isSame =
        !this.isNew &&
        isSANB(stored) &&
        decryptIfEncrypted(stored) === this[field];
      if (isSame && stored !== this[field]) {
        this[field] = stored;
        this.unmarkModified(field);
        continue;
      }

      this[field] = encrypt(this[field]);
      // (it was stored in plain text, and is the same key)
      if (isSame) this[`__${field}`] = this[field];
    }

    // If custom S3 is disabled, skip validation
    if (!this.has_custom_s3) return next();

    // Validate that required fields are present when custom S3 is enabled.
    // NOTE: s3_access_key_id and s3_secret_access_key have `select: false`
    // in the schema, so they are `undefined` unless explicitly selected
    // (e.g. `.select('+s3_access_key_id +s3_secret_access_key')`).
    // Skip credential validation if they weren't loaded on this document
    // to avoid false positives when saving unrelated domain fields.
    const credentialsSelected =
      this.s3_access_key_id !== undefined ||
      this.s3_secret_access_key !== undefined;
    if (credentialsSelected) {
      if (
        !isSANB(this.s3_endpoint) ||
        !isSANB(this.s3_access_key_id) ||
        !isSANB(this.s3_secret_access_key) ||
        !isSANB(this.s3_bucket)
      ) {
        throw Boom.badRequest(
          i18n.translateError('CUSTOM_S3_REQUIRED_FIELDS', this.locale)
        );
      }
    } else if (!isSANB(this.s3_endpoint) || !isSANB(this.s3_bucket)) {
      // Even without credentials loaded, validate the non-secret fields
      throw Boom.badRequest(
        i18n.translateError('CUSTOM_S3_REQUIRED_FIELDS', this.locale)
      );
    }

    //
    // The bucket name is interpolated into request URLs (bucket probes,
    // backups, and backup downloads), so it must follow the S3 bucket naming
    // rules.  Only checked when it is set or custom S3 is turned on, so a
    // previously saved name does not block saving unrelated settings.
    //
    if (
      (this.isNew ||
        this.isModified('s3_bucket') ||
        this.isModified('has_custom_s3')) &&
      !isValidS3BucketName(this.s3_bucket)
    ) {
      throw Boom.badRequest(
        i18n.translateError('CUSTOM_S3_INVALID_BUCKET', this.locale)
      );
    }

    // Block private/internal IP ranges in s3_endpoint to prevent SSRF
    // Uses async DNS resolution to prevent DNS rebinding attacks
    if (isSANB(this.s3_endpoint)) {
      let endpointHost;
      try {
        endpointHost = new URL(this.s3_endpoint).hostname;
      } catch {
        throw Boom.badRequest(
          i18n.translateError('INVALID_LOCALHOST_URL', this.locale)
        );
      }

      if (await isPrivateHostResolved(endpointHost, this.resolver)) {
        throw Boom.badRequest(
          i18n.translateError('INVALID_LOCALHOST_URL', this.locale)
        );
      }
    }

    //
    // Track whether credentials were modified so we know
    // whether to run the HeadBucket validation
    //
    const credentialsModified =
      this.isModified('s3_access_key_id') ||
      this.isModified('s3_secret_access_key') ||
      this.isModified('s3_endpoint') ||
      this.isModified('s3_bucket') ||
      this.isModified('s3_region');

    //
    // If any S3 credentials or config were modified, validate them
    // by performing a HeadBucket call to ensure the bucket exists
    // and the credentials are correct.
    //
    // NOTE: we skip this in test environment to avoid network calls
    //
    if (credentialsModified && config.env !== 'test') {
      // Decrypt credentials for the HeadBucket call
      let accessKeyId;
      try {
        accessKeyId = decrypt(this.s3_access_key_id);
      } catch {
        accessKeyId = this.s3_access_key_id;
      }

      let secretAccessKey;
      try {
        secretAccessKey = decrypt(this.s3_secret_access_key);
      } catch {
        secretAccessKey = this.s3_secret_access_key;
      }

      const testClient = createCustomS3Client({
        endpoint: this.s3_endpoint,
        region: this.s3_region,
        accessKeyId,
        secretAccessKey,
        // a save waits on this, so fail fast rather than retry a dead endpoint
        maxAttempts: 1,
        connectionTimeout: 5000,
        idleTimeout: 15_000
      });

      try {
        await testClient.send(
          new HeadBucketCommand({ Bucket: this.s3_bucket })
        );
      } catch (err) {
        // Auto-disable custom S3 on credential/bucket validation failure
        this.has_custom_s3 = false;
        throw Boom.badRequest(
          i18n.translateError(
            'CUSTOM_S3_CREDENTIAL_ERROR',
            this.locale,
            getS3ErrorMessage(err)
          )
        );
      } finally {
        testClient.destroy();
      }
    }

    next();
  } catch (err) {
    next(err);
  }
});

//
// An allowlist or denylist entry as it is stored (lowercase, a domain name in
// ASCII), or undefined if it is not one: an IP address, an email address, a
// wildcard public-suffix rule (e.g. `*.uk` or `*.gov.co`, see
// `helpers/normalize-wildcard-tld.js`), or a domain name, which covers its
// subdomains as well (so `*.example.com` is stored as `example.com`)
//
function normalizeListEntry(value) {
  if (typeof value !== 'string') return;
  const entry = value.toLowerCase().trim();
  if (!entry) return;
  if (isIP(entry) || isEmail(entry)) return entry;
  const wildcard = normalizeWildcardTLD(entry);
  if (wildcard) return wildcard;
  let name;
  try {
    name = punycode.toASCII(entry.startsWith('*.') ? entry.slice(2) : entry);
  } catch {
    return;
  }

  if (isFQDN(name)) return name;
}

Domains.statics.normalizeListEntry = normalizeListEntry;

Domains.pre('validate', function (next) {
  for (const key of ['allowlist', 'denylist']) {
    if (!Array.isArray(this[key])) this[key] = [];

    // (an entry saved before it was checked as it is now is dropped, see
    // `update-allowlist-and-denylist.js` for what is refused when sent)
    this[key] = _.compact(_.uniq(this[key].map((v) => normalizeListEntry(v))));

    // can have at most 1000 entries in each list (arbitrary, can increase later)
    if (this[key].length > 1000)
      return next(
        Boom.badRequest(
          i18n.translateError(
            'ALLOWLIST_DENYLIST_EXCEEDS_LIMIT',
            this.locale,
            1000
          )
        )
      );
  }

  next();
});

// Set a default dkim key for the user
Domains.pre('validate', async function (next) {
  if (isSANB(this.dkim_private_key)) {
    return next();
  }

  // If the provider is cloudflare then default to 2048 bit modulus
  if (
    Array.isArray(this.ns) &&
    this.ns.length > 0 &&
    this.ns.every((value) => value.endsWith('cloudflare.com')) &&
    !this.skip_ns_check
  ) {
    this.dkim_modulus_length = 2048;
  }

  try {
    const { privateKey, publicKey } = await promisify(crypto.generateKeyPair)(
      'rsa',
      {
        modulusLength: this.dkim_modulus_length || config.defaultModulusLength,
        // Default as of nodemailer v6.9.1
        hashAlgorithm: 'RSA-SHA256',
        publicKeyEncoding: {
          type: 'spki',
          format: 'der'
        },
        privateKeyEncoding: {
          type: 'pkcs8',
          format: 'pem'
        }
      }
    );
    this.dkim_private_key = encrypt(privateKey);
    this.dkim_public_key = publicKey;
  } catch (err) {
    next(err);
  }
});

Domains.pre('validate', async function (next) {
  try {
    const domain = this;
    if (!domain.plan) {
      domain.plan = 'free';
    }

    if (domain.is_global) {
      domain.plan = 'team';
    }

    // Domain.name must be IP or FQDN
    if (!isSANB(domain.name) || (!isFQDN(domain.name) && !isIP(domain.name))) {
      throw Boom.badRequest(
        i18n.translateError('INVALID_DOMAIN', domain.locale)
      );
    }

    // and within DNS length limits (253 characters, 63 per label); checked
    // only when the name is set so an existing document can still be saved
    if (
      (domain.isNew || domain.isModified('name')) &&
      !isValidDomainLength(domain.name)
    ) {
      throw Boom.badRequest(
        i18n.translateError('INVALID_DOMAIN', domain.locale)
      );
    }

    // If it is a FQDN then convert to unicode
    if (isFQDN(domain.name)) {
      domain.name = punycode.toUnicode(domain.name);
      const root = parseRootDomain(domain.name);
      // Domain cannot be one of the trusted senders
      if (config.truthSources.has(root)) {
        const users = await conn.models.Users.find({
          _id: {
            $in: domain.members
              .filter((member) => member.group === 'admin')
              .map((member) =>
                typeof member?.user?._id === 'object'
                  ? member.user._id
                  : member.user
              )
          },
          [config.userFields.hasVerifiedEmail]: true,
          [config.userFields.isBanned]: false
        })
          .select(
            `email ${config.lastLocaleField} ${config.userFields.hasVerifiedEmail}`
          )
          .lean()
          .exec();
        if (
          users.length === 0 ||
          !users.some(
            (u) =>
              u.email.endsWith(`@${root}`) ||
              u.email.endsWith(`@${domain.name}`)
          )
        ) {
          throw Boom.badRequest(
            i18n.translateError(
              'ALLOWLIST_DOMAIN_NOT_ALLOWED',
              domain.locale,
              parseRootDomain(domain.name),
              `/${domain.locale}/help`
            )
          );
        }
      }
    }

    if (!isSANB(this.verification_record)) {
      this.verification_record = await cryptoRandomString.async(
        verificationRecordOptions
      );
    }

    if (
      this.verification_record.replace(REGEX_VERIFICATION, '') !==
      this.verification_record
    ) {
      throw Boom.badRequest(
        i18n.translateError('INVALID_VERIFICATION_RECORD', domain.locale)
      );
    }

    next();
  } catch (err) {
    next(err);
  }
});

Domains.pre('validate', function (next) {
  if (
    !Array.isArray(this.members) ||
    this.members.length === 0 ||
    !this.members.some(
      (member) => typeof member.user !== 'undefined' && member.group === 'admin'
    )
  ) {
    throw Boom.badRequest(
      i18n.translateError('AT_LEAST_ONE_ADMIN_REQUIRED', this.locale)
    );
  }

  next();
});

// Prevent new domains from being created with a plan
// that the user is not yet subscribed to, and also
// enforce that when domains are saved, they are required
// to have at least one admin with the plan of the domain
// (otherwise throw an error that tells them what's wrong)
Domains.pre('validate', async function (next) {
  // We can skip this for TXT validation since it has duplicate logic
  if (this.skip_payment_check) {
    return next();
  }

  try {
    const domain = this;

    const { isGood, isDisposable, isRestricted } = getDomainNameRestrictions(
      domain.name
    );

    const users = await conn.models.Users.find({
      _id: {
        $in: domain.members.map((m) =>
          typeof m?.user?._id === 'object' ? m.user._id : m.user
        )
      }
    })
      .lean()
      .select(`id plan email ${config.userFields.maxQuotaPerAlias}`)
      .exec();

    //
    // NOTE: we ensure that max quota per alias cannot exceed global
    //       max or value higher than any current admin's max quota
    //
    const adminUserIds = new Set(
      domain.members
        .filter((m) => m.group === 'admin' && m.user)
        .map((m) =>
          m?.user?._id
            ? m.user._id.toString()
            : m?.user?.id || m.user.toString()
        )
    );
    const adminUsers = users.filter((user) => adminUserIds.has(user.id));

    const adminMaxQuota =
      adminUsers.length === 0
        ? config.maxQuotaPerAlias
        : _.max(
            adminUsers.map((user) =>
              typeof user[config.userFields.maxQuotaPerAlias] === 'number'
                ? user[config.userFields.maxQuotaPerAlias]
                : config.maxQuotaPerAlias
            )
          );

    //
    // NOTE: hard-coded max of 100 GB (safeguard)
    //
    const maxQuota = _.clamp(adminMaxQuota, 0, bytes('100GB'));
    if (
      Number.isFinite(domain.max_quota_per_alias) &&
      domain.max_quota_per_alias > maxQuota
    )
      throw Boom.badRequest(
        i18n.translateError(
          'DOMAIN_MAX_QUOTA_EXCEEDS_USER',
          domain.locale,
          domain.name,
          bytes(domain.max_quota_per_alias),
          bytes(maxQuota)
        )
      );

    const hasValidPlan = users.some((user) => {
      if (domain.plan === 'team' && user.plan === 'team') {
        return true;
      }

      if (
        domain.plan === 'enhanced_protection' &&
        ['enhanced_protection', 'team'].includes(user.plan)
      ) {
        return true;
      }

      return false;
    });

    // If it is a restricted domain then ensure has paid plan
    // and ensure every user has a restricted extension (no personal emails allowed)
    if (isRestricted) {
      const badUserEmails = [];
      for (const user of users) {
        if (
          config.restrictedDomains.every(
            (ext) => !user.email.endsWith(`.${ext}`)
          )
        ) {
          badUserEmails.push(user.email);
        }
      }

      if (badUserEmails.length > 0) {
        logger.debug(
          new Error(
            `Restricted domain had personal emails: ${domain.name} (${domain.id})`
          ),
          { domain, badUserEmails }
        );
      }

      // If the domain is not on a paid plan then it's not valid
      if (domain.plan === 'free') {
        throw Boom.paymentRequired(
          i18n.translateError(
            'RESTRICTED_PLAN_UPGRADE_REQUIRED',
            domain.locale,
            domain.name,
            `/${domain.locale}/my-account/domains/${punycode.toASCII(
              domain.name
            )}/billing?plan=enhanced_protection`
          )
        );
      }
    }

    if (domain.plan === 'free') {
      if (!isGood) {
        throw Boom.paymentRequired(
          i18n.translateError(
            'MALICIOUS_DOMAIN_PLAN_UPGRADE_REQUIRED',
            domain.locale,
            domain.name,
            `/${domain.locale}/my-account/domains/${punycode.toASCII(
              domain.name
            )}/billing?plan=enhanced_protection`
          )
        );
      }

      // If the domain contained any of these words then require paid upgrade
      // - mail
      // - disposable
      // - inbox
      if (isDisposable) {
        throw Boom.paymentRequired(
          i18n.translateError(
            'RESERVED_KEYWORD_DOMAIN_PLAN_UPGRADE_REQUIRED',
            domain.locale,
            domain.name,
            `/${domain.locale}/my-account/domains/${punycode.toASCII(
              domain.name
            )}/billing?plan=enhanced_protection`
          )
        );
      }
    }

    if (!hasValidPlan && domain.plan !== 'free') {
      throw Boom.paymentRequired(
        i18n.translateError(
          'DOMAIN_PLAN_UPGRADE_REQUIRED',
          domain.locale,
          domain.name,
          i18n.translate(domain.plan.toUpperCase(), domain.locale),
          `/${domain.locale}/my-account/domains/${punycode.toASCII(
            domain.name
          )}/billing?plan=${domain.plan}`
        )
      );
    }

    next();
  } catch (err) {
    next(err);
  }
});

Domains.pre('validate', function (next) {
  const domain = this;

  // Backfill `expires_at` on any invite missing it.
  //
  // Invites created before `expires_at` became a required field have no
  // value for it. Because saving a domain re-validates the ENTIRE `invites`
  // array, a single legacy invite would otherwise throw "Expires at is
  // required" and block adding OR removing any invite (see the create-invite
  // and remove-invite controllers). We default to created_at + 7d to match
  // the TTL used when invites are created (see create-invite controller).
  if (Array.isArray(domain.invites)) {
    for (const invite of domain.invites) {
      if (invite && !invite.expires_at)
        invite.expires_at = new Date(
          (invite.created_at
            ? new Date(invite.created_at).getTime()
            : Date.now()) + ms('7d')
        );
    }
  }

  next();
});

Domains.pre('validate', function (next) {
  const domain = this;
  // Domain must be on a paid plan in order to require verification
  if (domain.plan === 'free' && domain.has_recipient_verification) {
    return next(
      Boom.badRequest(
        i18n.translateError(
          'PAID_PLAN_REQUIRED_FOR_RECIPIENT_VERIFICATION',
          domain.locale
        )
      )
    );
  }

  next();
});

Domains.pre('validate', function (next) {
  const domain = this;

  // Boolean helper for fast querying against an indexed boolean
  domain.is_smtp_suspended = _.isDate(domain.smtp_suspended_sent_at);

  // We return early here in case the boolean was set to false
  // and we want to preserve what the user had already set for templates
  // (e.g. as a backup in case they ever restore it or we turn it back on)
  if (!domain.has_custom_verification) {
    return next();
  }

  // If template was empty for html then assume it's not set
  if (!isSANB(domain.custom_verification.html)) {
    domain.custom_verification.html = '';
    domain.custom_verification.text = '';
    return next();
  }

  // Strip subject of all tags
  domain.custom_verification.subject = striptags(
    domain.custom_verification.subject
  );

  if (!isSANB(domain.custom_verification.subject)) {
    domain.custom_verification.subject = '';
  }

  // TODO: clean up the HTML
  if (!isSANB(domain.custom_verification.html)) {
    domain.custom_verification.html = '';
    domain.custom_verification.text = '';
    return next();
  }

  // Ensure that the HTML has at least one occurrence
  // of the `VERIFICATION_LINK` variable
  // (even though we interpolate all of them)
  if (!domain.custom_verification.html.includes('VERIFICATION_LINK')) {
    return next(
      Boom.badRequest(
        i18n.translateError('MISSING_VERIFICATION_LINK', domain.locale)
      )
    );
  }

  // Auto-generate text portion if blank (or if it is of a previous HTML)
  if (
    isSANB(domain.custom_verification.text) &&
    (domain.isModified('custom_verification.text') ||
      !domain.isModified('custom_verification.html'))
  ) {
    domain.custom_verification.text = striptags(
      domain.custom_verification.text
    );
  } else {
    domain.custom_verification.text = convert(domain.custom_verification.html, {
      selectors: [{ selector: 'img', format: 'skip' }]
    });
  }

  // Ensure that text has at least one occurrence
  // of the `VERIFICATION_LINK` variable
  // (even though we interpolate all of them)
  if (!domain.custom_verification.text.includes('VERIFICATION_LINK')) {
    return next(
      Boom.badRequest(
        i18n.translateError('MISSING_VERIFICATION_LINK', domain.locale)
      )
    );
  }

  next();
});

//
// A domain cannot be on a user's account twice: `validate-domain` only checks
// the domains the user had when the request started, so requests in flight at
// once (e.g. a form sent again while the WHOIS lookup is slow) and the other
// ways a domain is added could each create it. Of the domains of this name
// that share a member, the one saved first is kept and this one is removed.
//
// (The first saved, not the oldest: a document's id is made before its
//  lookups, and the ids of two processes are in no order, so the oldest may be
//  saved after another that found none and was kept. Each member's domain of
//  a name is therefore claimed from just before it is saved until this is
//  done, see `claimNewDomain`: no other is saved meanwhile, and any found
//  here was saved before. Without the claim, e.g. without Redis, the oldest
//  is kept, as before.)
//
Domains.post('save', async function (domain) {
  if (!domain._isNew) return;
  try {
    const users = getMemberUsers(domain);
    if (users.length === 0) return;
    const other = await domain.constructor
      .findOne({
        name: domain.name,
        'members.user': { $in: users },
        ...(domainClaims.has(domain) ? { _id: { $ne: domain._id } } : {})
      })
      .sort({ _id: 1 })
      .select('_id')
      .lean()
      .exec();
    if (!other || other._id.equals(domain._id)) return;
    await domain.constructor.deleteOne({ _id: domain._id });
    throw Boom.badRequest(
      i18n.translateError('DOMAIN_ALREADY_EXISTS', domain.locale)
    );
  } finally {
    await releaseNewDomain(domain);
  }
});

// (a domain that could not be saved gives up its claim)
Domains.post('save', function (err, domain, next) {
  releaseNewDomain(domain).then(
    () => next(),
    () => next()
  );
});

//
// If the domain isNew and it's one of the ubuntu domains
// then prevent creating it if one already exists
// and instead, throw an error that informs the user to
// sign in with their Ubuntu SSO account
//
Domains.pre('save', async function (next) {
  if (!this.isNew) return next();

  if (!Object.keys(config.ubuntuTeamMapping).includes(this.name)) return next();

  // lookup the domain to see if it exists
  const exists = await this.constructor.exists({
    name: this.name,
    plan: 'team',
    has_txt_record: true
  });

  if (exists)
    throw Boom.badRequest(
      i18n.translateError(
        'UBUNTU_LOGIN_REQUIRED',
        this.locale,
        `${config.urls.web}/ubuntu`
      )
    );

  next();
});

//
// Prevent `bounce_webhook` from being localhost or private IP
//
// NOTE: this similar logic is also in MX server to prevent local-like webhooks in MX
//
Domains.pre('save', async function (next) {
  if (!isSANB(this.bounce_webhook)) return next();
  if (config.env === 'test' && this.bounce_webhook.endsWith('?test=true'))
    return next();
  try {
    // Block requests to private/internal hosts (SSRF prevention)
    // Uses async DNS resolution to prevent DNS rebinding attacks
    const parsedUrl = new URL(
      this.bounce_webhook
        .replace('HTTP://', 'http://')
        .replace('HTTPS://', 'https://')
    );
    if (await isPrivateHostResolved(parsedUrl.hostname, this.resolver))
      throw Boom.badRequest(
        i18n.translateError('INVALID_LOCALHOST_URL', this.locale)
      );

    next();
  } catch (err) {
    next(err);
  }
});

// Validate and convert to lowercase restricted alias names
Domains.pre('save', function (next) {
  if (
    !Array.isArray(this.restricted_alias_names) ||
    this.restricted_alias_names.length === 0
  )
    return next();

  // make compact / unique / lowercased
  this.restricted_alias_names = _.compact(
    _.uniq(this.restricted_alias_names.map((name) => name.toLowerCase()))
  );

  // validate they're actual alias usernames
  for (const name of this.restricted_alias_names) {
    if (!quotedEmailUserUtf8.test(name))
      return next(
        Boom.badRequest(
          i18n.translateError('INVALID_LOCAL_PART', this.locale, name)
        )
      );
  }

  next();
});

// Prevent members from existing on domains after plan changes
Domains.pre('save', function (next) {
  if (this.plan === 'team') {
    return next();
  }

  if (this.members.length === 1) {
    return next();
  }

  return next(
    Boom.badRequest(
      i18n.translateError('REMOVE_MEMBERS_BEFORE_PLAN_CHANGE', this.locale)
    )
  );
});

Domains.pre('save', async function (next) {
  try {
    const domain = this;

    // Helper virtual to skip verification results
    // (e.g. when onboarding a user that's just visiting the API/FAQ page)
    // (or if we already performed the verification results lookup)
    if (domain.skip_verification) {
      return next();
    }

    // If (!domain.resolver) {
    //   logger.fatal(new Error('Resolver not passed'));
    //   return next();
    // }

    const { ns, txt, mx, errors } = await getVerificationResults(
      domain,
      domain.resolver
    );

    //
    // run a save on the domain name
    // (as long as `errors` does not have a temporary DNS error)
    //
    const hasDNSError =
      Array.isArray(errors) &&
      errors.some(
        (error) =>
          (error.code && DNS_RETRY_CODES.has(error.code)) ||
          isTimeoutError(error) ||
          isTemporaryDnsError(error)
      );

    if (!hasDNSError) {
      // Reset missing txt so we alert users if they are missing a TXT in future again
      if (
        !domain.has_txt_record &&
        txt &&
        _.isDate(domain.missing_txt_sent_at)
      ) {
        domain.missing_txt_sent_at = undefined;
      }

      // Reset multiple exchanges error so we alert users if they have multiple MX in the future
      if (
        !domain.has_mx_record &&
        mx &&
        _.isDate(domain.multiple_exchanges_sent_at)
      ) {
        domain.multiple_exchanges_sent_at = undefined;
      }

      domain.has_txt_record = txt;
      domain.has_mx_record = mx;
      if (ns) {
        domain.ns = ns;
      }
    }

    // Store when we last checked it
    domain.last_checked_at = new Date();

    next();
  } catch (err) {
    next(err);
  }
});

// TODO: move this into an automated job and also on alias save
Domains.pre('save', async function (next) {
  if (this.is_catchall_regex_disabled) return next();

  try {
    if (typeof conn?.models?.Aliases?.aggregate !== 'function')
      throw new TypeError('Aliases model is not ready');

    const count = await conn.models.Aliases.countDocuments({
      domain: this._id
    });

    if (count >= 10000 || this.is_global) {
      this.is_catchall_regex_disabled = true;
      return next();
    }

    const arr = await conn.models.Aliases.aggregate([
      { $match: { domain: this._id } },
      { $group: { _id: '$name' } }
    ])
      .allowDiskUse(true)
      .exec();

    let hasCatchall = false;
    let hasRegex = false;

    for (const v of arr) {
      if (hasCatchall && hasRegex) break;
      if (v._id === '*') hasCatchall = true;
      else if (v._id.startsWith('/')) hasRegex = true;
    }

    this.has_catchall = hasCatchall;
    this.has_regex = hasRegex;
  } catch (err) {
    logger.fatal(err);
  }

  next();
});

// if `ignore_mx_check` is true then set `has_mx_record` to `true`
Domains.pre('save', function (next) {
  if (this.ignore_mx_check === true) this.has_mx_record = true;
  next();
});

//
// Track domain setting changes for audit log
// Changes are batched and sent to domain admins periodically
//
Domains.post('init', (doc) => {
  // Store original values for change detection
  for (const field of config.domainUpdateFields) {
    const value = doc[field];
    // Deep clone arrays to detect changes properly, and snapshot nested
    // objects (e.g. custom_verification) as plain values; keeping the live
    // object would mean later edits also mutate the "previous" value
    doc[`__${field}`] = Array.isArray(value)
      ? [...value]
      : value && typeof value === 'object' && !(value instanceof Date)
      ? normalizeAuditValue(value)
      : value;
  }
});

Domains.pre('save', function (next) {
  // Skip if domain is new (no previous values to compare)
  if (this.isNew) return next();

  // Build set of redacted field names for quick lookup
  const redactedFieldNames = new Set(config.domainUpdateRedactedFields);

  // Track changes for each monitored field
  for (const field of config.domainUpdateFields) {
    const previousValue = this[`__${field}`];
    const currentValue = this[field];

    // Check if value has changed
    let hasChanged = false;
    if (Array.isArray(currentValue) && Array.isArray(previousValue)) {
      // Compare arrays by converting to sorted JSON strings
      hasChanged =
        JSON.stringify([...currentValue].sort()) !==
        JSON.stringify([...previousValue].sort());
    } else {
      // Compare by value; nested paths (e.g. custom_verification) and
      // ObjectIds are new objects on every read, so `!==` always differed
      hasChanged = !isSameAuditValue(previousValue, currentValue);
    }

    if (hasChanged) {
      const isRedacted = redactedFieldNames.has(field);

      // Initialize domain_updates array if needed
      if (!Array.isArray(this.domain_updates)) {
        this.domain_updates = [];
      }

      // Build update entry with audit metadata
      // Metadata is set via domain.__audit_metadata before save
      const updateEntry = {
        fieldName: field,
        current: isRedacted ? '[REDACTED]' : currentValue,
        previous: isRedacted ? '[REDACTED]' : previousValue,
        redacted: isRedacted,
        changedAt: new Date()
      };

      // Add audit metadata if available
      if (this.__audit_metadata) {
        //
        // If this is an admin-initiated change, mark it as such
        // and do NOT expose admin user details (email, IP, user-agent)
        // to protect admin privacy from end users
        //
        if (this.__audit_metadata.isAdmin) {
          updateEntry.isAdmin = true;
          // Store admin user ID for internal reference but don't expose email/IP/UA
          if (this.__audit_metadata.user) {
            updateEntry.changedBy =
              this.__audit_metadata.user._id || this.__audit_metadata.user;
          }
          // Do NOT set changedByEmail, ip, or userAgent for admin changes
        } else if (this.__audit_metadata.isSystem) {
          //
          // System-initiated changes (auto-approval, background jobs, etc.)
          // Mark as system change without exposing any user details
          //
          updateEntry.isSystem = true;
        } else {
          // Regular user-initiated change - include full audit trail
          if (this.__audit_metadata.user) {
            updateEntry.changedBy =
              this.__audit_metadata.user._id || this.__audit_metadata.user;
            updateEntry.changedByEmail =
              this.__audit_metadata.user.email || this.__audit_metadata.email;
          }

          if (this.__audit_metadata.ip) {
            updateEntry.ip = this.__audit_metadata.ip;
          }

          if (this.__audit_metadata.userAgent) {
            updateEntry.userAgent = this.__audit_metadata.userAgent;
          }
        }
      }

      this.domain_updates.push(updateEntry);
      this.has_pending_domain_updates = true;

      // Update stored value to prevent duplicate detection
      this[`__${field}`] = Array.isArray(currentValue)
        ? [...currentValue]
        : currentValue &&
          typeof currentValue === 'object' &&
          !(currentValue instanceof Date)
        ? normalizeAuditValue(currentValue)
        : currentValue;
    }
  }

  next();
});

//
// Track whether the document is new so the post-save hook can detect
// newly created domains (after save, `isNew` is always false).
//
Domains.pre('save', function (next) {
  this._isNew = this.isNew;
  next();
});

// (the last step before a new domain is saved, see the hook that removes one
//  already on an account)
Domains.pre('save', async function () {
  if (this.isNew) await claimNewDomain(this);
});

//
// Post-save hook: when a new domain is created, run Cloudflare Family
// DNS + content categorisation in the background.  If the domain is
// flagged, an email is sent to support@ for manual review instead of
// automatically banning users.  Protected users (admins, KYC-verified,
// accounts older than 3 months) are still reported separately.
//
// This mirrors the logic in `jobs/check-domains-cloudflare-family.js`
// via the shared `helpers/check-domain-and-act.js` helper.
//
Domains.post('save', (doc, next) => {
  //
  // Only run for newly created domains and skip in test environment
  //
  if (!doc._isNew || config.env === 'test') return next();

  //
  // Fire-and-forget: run the categorisation check in the background
  // so it never blocks or interferes with the domain save flow.
  // The entire async operation is wrapped in a try/catch so that
  // errors are logged but never propagate.
  //

  // (held as pending until its check ends: see `domain-check-verdict`)
  setDomainCheckPending(getDomainClient(), doc._id).catch((err) =>
    logger.warn(err)
  );

  Promise.resolve()
    .then(async () => {
      const domainDoc = {
        _id: doc._id,
        name: doc.name,
        members: doc.members || []
      };

      const ctx = {
        bannedResults: [],
        reviewResults: [],
        skippedResults: [],
        dryRun: false
      };

      await checkDomainAndAct(domainDoc, ctx, {
        client: getDomainClient(),
        ...getDomainCheckResolvers(),
        resolver: doc.resolver || getDomainCheckResolvers().resolver,
        logger,
        Users: conn.models.Users,
        Aliases: conn.models.Aliases
      });

      //
      // If anything was flagged, send an admin alert email
      //
      // (not for what is listed in the digest only: a Cloudflare adult
      //  block the page does not bear out, or possible phishing)
      //
      ctx.reviewResults = ctx.reviewResults.filter((r) => !r.digestOnly);
      const totalFlagged =
        ctx.bannedResults.length +
        ctx.reviewResults.length +
        ctx.skippedResults.length;

      if (totalFlagged > 0) {
        const parts = [];
        if (ctx.bannedResults.length > 0)
          parts.push(`${ctx.bannedResults.length} flagged for review`);
        if (ctx.skippedResults.length > 0)
          parts.push(`${ctx.skippedResults.length} protected (skipped)`);
        if (ctx.reviewResults.length > 0)
          parts.push(`${ctx.reviewResults.length} for review`);

        const summary = parts.join(', ');
        const subject = `[Review Required] New domain created: ${doc.name} – ${summary}`;

        //
        // Build a simple HTML summary for the alert email
        // (escaped, as in the review alert: the alert template renders it
        //  as HTML, and a user's email address can hold markup)
        //
        const esc = (value) => _.escape(String(value));
        const lines = [
          `<p>Domain <strong>${esc(
            doc.name
          )}</strong> was just created and flagged by Cloudflare Family DNS &amp; content categorisation.</p>`,
          `<p><a href="${esc(
            getCloudflareRadarFeedbackUrl(doc.name)
          )}" target="_blank" rel="noopener noreferrer">Submit a Cloudflare Radar classification change request for ${esc(
            doc.name
          )}</a>.</p>`
        ];

        for (const r of ctx.bannedResults) {
          lines.push(
            `<p><strong>Flagged for Review</strong> – categories: ${esc(
              r.categories.join(', ')
            )}` +
              ` | users to review: ${esc(
                r.bannedEmails.join(', ') || 'none'
              )}` +
              ` | aliases: ${esc(r.aliasCount)}</p>`
          );
        }

        for (const r of ctx.skippedResults) {
          lines.push(
            `<p><strong>Protected user skipped</strong> – ${esc(
              r.user.email
            )}` +
              ` | categories: ${esc(r.categories.join(', '))}` +
              ` | reasons: ${esc(r.exclusionReasons.join('; '))}</p>`
          );
        }

        for (const r of ctx.reviewResults) {
          lines.push(
            `<p><strong>Review</strong> – categories: ${esc(
              r.categories.join(', ')
            )}` +
              ` | members: ${esc(r.memberCount)}` +
              ` | aliases: ${esc(r.aliasCount)}</p>`
          );
        }

        await emailHelper({
          template: 'alert',
          message: {
            to: config.securityEmail,
            subject
          },
          locals: {
            message: lines.join('\n')
          }
        });

        logger.info(`Post-create domain check: ${doc.name} – ${summary}`);
      }
    })
    .catch((err) => {
      //
      // Never let the categorisation check block or fail the save.
      // Log the error and move on.
      //
      logger.error(
        `Post-create domain categorisation check failed for ${doc.name}:`,
        err
      );
    });

  // Return immediately — do not wait for the background check
  next();
});

Domains.plugin(mongooseCommonPlugin, {
  object: 'domain',
  omitExtraFields: [
    // (when its Mail Server Tunnel alerts were sent, see
    // `helpers/check-tunnel-alerts.js`)
    'tunnel_issue_at',
    'tunnel_issue_state',
    'tunnel_alert_sent_at',
    'alias_count',
    'is_global',
    'is_api',
    'onboard_email_sent_at',
    'verified_email_sent_at',
    'smtp_last_checked_at',
    'smtp_daily_counts',
    'smtp_daily_counts_at',
    // 'smtp_verified_at',
    // 'smtp_suspended_sent_at',
    // 'is_smtp_suspended',
    'last_checked_at',
    'email_suspended_sent_at',
    'missing_txt_sent_at',
    'multiple_exchanges_sent_at',
    'ns',
    'dkim_modulus_length',
    'dkim_key_selector',
    'dkim_private_key',
    'dkim_public_key',
    'return_path',
    'missing_smtp_sent_at',
    // 'has_dkim_record',
    // 'has_return_path_record',
    // 'has_dmarc_record',
    'smtp_emails_blocked',
    'tokens',
    'webhook_key',
    's3_access_key_id',
    's3_secret_access_key'
  ],
  mongooseHidden: {
    virtuals: {
      resolver: 'hide'
    }
  },
  defaultLocale: i18n.config.defaultLocale
});

async function getNSRecords(domain, resolver) {
  let ns = false;
  const errors = [];
  try {
    let records = await resolver.resolveNs(domain.name, {
      purgeCache: true
    });
    if (Array.isArray(records) && records.length > 0) {
      // Filter records for IP and FQDN only values
      records = records.filter(
        (record) => (isSANB(record) && isIP(record)) || isFQDN(record)
      );
      // Only set `ns` if we have at least one record
      if (records.length > 1) {
        ns = records;
      }
    }
  } catch (err) {
    try {
      const rootDomain = parseRootDomain(domain.name);
      if (rootDomain === domain.name) {
        // logger.debug(err);
        if (err.code === 'ENOTFOUND') {
          const error = Boom.badRequest(
            i18n.translateError('ENOTFOUND', domain.locale)
          );
          error.code = err.code;
          errors.push(error);
        } else if (err.code === 'ENODATA') {
          const error = Boom.badRequest(
            i18n.translateError('MISSING_DNS_NS', domain.locale)
          );
          error.code = err.code;
          errors.push(error);
        } else if (err.code && DNS_RETRY_CODES.has(err.code)) {
          const error = Boom.badRequest(
            i18n.translateError('DNS_RETRY', domain.locale, err.code)
          );
          error.code = err.code;
          errors.push(error);
        } else {
          errors.push(err);
        }
      } else if (err.code === 'ENOTFOUND' || err.code === 'ENODATA') {
        //
        // NOTE: we only want to do this if ENOTFOUND or ENODATA
        //
        // perform lookup on root domain and use those values instead
        //
        let records = await resolver.resolveNs(rootDomain, {
          purgeCache: true
        });
        if (Array.isArray(records) && records.length > 0) {
          // Filter records for IP and FQDN only values
          records = records.filter(
            (record) => (isSANB(record) && isIP(record)) || isFQDN(record)
          );
          // Only set `ns` if we have at least one record
          if (records.length > 1) {
            ns = records;
          }
        }
      }
    } catch (err) {
      // logger.debug(err);
      if (err.code === 'ENOTFOUND') {
        const error = Boom.badRequest(
          i18n.translateError('ENOTFOUND', domain.locale)
        );
        error.code = err.code;
        errors.push(error);
      } else if (err.code === 'ENODATA') {
        const error = Boom.badRequest(
          i18n.translateError('MISSING_DNS_NS', domain.locale)
        );
        error.code = err.code;
        errors.push(error);
      } else if (err.code && DNS_RETRY_CODES.has(err.code)) {
        const error = Boom.badRequest(
          i18n.translateError('DNS_RETRY', domain.locale, err.code)
        );
        error.code = err.code;
        errors.push(error);
      } else {
        errors.push(err);
      }
    }
  }

  return { ns, errors };
}

async function verifySMTP(domain, resolver, purgeCache = true) {
  const errors = [];
  let ns = false;
  let dkim = false;
  let returnPath = false;
  let dmarc = false;
  let strictDmarc = false;
  let spf = false;
  let autoconfig = false;
  let autodiscover = false;
  let hasLegitimateHosting = false;
  let reputableDNS = false;
  let legitimateA = false;
  let httpResponds = false;

  //
  // attempt to purge Cloudflare cache programmatically
  //
  if (purgeCache) {
    // NOTE: we don't purge ns here since we assume it's already setup
    const records = [
      {
        // Dkim
        domain: `${domain.dkim_key_selector}._domainkey.${domain.name}`,
        type: 'TXT'
      },
      {
        // Return-path
        domain: `${domain.return_path}.${domain.name}`,
        type: 'CNAME'
      },
      {
        // Dmarc
        domain: `_dmarc.${domain.name}`,
        type: 'TXT'
      },
      {
        // SPF
        domain: domain.name,
        type: 'TXT'
      }
    ];

    try {
      await pMap(
        records,
        async (record) => {
          const url = new URL(CLOUDFLARE_PURGE_CACHE_URL);
          url.searchParams.append('domain', record.domain);
          url.searchParams.append('type', record.type);
          const response = await retryRequest(url, {
            method: 'POST',
            headers: {
              Accept: 'application/json',
              'User-Agent': USER_AGENT
            },
            timeout: ms('3s'),
            retries: 1,
            resolver
          });
          // consume body
          if (
            !response?.signal?.aborted &&
            typeof response?.body?.dump === 'function'
          )
            await response.body.dump();
        },
        { concurrency }
      );
      logger.debug('cleared DNS cache for cloudflare', {
        domain,
        records
      });
      // Wait one second for DNS changes to propagate
      await setTimeout(ms('1s'));
    } catch (err) {
      err.domain = domain;
      err.records = records;
      logger.error(err);
    }
  }

  await Promise.all([
    //
    // fetch NS records (same as in `getVerificationResults`)
    //
    (async function () {
      const results = await getNSRecords(domain, resolver);
      ns = results.ns;
      errors.push(...results.errors);
      //
      // check NS records for reputable DNS providers
      //
      if (Array.isArray(ns) && ns.length > 0)
        reputableDNS = hasReputableDNS(ns, domain.name);
    })(),

    //
    // check A records for legitimate hosting (not parking pages)
    //
    (async function () {
      try {
        const aRecords = await resolver.resolve4(domain.name, {
          purgeCache: true
        });
        if (Array.isArray(aRecords) && aRecords.length > 0)
          legitimateA = hasLegitimateHosting(aRecords);
      } catch (err) {
        logger.debug(err);
      }
    })(),

    //
    // check HTTP response (basic availability check)
    //
    (async function () {
      try {
        httpResponds = await respondsToHTTP(domain.name, resolver);
      } catch (err) {
        logger.debug(err);
      }
    })(),

    //
    // fetch dkim record (TXT)
    //
    (async function () {
      try {
        const name = `${domain.dkim_key_selector}._domainkey.${domain.name}`;
        const records = await resolver.resolveTxt(name, { purgeCache: true });

        //
        // a selector must have only one record, since receivers may use any
        // one of them (RFC 6376 section 3.6.2.2), and an old or partial key
        // left next to ours fails signatures for those that pick it
        // <https://github.com/forwardemail/forwardemail.net/issues/316>
        // <https://github.com/forwardemail/forwardemail.net/issues/394>
        //
        if (Array.isArray(records) && records.length > 1) {
          errors.push(
            Boom.badRequest(
              i18n.translateError(
                'MULTIPLE_DKIM_RECORDS',
                domain.locale,
                _.escape(name)
              )
            )
          );
          return;
        }

        const string_ = `v=DKIM1; k=rsa; p=${domain.dkim_public_key.toString(
          'base64'
        )};`.trim();
        for (const record of records) {
          // <https://github.com/forwardemail/forwardemail.net/issues/201>
          const line = record
            .join('')
            .split(';')
            .join('; ')
            // Remove double whitespace
            .replace(/\s\s+/g, ' ')
            .trim(); // Join chunks together
          if (line === string_ || line === string_.slice(0, -1)) {
            dkim = true;
            break;
          }
        }
      } catch (err) {
        logger.debug(err);
        // TODO: isCodeBug needs integrated anywhere resolver is used
        if (err.code && DNS_RETRY_CODES.has(err.code)) {
          const error = Boom.badRequest(
            i18n.translateError('DNS_RETRY', domain.locale, err.code)
          );
          error.code = err.code;
          errors.push(error);
        } else if (err.code !== 'ENOTFOUND') {
          errors.push(err);
        }
      }
    })(),

    //
    // fetch return-path record (CNAME)
    //
    (async function () {
      try {
        const records = await resolver.resolveCname(
          `${domain.return_path}.${domain.name}`,
          { purgeCache: true }
        );
        if (
          Array.isArray(records) &&
          records.includes(
            config.webHost === 'localhost' && config.env === 'development'
              ? 'forwardemail.net'
              : config.webHost
          )
        ) {
          returnPath = true;
        }
      } catch (err) {
        logger.debug(err);
        // TODO: isCodeBug needs integrated anywhere resolver is used
        if (err.code && DNS_RETRY_CODES.has(err.code)) {
          const error = Boom.badRequest(
            i18n.translateError('DNS_RETRY', domain.locale, err.code)
          );
          error.code = err.code;
          errors.push(error);
        } else if (err.code !== 'ENOTFOUND') {
          errors.push(err);
        }
      }
    })(),

    //
    // fetch dmarc record (TXT)
    //
    (async function () {
      try {
        // <https://github.com/postalsys/mailauth#dmarc>
        // <https://github.com/postalsys/mailauth/pull/29>
        // <https://github.com/postalsys/mailauth/issues/27>
        await resolver.resolveTxt(`_dmarc.${domain.name}`, {
          purgeCache: true
        });
        const dmarcRecord = await getDmarcRecord(domain.name, resolver.resolve);
        // {
        //   v: 'DMARC1',
        //   p: 'none',
        //   pct: 100,
        //   rua: 'mailto:foo@bar.com',
        //   sp: 'none',
        //   aspf: 'r',
        //   rr: 'v=DMARC1; p=none; pct=100; rua=mailto:foo@bar.com; sp=none; aspf=r;',
        //   isOrgRecord: false
        // }
        if (
          dmarcRecord &&
          dmarcRecord.v === 'DMARC1' &&
          (typeof dmarcRecord.pct !== 'number' || dmarcRecord.pct === 100)
        ) {
          dmarc = true;
          // track if DMARC has strict p=reject policy
          if (dmarcRecord.p === 'reject') {
            strictDmarc = true;
          }
        }
      } catch (err) {
        logger.debug(err);
        // TODO: isCodeBug needs integrated anywhere resolver is used
        if (err.code && DNS_RETRY_CODES.has(err.code)) {
          const error = Boom.badRequest(
            i18n.translateError('DNS_RETRY', domain.locale, err.code)
          );
          error.code = err.code;
          errors.push(error);
        } else if (err.code !== 'ENOTFOUND') {
          errors.push(err);
        }
      }
    })(),

    //
    // fetch spf record (TXT)
    //
    (async function () {
      try {
        const records = await resolver.resolveTxt(domain.name, {
          purgeCache: true
        });
        for (const record of records) {
          const line = record.join('').toLowerCase().trim();
          if (
            line.startsWith('v=spf1') &&
            line.includes('include:spf.forwardemail.net')
          ) {
            spf = true;
            break;
          }
        }
      } catch (err) {
        logger.debug(err);
        if (err.code && DNS_RETRY_CODES.has(err.code)) {
          const error = Boom.badRequest(
            i18n.translateError('DNS_RETRY', domain.locale, err.code)
          );
          error.code = err.code;
          errors.push(error);
        } else if (err.code !== 'ENOTFOUND') {
          errors.push(err);
        }
      }
    })(),
    //
    // fetch autoconfig CNAME record (for Thunderbird autodiscovery)
    //
    (async function () {
      try {
        const records = await resolver.resolveCname(
          `autoconfig.${domain.name}`,
          {
            purgeCache: true
          }
        );
        if (
          Array.isArray(records) &&
          records.some(
            (r) =>
              typeof r === 'string' &&
              r.toLowerCase().includes('autoconfig.forwardemail.net')
          )
        ) {
          autoconfig = true;
        }
      } catch (err) {
        logger.debug(err);
        // ignore DNS errors for optional records
        if (err.code && DNS_RETRY_CODES.has(err.code)) {
          const error = Boom.badRequest(
            i18n.translateError('DNS_RETRY', domain.locale, err.code)
          );
          error.code = err.code;
          errors.push(error);
        }
      }
    })(),
    //
    // fetch autodiscover CNAME record (for Outlook autodiscovery)
    //
    (async function () {
      try {
        const records = await resolver.resolveCname(
          `autodiscover.${domain.name}`,
          {
            purgeCache: true
          }
        );
        if (
          Array.isArray(records) &&
          records.some(
            (r) =>
              typeof r === 'string' &&
              r.toLowerCase().includes('autodiscover.forwardemail.net')
          )
        ) {
          autodiscover = true;
        }
      } catch (err) {
        logger.debug(err);
        // ignore DNS errors for optional records
        if (err.code && DNS_RETRY_CODES.has(err.code)) {
          const error = Boom.badRequest(
            i18n.translateError('DNS_RETRY', domain.locale, err.code)
          );
          error.code = err.code;
          errors.push(error);
        }
      }
    })()
  ]);
  // domain has legitimate hosting if it has reputable DNS AND legitimate A records AND HTTP response
  hasLegitimateHosting = reputableDNS && legitimateA && httpResponds;

  if (!dkim) {
    errors.push(
      Boom.badRequest(
        i18n.translateError('INVALID_DKIM_SIGNATURE', domain.locale)
      )
    );
  }

  if (!returnPath) {
    errors.push(
      Boom.badRequest(i18n.translateError('INVALID_RETURN_PATH', domain.locale))
    );
  }

  if (!dmarc) {
    errors.push(
      Boom.badRequest(
        i18n.translateError('INVALID_DMARC_RESULT', domain.locale)
      )
    );
  }

  if (!dkim || !returnPath || !dmarc) {
    errors.unshift(
      Boom.badRequest(
        i18n.translateError('DNS_CHANGES_TAKE_TIME', domain.locale)
      )
    );
  }

  return {
    ns,
    dkim,
    returnPath,
    dmarc,
    strictDmarc,
    spf,
    autoconfig,
    autodiscover,
    hasLegitimateHosting,
    errors: _.uniqBy(errors, 'message')
  };
}

Domains.statics.verifySMTP = verifySMTP;

async function getVerificationResults(domain, resolver, purgeCache = false) {
  const verificationRecord = `${config.recordPrefix}-site-verification=${domain.verification_record}`;
  const verificationMarkdown = `<span class="markdown-body ml-0 mr-0"><code>${verificationRecord}</code></span>`;
  const isPaidPlan = _.isString(domain.plan) && domain.plan !== 'free';

  //
  // attempt to purge Cloudflare cache programmatically
  //
  if (purgeCache) {
    try {
      await pMap(
        CACHE_TYPES,
        async (type) => {
          const url = new URL(CLOUDFLARE_PURGE_CACHE_URL);
          url.searchParams.append('domain', domain.name);
          url.searchParams.append('type', type);
          const response = await retryRequest(url, {
            method: 'POST',
            headers: {
              Accept: 'application/json',
              'User-Agent': USER_AGENT
            },
            timeout: ms('3s'),
            retries: 1,
            resolver
          });
          // consume body
          if (
            !response?.signal?.aborted &&
            typeof response?.body?.dump === 'function'
          )
            await response.body.dump();
        },
        { concurrency }
      );
      logger.debug('cleared DNS cache for cloudflare', {
        domain,
        types: CACHE_TYPES
      });
      // Wait one second for DNS changes to propagate
      await setTimeout(ms('1s'));
    } catch (err) {
      err.domain = domain;
      logger.error(err);
    }
  }

  const errors = [];

  let ns = false;
  let txt = false;
  let mx = false;
  let hasEncryptedTxtRecord = false;
  let requiresPaidPlan = false;

  await Promise.all([
    //
    // fetch NS records
    // (we store these in order to render helpful animated gifs and videos for user onboarding)
    // (and we also can use these to statistically determine which registrar and DNS providers our users use)
    //
    // NOTE: this first attempts to fetch the domain name (regardless if it was subdomain or root)
    //       but if it was a subdomain and had no NS then it parses the parent
    //
    (async function () {
      const results = await getNSRecords(domain, resolver);
      ns = results.ns;
      errors.push(...results.errors);
    })(),
    //
    // validate TXT records
    //

    (async function () {
      try {
        const result = await getTxtAddresses(
          domain.name,
          domain.locale,
          true,
          resolver
        );

        hasEncryptedTxtRecord = result.hasBase64;

        if (isPaidPlan) {
          if (
            result.forwardingAddresses.length > 0 ||
            result.globalForwardingAddresses.length > 0 ||
            result.ignoredAddresses.length > 0
          ) {
            errors.push(
              Boom.badRequest(
                i18n.translateError(
                  'PAID_PLAN_HAS_UNENCRYPTED_RECORDS',
                  domain.locale,
                  `/my-account/domains/${punycode.toASCII(
                    domain.name
                  )}/aliases`,
                  config.recordPrefix,
                  `/my-account/domains/${punycode.toASCII(domain.name)}`
                )
              )
            );
            txt = true;
          }

          if (result.verifications.length === 0) {
            errors.push(
              Boom.badRequest(
                i18n.translateError(
                  'MISSING_VERIFICATION_RECORD',
                  domain.locale,
                  verificationMarkdown
                )
              )
            );
            txt = false;
          } else if (result.verifications.length > 1) {
            errors.push(
              Boom.badRequest(
                i18n.translateError(
                  'MULTIPLE_VERIFICATION_RECORDS',
                  domain.locale,
                  verificationMarkdown
                )
              )
            );
            txt = false;
          } else if (
            !result.verifications.includes(domain.verification_record)
          ) {
            errors.push(
              Boom.badRequest(
                i18n.translateError(
                  'INCORRECT_VERIFICATION_RECORD',
                  domain.locale,
                  verificationMarkdown
                )
              )
            );
            txt = false;
          } else if (result.errors.length === 0) {
            // (not `errors`, which the NS and MX checks add to meanwhile)
            txt = true;
          }
        } else if (
          !result.hasRegex &&
          !result.hasBase64 &&
          result.forwardingAddresses.length === 0 &&
          result.globalForwardingAddresses.length === 0 &&
          result.ignoredAddresses.length === 0
        ) {
          errors.push(
            Boom.badRequest(
              i18n.translateError('MISSING_DNS_TXT', domain.locale, domain.name)
            )
          );
        } else if (result.errors.length === 0) {
          const { isGood, isDisposable, isRestricted } =
            getDomainNameRestrictions(domain.name);
          if (isRestricted) {
            requiresPaidPlan = true;
            errors.push(
              Boom.paymentRequired(
                i18n.translateError(
                  'RESTRICTED_PLAN_UPGRADE_REQUIRED',
                  domain.locale,
                  domain.name,
                  `/${domain.locale}/my-account/domains/${punycode.toASCII(
                    domain.name
                  )}/billing?plan=enhanced_protection`
                )
              )
            );
          } else if (!isGood) {
            requiresPaidPlan = true;
            errors.push(
              Boom.paymentRequired(
                i18n.translateError(
                  'MALICIOUS_DOMAIN_PLAN_UPGRADE_REQUIRED',
                  domain.locale,
                  domain.name,
                  `/${domain.locale}/my-account/domains/${punycode.toASCII(
                    domain.name
                  )}/billing?plan=enhanced_protection`
                )
              )
            );
          } else if (isDisposable) {
            requiresPaidPlan = true;
            errors.push(
              Boom.paymentRequired(
                i18n.translateError(
                  'RESERVED_KEYWORD_DOMAIN_PLAN_UPGRADE_REQUIRED',
                  domain.locale,
                  domain.name,
                  `/${domain.locale}/my-account/domains/${punycode.toASCII(
                    domain.name
                  )}/billing?plan=enhanced_protection`
                )
              )
            );
          } else {
            txt = true;
          }
        } else {
          errors.push(...result.errors);
        }
      } catch (err) {
        // logger.debug(err);
        if (err.code === 'ENOTFOUND') {
          const error = Boom.badRequest(
            i18n.translateError('ENOTFOUND', domain.locale)
          );
          error.code = err.code;
          errors.push(error);
        } else if (err.code === 'ENODATA') {
          if (isPaidPlan) {
            const error = Boom.badRequest(
              i18n.translateError(
                'MISSING_VERIFICATION_RECORD',
                domain.locale,
                verificationMarkdown
              )
            );
            error.code = err.code;
            errors.push(error);
          } else {
            const error = Boom.badRequest(
              i18n.translateError('MISSING_DNS_TXT', domain.locale, domain.name)
            );
            error.code = err.code;
            errors.push(error);
          }
        } else if (err.code && DNS_RETRY_CODES.has(err.code)) {
          const error = Boom.badRequest(
            i18n.translateError('DNS_RETRY', domain.locale, err.code)
          );
          error.code = err.code;
          errors.push(error);
        } else {
          errors.push(err);
        }
      }
    })(),
    //
    // validate MX records
    //
    (async function () {
      // if `ignore_mx_check` is true then set `has_mx_record` to `true`
      if (domain.ignore_mx_check === true) {
        mx = true;
        return;
      }

      try {
        const results = await resolver.resolveMx(domain.name, {
          purgeCache: true
        });
        const exchanges = results.map((result) =>
          result.exchange.toLowerCase()
        );
        const hasOtherExchanges = exchanges.some(
          (exchange) => !config.exchanges.includes(exchange)
        );
        const hasAllExchanges =
          exchanges.length > 0 &&
          exchanges.every((exchange) => config.exchanges.includes(exchange));
        if (hasOtherExchanges) {
          const error = Boom.badRequest(
            i18n.translateError(
              'MX_HAS_OTHER',
              domain.locale,
              EXCHANGES,
              domain.name
            )
          );
          // (some of the exchanges are ours, and some are not)
          error.has_multiple_exchanges = exchanges.some((exchange) =>
            config.exchanges.includes(exchange)
          );
          errors.push(error);
        } else if (hasAllExchanges) {
          mx = true;
        } else {
          errors.push(
            Boom.badRequest(
              i18n.translateError(
                'MISSING_DNS_MX',
                domain.locale,
                EXCHANGES,
                domain.name
              )
            )
          );
        }
      } catch (err) {
        // Logger.debug(err);
        if (err.code === 'ENOTFOUND') {
          const error = Boom.badRequest(
            i18n.translateError('ENOTFOUND', domain.locale)
          );
          error.code = err.code;
          errors.push(error);
        } else if (err.code === 'ENODATA') {
          const error = Boom.badRequest(
            i18n.translateError(
              'MISSING_DNS_MX',
              domain.locale,
              EXCHANGES,
              domain.name
            )
          );
          error.code = err.code;
          errors.push(error);
        } else if (err.code && DNS_RETRY_CODES.has(err.code)) {
          const error = Boom.badRequest(
            i18n.translateError('DNS_RETRY', domain.locale, err.code)
          );
          error.code = err.code;
          errors.push(error);
        } else {
          errors.push(err);
        }
      }
    })()
  ]);

  if (!requiresPaidPlan) {
    if (!txt || !mx) {
      errors.push(
        Boom.badRequest(i18n.translateError('AUTOMATED_CHECK', domain.locale))
      );
    }

    if (!txt && !mx) {
      errors.push(
        Boom.badRequest(i18n.translateError('NAMESERVER_CHECK', domain.locale))
      );
    }

    if (!txt || !mx) {
      errors.unshift(
        Boom.badRequest(
          i18n.translateError('DNS_CHANGES_TAKE_TIME', domain.locale)
        )
      );
    }
  }

  return {
    ns,
    txt,
    mx,
    hasEncryptedTxtRecord,
    errors: _.uniqBy(errors, 'message')
  };
}

Domains.statics.getVerificationResults = getVerificationResults;

Domains.statics.getNameRestrictions = getDomainNameRestrictions;

//
// One of the Ubuntu team domains (see `config.ubuntuTeamMapping`): only the
// domain that verified its TXT record on the team plan, and never another
// account's domain of the same name (as in helpers/sync-ubuntu-user.js)
//
function isUbuntuTeamDomain(domain) {
  return Boolean(
    domain &&
      domain.plan === 'team' &&
      domain.has_txt_record === true &&
      Object.keys(config.ubuntuTeamMapping).includes(domain.name)
  );
}

Domains.statics.isUbuntuTeamDomain = isUbuntuTeamDomain;

//
// The admins of a domain to email, and their majority locale and timezone.
//
// `user` is the member an email is about (e.g. who generated a password for
// their alias).  On the Ubuntu team domains the email then goes to that member
// only: the team admins are not their members' support contact, and neither
// sees the other's address.
//
async function getToAndMajorityLocaleByDomain(domain, user) {
  if (
    user?.email &&
    isUbuntuTeamDomain(domain) &&
    !domain.members.some(
      (member) =>
        member.group === 'admin' &&
        member.user &&
        String(member.user._id || member.user) === String(user._id || user.id)
    )
  )
    return {
      to: [user.email],
      locale: user[config.lastLocaleField] || i18n.config.defaultLocale,
      timezone: user.timezone || 'UTC'
    };

  // Get all the admins we should send the email to
  let users = await conn.models.Users.find({
    _id: {
      $in: domain.members
        .filter((member) => member.group === 'admin')
        .map((member) =>
          typeof member?.user?._id === 'object' ? member.user._id : member.user
        )
    },
    // [config.userFields.hasVerifiedEmail]: true,
    [config.userFields.isBanned]: false
  })
    .select(
      `email timezone ${config.lastLocaleField} ${config.userFields.hasVerifiedEmail}`
    )
    .lean()
    .exec();

  if (users.length === 0) {
    throw Boom.badRequest('Domain had zero admins');
  }

  users = users.filter((u) => u[config.userFields.hasVerifiedEmail]);

  if (users.length === 0) {
    throw Boom.badRequest(
      i18n.translateError(
        'USER_UNVERIFIED',
        'en',
        `${config.urls.web}${config.verifyRoute}`
      )
    );
  }

  const to = _.uniq(users.map((user) => user.email));

  // <https://stackoverflow.com/a/49731453>
  const locales = users.map((user) => user[config.lastLocaleField]);

  // const locale = _.head(_.chain(locales).countBy().entries().maxBy(_.last));
  const countedLocales = _.countBy(locales);
  const localeEntries = Object.entries(countedLocales);
  const maxLocaleEntry = _.maxBy(localeEntries, (entry) => entry[1]);
  const locale = maxLocaleEntry[0];

  // Determine majority timezone for date formatting in emails
  const timezones = users.map((user) => user.timezone || 'UTC');
  const countedTimezones = _.countBy(timezones);
  const timezoneEntries = Object.entries(countedTimezones);
  const maxTimezoneEntry = _.maxBy(timezoneEntries, (entry) => entry[1]);
  const timezone = maxTimezoneEntry[0];

  return { to, locale, timezone };
}

Domains.statics.getToAndMajorityLocaleByDomain = getToAndMajorityLocaleByDomain;

//
// (one pass from left to right, as in `helpers/get-forwarding-addresses.js`:
// splitting off one entry and recursing on a copy of the rest was quadratic
// in the length of the record and overflowed the stack on a long one)
//
function splitString(string_) {
  const SPLIT_REGEX_FLAG_ENDINGS = ['/gi:', '/ig:', '/g:', '/i:', '/:'];
  // next index of each ending (-1 for none), looked up again only once an
  // entry starts at or past it
  const nextEnding = new Map();
  const entries = [];
  let start = 0;
  for (;;) {
    let lastComma;
    if (string_.startsWith('/', start)) {
      // Find the end of the regex entry by checking all flag endings.
      // We look for the earliest (leftmost) occurrence of any ending, which
      // must close before the next regex entry (",/") if there is one, so
      // that we split at this regex's boundary, not a later regex's ending.
      const boundary = string_.indexOf(',/', start);
      let index = -1;
      for (const ending of SPLIT_REGEX_FLAG_ENDINGS) {
        let pos = nextEnding.get(ending);
        if (pos === undefined || (pos !== -1 && pos <= start)) {
          pos = string_.indexOf(ending, start + 1);
          nextEnding.set(ending, pos);
        }

        if (
          pos !== -1 &&
          (boundary === -1 || pos < boundary) &&
          (index === -1 || pos < index)
        )
          index = pos + ending.length - 1;
      }

      // If no recognized ending found, treat the rest as one entry
      // (this avoids splitting on commas inside the regex pattern)
      lastComma = index === -1 ? -1 : string_.indexOf(',', index);
      if (lastComma === string_.length - 1) {
        entries.push(string_.slice(start, lastComma));
        return entries;
      }
    } else {
      lastComma = string_.indexOf(',', start);
    }

    if (lastComma === -1) {
      entries.push(string_.slice(start));
      return entries;
    }

    entries.push(string_.slice(start, lastComma));
    start = lastComma + 1;
  }
}

// eslint-disable-next-line max-params
async function getTxtAddresses(
  domainName,
  locale,
  allowEmpty = false,
  resolver,
  purgeCache = true
) {
  if (!isFQDN(domainName)) {
    throw Boom.badRequest(i18n.translateError('INVALID_FQDN', locale));
  }

  if (
    typeof resolver !== 'object' ||
    typeof resolver.resolveTxt !== 'function'
  ) {
    throw new TypeError('Resolver missing');
  }

  const records = await resolver.resolveTxt(domainName, { purgeCache });

  // Verification records that contain `forward-email-site-verification=` prefix
  const verifications = [];

  // Dns TXT record must contain `forward-email=` prefix
  const validRecords = [];

  // Add support for multi-line TXT records
  for (let i = 0; i < records.length; i++) {
    records[i] = records[i].join('').trim(); // Join chunks together
    if (records[i].startsWith(config.freePrefix)) {
      validRecords.push(records[i].replace(config.freePrefix, ''));
    } else if (records[i].startsWith(config.paidPrefix)) {
      verifications.push(records[i].replace(config.paidPrefix, ''));
    }
  }

  // Join multi-line TXT records together and replace double w/single commas
  const record = validRecords.join(',').replace(/,+/g, ',').trim();

  const addresses = isSANB(record)
    ? record
        .split({
          [Symbol.split](string_) {
            return splitString(string_);
          }
        })
        // Remove trailing whitespaces from each address listed
        .map((string_) => string_.trim())
    : [];

  if (!allowEmpty && addresses.length === 0) {
    throw Boom.badRequest(
      i18n.translateError('MISSING_DNS_TXT', locale, domainName)
    );
  }

  // Store if we have a forwarding address or not
  const forwardingAddresses = [];

  // Store if we have a global redirect or not
  const globalForwardingAddresses = [];

  // Store if we have ignored addresses or not
  const ignoredAddresses = [];

  // Store errors
  const errors = [];

  //
  // Store if base64 encryption or not (e.g. free plan)
  // https://forwardemail.net/encrypt
  //
  let hasBase64 = false;

  //
  // Store if user has regex
  //
  let hasRegex = false;

  for (const element of addresses) {
    // Convert addresses to lowercase
    const lowerCaseAddress = element.toLowerCase();

    // rudimentary regex support
    if (element.indexOf('/') === 0 && element.lastIndexOf('/') !== 0) {
      hasRegex = true;
    } else if (
      (lowerCaseAddress.includes(':') || lowerCaseAddress.indexOf('!') === 0) &&
      !isURL(element, config.isURLOptions)
    ) {
      // > const str = 'foo:https://foo.com'
      // > str.slice(0, str.indexOf(':'))
      // 'foo'
      // > str.slice(str.indexOf(':') + 1)
      // 'https://foo.com'
      const index = element.indexOf(':');
      const addr =
        index === -1
          ? [element]
          : [element.slice(0, index), element.slice(index + 1)];

      // Addr[0] = hello (username)
      // addr[1] = forwardemail@gmail.com (forwarding email)
      // check if we have a match (and if it is ignored)
      if (_.isString(addr[0]) && addr[0].indexOf('!') === 0) {
        // !foo
        let name = addr[0].slice(1);
        let errorCode = 250;
        if (addr[0].indexOf('!!!') === 0) {
          // !!!foo -> 550
          name = addr[0].slice(3);
          errorCode = 550;
        } else if (addr[0].indexOf('!!') === 0) {
          // !!foo -> 421
          name = addr[0].slice(2);
          errorCode = 421;
        }

        ignoredAddresses.push({
          name,
          recipient: isSANB(addr[1]) ? addr[1] : false,
          error_code_if_disabled: errorCode
        });
        continue;
      }

      if (
        addr.length !== 2 ||
        !_.isString(addr[1]) ||
        (!isFQDN(addr[1]) &&
          !isIP(addr[1]) &&
          !isEmail(addr[1]) &&
          !isURL(addr[1], config.isURLOptions))
      ) {
        errors.push(
          Boom.badRequest(
            // TODO: we may want to replace this with "Invalid Recipients"
            // (the value comes from DNS and the message is shown as HTML)
            `Domain has an invalid "${
              config.recordPrefix
            }" TXT record due to an invalid email address of "${_.escape(
              element
            )}".`
          )
        );
      }

      forwardingAddresses.push({ name: addr[0], recipient: addr[1] });
    } else if (isFQDN(lowerCaseAddress) || isIP(lowerCaseAddress)) {
      // Allow domain alias forwarding
      // (e.. the record is just "b.com" if it's not a valid email)
      globalForwardingAddresses.push(lowerCaseAddress);
    } else if (isEmail(lowerCaseAddress)) {
      globalForwardingAddresses.push(lowerCaseAddress);
    } else if (isURL(element, config.isURLOptions)) {
      globalForwardingAddresses.push(element);
    } else if (isBase64(element)) {
      try {
        decrypt(
          Buffer.from(element, 'base64').toString('utf8'),
          env.TXT_ENCRYPTION_KEY
        );
        hasBase64 = true;
      } catch {
        try {
          decrypt(
            Buffer.from(element, 'base64').toString('hex'),
            env.TXT_ENCRYPTION_KEY
          );
          hasBase64 = true;
        } catch (err) {
          logger.debug(err);
        }
      }
    }
  }

  return {
    hasBase64,
    hasRegex,
    verifications,
    forwardingAddresses,
    globalForwardingAddresses,
    ignoredAddresses,
    errors
  };
}

Domains.statics.getTxtAddresses = getTxtAddresses;

async function ensureUserHasValidPlan(user, locale) {
  // If the user was on the team plan
  // then all of their domains would be valid
  if (user.plan === 'team') {
    return;
  }

  // Get all paid domains this user is an admin of
  // (only an admin's plan counts towards a domain's plan, so another
  // member's plan change never makes a domain invalid, and the link in the
  // error below is to a page only admins can use)
  const domains = await this.find({
    plan: { $in: ['enhanced_protection', 'team'] },
    members: {
      $elemMatch: {
        user: user._id,
        group: 'admin'
      }
    }
  })
    .select('name plan members.user members.group')
    .populate('members.user')
    .lean()
    .exec();

  // If no domains then return early
  if (domains.length === 0) {
    return;
  }

  const errors = [];

  for (const domain of domains) {
    // Determine what plans are required
    const validPlans =
      domain.plan === 'team' ? ['team'] : ['enhanced_protection', 'team'];
    let isValid = false;
    // Track whether an admin on the right plan exists but has expired payment,
    // so we can surface a more descriptive error than "upgrade required".
    let hasExpiredPaymentAdmin = false;

    for (const member of domain.members) {
      // Return early if the member is not an admin (irrelevant)
      if (member.group !== 'admin') {
        continue;
      }

      // If the user did not exist then return early
      if (!member.user || !member.user.id) {
        logger.error(new Error(`Member in ${domain.name} no longer exists.`));
        continue;
      }

      // Use the new/latest plan passed in the `user` argument (as opposed to what exists)
      // (e.g. this method `ensureUserHasValidPlan` is called before saving a user's plan change)
      const memberPlan =
        member.user.id === user.id ? user.plan : member.user.plan;

      if (!validPlans.includes(memberPlan)) {
        continue;
      }

      // Resolve the effective planExpiresAt / subscription IDs for the
      // member being validated.  When the member is the user whose plan
      // is being changed, use the in-memory `user` object so we reflect
      // the new state before it is persisted.
      const memberUser =
        member.user.id === user.id ? { ...member.user, ...user } : member.user;

      const hasActivePayment =
        new Date(memberUser[config.userFields.planExpiresAt]).getTime() >=
          Date.now() ||
        isSANB(memberUser[config.userFields.stripeSubscriptionID]) ||
        isSANB(memberUser[config.userFields.paypalSubscriptionID]) ||
        isWithinGracePeriod(memberUser);

      if (hasActivePayment) {
        isValid = true;
        break;
      }

      // The admin is on the right plan but their payment has lapsed.
      hasExpiredPaymentAdmin = true;
    }

    if (!isValid) {
      if (hasExpiredPaymentAdmin) {
        // Surface a payment-specific error with a direct billing link.
        errors.push(
          i18n.translateError(
            'DOMAIN_ADMIN_PAYMENT_REQUIRED',
            locale,
            _.escape(domain.name),
            `${config.urls.web}/${locale}/my-account/billing`
          )
        );
      } else {
        //
        // the user is changing their own plan to one that this domain
        // cannot use (e.g. Team to Enhanced Protection with a Team domain),
        // so the domain is downgraded to the user's new plan (a link to the
        // domain's current plan was refused as already active)
        //
        errors.push(
          i18n.translateError(
            'DOMAIN_PLAN_DOWNGRADE_REQUIRED',
            locale,
            _.escape(domain.name),
            i18n.translate(domain.plan.toUpperCase(), locale),
            `/${locale}/my-account/domains/${punycode.toASCII(
              domain.name
            )}/billing?plan=${user.plan}`
          )
        );
      }
    }
  }

  if (errors.length === 0) {
    return;
  }

  logger.error('Member did not have valid plan', { errors });

  if (errors.length === 1) {
    throw Boom.badRequest(errors[0].message);
  }

  throw Boom.badRequest(`
    <p class="font-weight-bold text-danger">${i18n.translate(
      'ERRORS_OCCURRED',
      locale
    )}</p>
    <ul class="mb-0 text-left"><li>${errors
      .map((e) => e.message)
      .join('</li><li>')}</li></ul>
  `);
}

Domains.statics.ensureUserHasValidPlan = ensureUserHasValidPlan;

//
// NOTE: in order to save db lookups, you can pass an alias object with `max_quota` property
//       instead of a string for `aliasId` value, so it will re-use an existing alias object
//
async function getMaxQuota(
  _id,
  aliasId,
  locale = i18n.config.defaultLocale,
  { pooled = false, domain: _domain } = {}
) {
  if (typeof conn?.models?.Aliases?.findOne !== 'function')
    throw new TypeError('Aliases model is not ready');

  const [domain, alias] = await Promise.all([
    _domain ||
      this.findById(_id)
        .populate(
          'members.user',
          `_id id plan ${config.userFields.isBanned} ${config.userFields.hasVerifiedEmail} ${config.userFields.maxQuotaPerAlias} ${config.userFields.planExpiresAt} ${config.userFields.stripeSubscriptionID} ${config.userFields.paypalSubscriptionID}`
        )
        .lean()
        .exec(),
    typeof aliasId === 'string'
      ? conn.models.Aliases.findOne({ id: aliasId })
          .select('max_quota')
          .lean()
          .exec()
      : Promise.resolve(
          typeof aliasId === 'object' && aliasId !== null ? aliasId : null
        )
  ]);

  if (!domain)
    throw Boom.badRequest(
      i18n.translateError('DOMAIN_DOES_NOT_EXIST_ANYWHERE', locale)
    );

  // Safeguard to not check storage used for global domains
  if (domain.is_global) {
    throw new TypeError('Global domains not supported for storage');
  }

  // Safeguard for storage to only be used on paid plans
  if (domain.plan === 'free') {
    throw Boom.badRequest(
      i18n.translateError(
        'DOMAIN_PLAN_UPGRADE_REQUIRED',
        locale,
        domain.name,
        i18n.translate('ENHANCED_PROTECTION', locale),
        `${config.urls.web}/${locale}/my-account/domains/${punycode.toASCII(
          domain.name
        )}/billing?plan=enhanced_protection`
      )
    );
  }

  // If we're on non-team plan, then there should only be one member (safeguard)
  if (domain.plan !== 'team' && domain.members.length > 1) {
    throw new TypeError(
      `Domain ${domain.name} (${domain.id}) has more than one member`
    );
  }

  if (aliasId && !alias) {
    const err = Boom.badRequest(
      i18n.translateError('ALIAS_DOES_NOT_EXIST', locale)
    );
    err.isCodeBug = true;
    err._id = _id;
    err.aliasId = aliasId;
    err.alias = alias;
    logger.fatal(err);
    throw err;
  }

  //
  // Filter for valid paying admin members
  // (mirrors the validation in helpers/validate-domain.js):
  // - user object is populated and has a valid ObjectId
  // - user is not banned
  // - user has verified email
  // - user is an admin
  // - user is on a paid plan matching the domain type
  // - user has active payment (plan not expired, or active subscription, or within grace period)
  //
  const validPlans =
    domain.plan === 'team' ? ['team'] : ['team', 'enhanced_protection'];

  const adminMembers = domain.members.filter(
    (member) =>
      _.isObject(member.user) &&
      mongoose.isObjectIdOrHexString(member.user._id) &&
      !member.user[config.userFields.isBanned] &&
      member.user[config.userFields.hasVerifiedEmail] &&
      member.group === 'admin' &&
      validPlans.includes(member.user.plan) &&
      (new Date(member.user[config.userFields.planExpiresAt]).getTime() >=
        Date.now() ||
        isSANB(member.user[config.userFields.stripeSubscriptionID]) ||
        isSANB(member.user[config.userFields.paypalSubscriptionID]) ||
        isWithinGracePeriod(member.user))
  );

  if (adminMembers.length === 0) {
    //
    // Determine whether the domain has admins on the correct plan whose
    // payment has simply lapsed (past due / grace period expired), or
    // whether there genuinely is no qualifying admin at all.  This lets
    // us surface a descriptive billing error instead of the misleading
    // "Domain does not exist" message.
    //
    const hasAdminWithExpiredPayment = domain.members.some(
      (member) =>
        _.isObject(member.user) &&
        mongoose.isObjectIdOrHexString(member.user._id) &&
        !member.user[config.userFields.isBanned] &&
        member.user[config.userFields.hasVerifiedEmail] &&
        member.group === 'admin' &&
        validPlans.includes(member.user.plan)
      // NOTE: intentionally omits the payment/grace-period check so we
      // can detect admins whose plan is correct but payment has expired.
    );

    if (hasAdminWithExpiredPayment) {
      throw Boom.paymentRequired(
        i18n.translateError(
          'DOMAIN_ADMIN_PAYMENT_REQUIRED',
          locale,
          _.escape(domain.name),
          `${config.urls.web}/${locale}/my-account/billing`
        )
      );
    }

    throw Boom.badRequest(
      i18n.translateError('DOMAIN_DOES_NOT_EXIST_ANYWHERE', locale)
    );
  }

  // If we're on non-team plan, then there should only be one admin (safeguard)
  if (domain.plan !== 'team' && adminMembers.length > 1) {
    throw new TypeError(
      `Domain ${domain.name} (${domain.id}) has more than one admin`
    );
  }

  // go through all admins and get the max value
  let max = _.max(
    adminMembers.map((member) =>
      typeof member.user[config.userFields.maxQuotaPerAlias] === 'number'
        ? member.user[config.userFields.maxQuotaPerAlias]
        : config.maxQuotaPerAlias
    )
  );

  // if `pooled` is true, return the admin user's raw maxQuotaPerAlias
  // (the global storage pool size) without applying domain/alias caps.
  // This is needed to compute the effective available space per domain
  // when the global pool is shared across multiple domains.
  if (!pooled) {
    //
    // If the alias has a per-alias override, use it directly
    // (admins can set individual aliases higher than the domain default).
    // Otherwise fall back to the domain-level default cap.
    // Either way the value is still clamped to the plan-level max above.
    //
    if (alias && Number.isFinite(alias.max_quota)) {
      max = Math.min(alias.max_quota, max);
    } else if (
      Number.isFinite(domain.max_quota_per_alias) &&
      domain.max_quota_per_alias < max
    ) {
      max = domain.max_quota_per_alias;
    }
  }

  //
  // NOTE: hard-coded max of 100 GB (safeguard)
  //
  return _.clamp(max, 0, bytes('100GB'));
}

Domains.statics.getMaxQuota = getMaxQuota;

async function sumStorageUsed(domainIds, locale) {
  // Safeguard
  if (domainIds.length === 0) {
    throw Boom.badRequest(
      i18n.translateError('DOMAIN_DOES_NOT_EXIST_ANYWHERE', locale)
    );
  }

  if (typeof conn?.models?.Aliases?.aggregate !== 'function') {
    throw new TypeError('Aliases model is not ready');
  }

  const results = await conn.models.Aliases.aggregate([
    {
      $match: {
        domain: {
          $in: domainIds
        }
      }
    },
    {
      $project: {
        _id: 0,
        storage_used: 1
      }
    },
    {
      $group: {
        _id: null,
        storage_used: {
          $sum: '$storage_used'
        }
      }
    }
  ]);

  // Results [ { _id: '', storage_used: 91360 } ] or []
  if (
    results.length > 1 ||
    (results.length === 1 &&
      (typeof results[0] !== 'object' ||
        typeof results[0].storage_used !== 'number'))
  ) {
    throw Boom.badRequest(
      i18n.translateError('DOMAIN_DOES_NOT_EXIST_ANYWHERE', locale)
    );
  }

  return results.length === 1 ? results[0].storage_used : 0;
}

async function getStorageUsed(
  _id,
  _locale,
  aliasesOnly = false,
  { domain: _domain, pooledStorage } = {}
) {
  //
  // calculate storage used across entire domain and its admin users domains
  // (this is rudimentary storage system and has edge cases)
  // (e.g. multi-accounts when users on team plan edge case)
  //
  const domain =
    _domain ||
    (await this.findById(_id)
      .populate(
        'members.user',
        `_id id plan ${config.userFields.isBanned} ${config.userFields.hasVerifiedEmail} ${config.userFields.planExpiresAt} ${config.userFields.stripeSubscriptionID} ${config.userFields.paypalSubscriptionID}`
      )
      .lean()
      .exec());

  if (!domain) {
    throw Boom.badRequest(
      i18n.translateError(
        'DOMAIN_DOES_NOT_EXIST_ANYWHERE',
        _locale || i18n.config.defaultLocale
      )
    );
  }

  const locale = _locale || domain.locale || i18n.config.defaultLocale;

  // Safeguard to not check storage used for global domains
  if (domain.is_global) {
    throw new TypeError('Global domains not supported for storage');
  }

  // Safeguard for storage to only be used on paid plans
  if (domain.plan === 'free') {
    throw Boom.badRequest(
      i18n.translateError(
        'DOMAIN_PLAN_UPGRADE_REQUIRED',
        locale,
        domain.name,
        i18n.translate('ENHANCED_PROTECTION', locale),
        `${config.urls.web}/${locale}/my-account/domains/${punycode.toASCII(
          domain.name
        )}/billing?plan=enhanced_protection`
      )
    );
  }

  // If we're on non-team plan, then there should only be one member (safeguard)
  if (domain.plan !== 'team' && domain.members.length > 1) {
    throw new TypeError(
      `Domain ${domain.name} (${domain.id}) has more than one member`
    );
  }

  //
  // Filter for valid paying admin members
  // (mirrors the validation in helpers/validate-domain.js)
  //
  const validPlans =
    domain.plan === 'team' ? ['team'] : ['team', 'enhanced_protection'];

  const adminMembers = domain.members.filter(
    (member) =>
      _.isObject(member.user) &&
      mongoose.isObjectIdOrHexString(member.user._id) &&
      !member.user[config.userFields.isBanned] &&
      member.user[config.userFields.hasVerifiedEmail] &&
      member.group === 'admin' &&
      validPlans.includes(member.user.plan) &&
      (new Date(member.user[config.userFields.planExpiresAt]).getTime() >=
        Date.now() ||
        isSANB(member.user[config.userFields.stripeSubscriptionID]) ||
        isSANB(member.user[config.userFields.paypalSubscriptionID]) ||
        isWithinGracePeriod(member.user))
  );

  if (adminMembers.length === 0) {
    //
    // Determine whether the domain has admins on the correct plan whose
    // payment has simply lapsed (past due / grace period expired), or
    // whether there genuinely is no qualifying admin at all.  This lets
    // us surface a descriptive billing error instead of the misleading
    // "Domain does not exist" message.
    //
    const hasAdminWithExpiredPayment = domain.members.some(
      (member) =>
        _.isObject(member.user) &&
        mongoose.isObjectIdOrHexString(member.user._id) &&
        !member.user[config.userFields.isBanned] &&
        member.user[config.userFields.hasVerifiedEmail] &&
        member.group === 'admin' &&
        validPlans.includes(member.user.plan)
      // NOTE: intentionally omits the payment/grace-period check so we
      // can detect admins whose plan is correct but payment has expired.
    );

    if (hasAdminWithExpiredPayment) {
      throw Boom.paymentRequired(
        i18n.translateError(
          'DOMAIN_ADMIN_PAYMENT_REQUIRED',
          locale,
          _.escape(domain.name),
          `${config.urls.web}/${locale}/my-account/billing`
        )
      );
    }

    throw Boom.badRequest(
      i18n.translateError('DOMAIN_DOES_NOT_EXIST_ANYWHERE', locale)
    );
  }

  // If we're on non-team plan, then there should only be one admin (safeguard)
  if (domain.plan !== 'team' && adminMembers.length > 1) {
    throw new TypeError(
      `Domain ${domain.name} (${domain.id}) has more than one admin`
    );
  }

  // NOTE: with an `_id` that is a string this matches no alias (an aggregation
  //       is not cast), so only the MX server, which has the domain's ObjectId,
  //       applies the quota of the whole domain; IMAP, the API and DAV apply
  //       that of the alias alone
  if (aliasesOnly) return sumStorageUsed([_id], locale);

  const adminIds = adminMembers.map((m) => m.user._id);

  const getPooledStorage = async () =>
    sumStorageUsed(
      // Get all domains where $elemMatch is the admin user id and group is admin
      await this.distinct('_id', {
        members: {
          $elemMatch: {
            user: { $in: adminIds },
            group: 'admin'
          }
        }
      }),
      locale
    );

  // the domains of a list with the same admins have the same pool, which is
  // read once for all of them (`pooledStorage` is a Map kept for the list)
  if (!pooledStorage) return getPooledStorage();
  const key = adminIds.map(String).sort().join(',');
  if (!pooledStorage.has(key)) pooledStorage.set(key, getPooledStorage());
  return pooledStorage.get(key);
}

Domains.statics.getStorageUsed = getStorageUsed;

module.exports = conn.model('Domains', Domains);

// setInterval(crawlDisposable, ms('1d'));
// crawlDisposable();
