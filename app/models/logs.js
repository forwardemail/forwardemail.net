/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const dns = require('node:dns');
const os = require('node:os');
const { isIP } = require('node:net');

const ansiHTML = require('ansi-html-community');
const bytes = require('@forwardemail/bytes');
const dayjs = require('dayjs-with-plugins');
const isFQDN = require('is-fqdn');
const isSANB = require('is-string-and-not-blank');
const mongoose = require('mongoose');
const mongooseCommonPlugin = require('mongoose-common-plugin');
const pMap = require('p-map');
const parseErr = require('parse-err');
const revHash = require('rev-hash');
const safeStringify = require('fast-safe-stringify');
const { encode } = require('html-entities');
const splitLines = require('split-lines');
// const twilio = require('twilio');
const { boolean } = require('boolean');
const { compile } = require('html-to-text');

//
// TODO: we need to replace and remove $eq and $exists everywhere
//

// <https://github.com/Automattic/mongoose/issues/5534>
mongoose.Error.messages = require('@ladjs/mongoose-error-messages');

const Users = require('./users');
const Domains = require('./domains');
const Emails = require('./emails');
const _ = require('#helpers/lodash');

const checkSRS = require('#helpers/check-srs');
const config = require('#config');
const emailHelper = require('#helpers/email');
const isEmail = require('#helpers/is-email');
const isRetryableError = require('#helpers/is-retryable-error');
const isTimeoutError = require('#helpers/is-timeout-error');
// const isErrorConstructorName = require('#helpers/is-error-constructor-name');
const logger = require('#helpers/logger');
const parseAddresses = require('#helpers/parse-addresses');
const parseRootDomain = require('#helpers/parse-root-domain');
const parseHostFromDomainOrAddress = require('#helpers/parse-host-from-domain-or-address');
const {
  sanitizeLogPayload,
  getDocByteSize,
  MAX_DOC_BYTES
} = require('#helpers/sanitize-log-payload');

// headers that we store values for
const KEYWORD_HEADERS = new Set([
  'bcc',
  'cc',
  'date',
  'delivered-to',
  'from',
  'message-id',
  'reply-to',
  'return-path',
  'sender',
  'subject',
  'to'
]);

const PREFIX = `${config.recordPrefix}-site-verification=`;
const concurrency = os.cpus().length;

/*
let twilioClient;
if (
  config?.twilio?.accountSid &&
  config?.twilio?.authToken &&
  config?.twilio?.from &&
  config?.twilio?.to
)
  twilioClient = new twilio.Twilio(
    config.twilio.accountSid,
    config.twilio.authToken,
    // <https://github.com/twilio/twilio-node/issues/938>
    { env: {} }
  );
*/

//
// MongoDB supported language mapping with tinyld
// <https://github.com/komodojp/tinyld>
// <https://www.mongodb.com/docs/manual/reference/text-search-languages/#text-search-languages>
//
/*
const LANGUAGES = {
  dan: 'danish',
  nld: 'dutch',
  eng: 'english',
  fin: 'finnish',
  fra: 'french',
  deu: 'german',
  hun: 'hungarian',
  ita: 'italian',
  nob: 'norwegian',
  por: 'portuguese',
  ron: 'romanian',
  rus: 'russian',
  esa: 'spanish',
  swe: 'swedish',
  tur: 'turkish'
};
*/

//
// NOTE: if you update this, then also update `helpers/logger.js` similar usage
//
const IGNORED_CONTENT_TYPES = [
  'application/javascript; charset=utf-8',
  'application/manifest+json',
  'font',
  'image',
  'text/css'
];

const DNS_ERROR_CODES = new Set([
  dns.CANCELLED,
  dns.CONNREFUSED,
  dns.TIMEOUT,
  dns.BADRESP
]);

const MAX_BYTES = bytes('1MB');

//
// html to text for `text_message` (compiled once: `convert` compiles its
// options again on every call, which takes far longer than the conversion)
//
const convert = compile({
  wordwrap: false,
  selectors: [
    { selector: 'img', format: 'skip' },
    { selector: 'ul', options: { itemPrefix: ' ' } },
    {
      selector: 'a',
      options: { baseUrl: config.urls.web, linkBrackets: false }
    }
  ]
});

// <https://www.mongodb.com/community/forums/t/is-in-operator-able-to-use-index/150459>
const Logs = new mongoose.Schema({
  bounce_category: {
    // (indexed below, first in compound indexes)
    type: String,
    trim: true,
    lowercase: true,
    default: 'none'
  },
  hash: {
    type: String,
    index: true,
    required: true,
    unique: true
  },
  user: {
    // (indexed below with options; a plain index here would take its name)
    type: mongoose.Schema.ObjectId,
    ref: Users
  },
  domains: [
    {
      type: mongoose.Schema.ObjectId,
      ref: Domains
    }
  ],
  // <https://www.mongodb.com/community/forums/t/what-is-the-most-performant-way-to-check-an-array-field-is-not-empty/217392/3>
  is_empty_domains: {
    type: Boolean,
    index: true,
    default: true
  },
  email: {
    type: mongoose.Schema.ObjectId,
    ref: Emails
  },
  //
  // recipient hosts that inherited their root domain's forwarding (wildcard
  // subdomain forwarding) and linked this log to that root domain in `domains`
  // (so only the root domain's admins see those recipients, see `parseLog`)
  //
  inherited_hosts: {
    type: [String],
    default: undefined
  },
  domains_checked_at: Date,
  err: mongoose.Schema.Types.Mixed,
  // parsed "Date" header
  date: {
    type: Date,
    index: true
  },
  // parsed "Subject" header
  subject: {
    type: String,
    index: true
  },
  keywords: [
    {
      type: String,
      trim: true
    }
  ],
  text_message: {
    type: String,
    index: true
  },
  message: {
    type: String,
    required: true,
    index: true
  },
  meta: mongoose.Schema.Types.Mixed,
  //
  // NOTE: `mongoose-common-plugin` will automatically set `timestamps` for us
  // <https://github.com/Automattic/mongoose/blob/b2af0fe4a74aa39eaf3088447b4bb8feeab49342/test/timestamps.test.js#L123-L137>
  //
  created_at: {
    type: Date,
    expires: config.logRetention,
    index: true
  },
  is_restricted: {
    // (indexed below, first in a compound index)
    type: Boolean,
    default: true
  },
  is_dmarc_report: {
    type: Boolean,
    default: false,
    index: true
  }
});

// Shared tangerine resolver
Logs.virtual('resolver')
  .get(function () {
    return this.__resolver;
  })
  .set(function (resolver) {
    this.__resolver = resolver;
  });

Logs.virtual('skip_duplicate_check')
  .get(function () {
    return this.__skip_duplicate_check;
  })
  .set(function (skipDuplicateCheck) {
    this.__skip_duplicate_check = boolean(skipDuplicateCheck);
  });

Logs.plugin(mongooseCommonPlugin, {
  object: 'log',
  locale: false
});

//
// NOTE: MongoDB allows 64 indexes on a collection (with the one on `_id`), so
//       do not add one that another (non-partial) index already starts with
//

// index the domains array
Logs.index({ domains: 1, created_at: 1 });

// index the keywords array
Logs.index({ keywords: 1 });

//
// TODO: use spamscanner v6 for parsing language specific tokens for text index for subject
//       (note that we'd have to feed the search query the search parsed tokens from ctx.query)
//       (but at that point we might want to simply do another hash query lookup by tokens parsed)
//
// multiple text index combined with regex query for accuracy in my account > logs
Logs.index(
  { subject: 'text', text_message: 'text' },
  { default_language: 'english' }
);

// Restore regular index for err.isCodeBug to support $or queries efficiently
Logs.index({ 'err.isCodeBug': 1 });

//
// create sparse (now known as "partial" indices) on common log queries
// <https://www.mongodb.com/docs/manual/core/index-partial/#comparison-with-sparse-indexes>
//
const PARTIAL_INDICES = [
  'email', // conditionally exists if related to a given outbound email
  // 'err.isCodeBug',
  'err.responseCode',
  'meta.is_http', // used for search
  'meta.level',
  'meta.request.id',
  'meta.request.method',
  'meta.request.pathname',
  'meta.request.url',
  'meta.response.headers.content-type',
  'meta.response.headers.x-request-id',
  'meta.response.status_code',
  'meta.user.ip_address',
  'meta.app.hostname',
  'user',
  'domains_checked_at',
  // TODO: most likely need to optimize this in another way besides $exists
  'meta.session.envelope.rcptTo.address',
  'meta.err.responseCode',
  'meta.session.resolvedClientHostname',
  'meta.session.remoteAddress',
  'meta.session.envelope.mailFrom.address',
  'meta.session.originalFromAddress'
  // meta.session.headers
];

// indices for jobs/parse-logs.js
Logs.index({
  is_restricted: 1,
  domains: 1,
  domains_checked_at: 1
});

// indices for my account > logs
Logs.index({ 'meta.app.ip': 1 });
Logs.index({ bounce_category: 1, domains: 1, 'meta.app.hostname': 1 });
Logs.index({ bounce_category: 1, domains: 1, 'meta.app.ip': 1 });
Logs.index({ bounce_category: 1, domains: 1, created_at: 1 }); // admin
// admin > spam (all spam, or that of a connecting client, in a date range)
Logs.index({ bounce_category: 1, created_at: 1 });
Logs.index({
  bounce_category: 1,
  'meta.session.remoteAddress': 1,
  created_at: 1
});
Logs.index({
  bounce_category: 1,
  'meta.session.resolvedClientHostname': 1,
  created_at: 1
});
Logs.index({ bounce_category: 1, domains: 1, created_at: 1, user: 1 }); // non-admin
Logs.index({
  domains: 1,
  created_at: 1,
  'err.responseCode': 1,
  'meta.app.hostname': 1
}); // admin
Logs.index({
  domains: 1,
  user: 1,
  created_at: 1,
  'err.responseCode': 1,
  'meta.app.hostname': 1
}); // non-admin

for (const index of PARTIAL_INDICES) {
  Logs.index(
    { [index]: 1 },
    {
      partialFilterExpression: {
        [index]: { $exists: true }
      }
    }
  );
}

// For non-admin users with common query patterns - optimized for $or queries
Logs.index({
  user: 1,
  domains: 1,
  'err.isCodeBug': 1,
  created_at: 1
});

// For non-admin users with bounce category filtering - optimized for $or queries
Logs.index({
  bounce_category: 1,
  domains: 1,
  user: 1,
  'err.isCodeBug': 1
});

// Additional compound indexes to support common query patterns with $or filtering
// For response code analysis queries
Logs.index({
  'err.responseCode': 1,
  user: 1,
  'err.isCodeBug': 1,
  created_at: -1
});

// For domain-focused queries with date sorting
Logs.index({
  domains: 1,
  user: 1,
  'err.isCodeBug': 1,
  created_at: -1
});

Logs.index({
  domains: 1,
  created_at: 1,
  message: 1,
  bounce_category: 1,
  'err.responseCode': 1,
  'meta.app.hostname': 1
});

//
// indices for admin > jobs page
// these support the job monitoring queries that filter by message type and job metadata
//
Logs.index(
  { message: 1, 'meta.job.name': 1, created_at: -1 },
  {
    partialFilterExpression: {
      'meta.job.name': { $exists: true }
    }
  }
);

Logs.index(
  { message: 1, 'meta.job.breeInstance': 1 },
  {
    partialFilterExpression: {
      'meta.job.breeInstance': { $exists: true }
    }
  }
);

// compound index for job statistics aggregation
Logs.index(
  { message: 1, created_at: -1, 'meta.job.name': 1 },
  {
    partialFilterExpression: {
      'meta.job.name': { $exists: true }
    }
  }
);

// DMARC report indices for efficient querying
// Main index for DMARC reports by domain and date
Logs.index(
  { is_dmarc_report: 1, domains: 1, created_at: -1 },
  {
    partialFilterExpression: {
      is_dmarc_report: true
    }
  }
);

// Index for DMARC report aggregations by user
Logs.index(
  { is_dmarc_report: 1, user: 1, created_at: -1 },
  {
    partialFilterExpression: {
      is_dmarc_report: true
    }
  }
);

// Index for DMARC report aggregations with domain filtering
Logs.index(
  { is_dmarc_report: 1, user: 1, domains: 1, created_at: -1 },
  {
    partialFilterExpression: {
      is_dmarc_report: true
    }
  }
);

// Indexes for my-account logs list sorting by message size and delivery time
Logs.index(
  { 'meta.info.messageSize': 1 },
  {
    partialFilterExpression: {
      'meta.info.messageSize': { $exists: true }
    }
  }
);
Logs.index(
  { 'meta.info.deliveryTime': 1 },
  {
    partialFilterExpression: {
      'meta.info.deliveryTime': { $exists: true }
    }
  }
);

//
// if we're saving a "delivered" message
// then ensure that `resolver` is set
// otherwise we need to throw an error
//
Logs.pre('validate', function (next) {
  if (this.message !== 'delivered' || this.resolver) return next();
  return next(new TypeError('resolver is not set'));
});

//
// before saving a log ensure that `err` and `meta.err` are parsed
// (this helps with server-side log saving, and for client-side we parseErr in advance)
//
Logs.pre('validate', function (next) {
  if (_.isError(this?.err)) this.err = parseErr(this.err);
  if (_.isError(this?.meta?.err)) this.meta.err = parseErr(this.meta.err);
  next();
});

/*
// NOTE: this deletes object references for p-retry
//       we are removing in the interim
// safeguard for sensitive stuff
Logs.pre('save', function (next) {
  // delete err.payload.user.password (safeguard)
  if (this?.err?.payload?.session?.user?.password)
    delete this.err.payload.session.user.password;

  // delete session.user.password (safeguard)
  if (this?.meta?.session?.user?.password)
    delete this.meta.session.user.password;

  next();
});
*/

//
// NOTE: this comes after validate because validation ensures `required: true`
// - before saving ensure that the `message` is converted from html to text
// - before saving ensure that language is set properly based off detected
//   language from the `message` property using the `tinyld` package
//
Logs.pre('save', function (next) {
  try {
    // convert ansi (chalk) colors to html (mainly for HTTP request logging)
    this.text_message = ansiHTML(this.message);
    //
    // TODO: we should conditionally not do this if MX server where
    //       we already are using `striptags()` on the message
    //
    // only do this if on server where `err.message` is not `striptags()`
    // tokenization and search will be more accurate without HTML in messages
    this.text_message = convert(this.text_message);
    // splitLines and join by space
    // (we don't want `\n` in messages since it's irrelevant for search)
    this.text_message = splitLines(this.text_message)
      .map((str) => str.trim())
      .join(' ');
    next();
  } catch (err) {
    next(err);
  }
});

//
// prepare `keywords` array
// which is all session headers
// session resoved hostname
// remote address
// mail from, rcpt to, etc
//

Logs.pre('save', function (next) {
  if (!this.is_restricted) return next();

  const keywords = new Set();
  const { meta } = this;

  if (typeof meta !== 'object') return next();

  if (typeof meta?.session?.headers === 'object') {
    for (const key of Object.keys(meta.session.headers)) {
      const header = key.toLowerCase();
      if (!KEYWORD_HEADERS.has(header) || !isSANB(meta.session.headers[key]))
        continue;

      // parse date accurately
      if (header === 'date') {
        this.date = new Date(meta.session.headers[key]);
        if (Number.isNaN(this.date)) this.date = this.created_at || new Date();
        continue;
      }

      if (header === 'subject') {
        this.subject = meta.session.headers[key];
        continue;
      }

      if (
        meta.session.headers[key].startsWith('<') &&
        meta.session.headers[key].endsWith('>')
      )
        keywords.add(meta.session.headers[key].slice(1, -1));
      else keywords.add(meta.session.headers[key]);

      // <https://github.com/nodemailer/mailparser/blob/ac11f78429cf13da42162e996a05b875030ae1c1/lib/mail-parser.js#L511>
      // (only the addresses are kept, so without the backtracking parser)
      const addresses = parseAddresses(meta.session.headers[key], {
        linear: true
      });
      if (Array.isArray(addresses) && addresses.length > 0) {
        for (const obj of addresses) {
          // if (isSANB(obj.name)) {
          //   keywords.add(obj.name);
          // }

          keywords.add(checkSRS(obj));
        }
      }
    }
  }

  if (Array.isArray(meta?.session?.envelope?.rcptTo)) {
    for (const rcpt of meta.session.envelope.rcptTo) {
      if (isSANB(rcpt?.address) && isEmail(checkSRS(rcpt?.address)))
        keywords.add(checkSRS(rcpt.address));
    }
  }

  if (
    isSANB(meta?.session?.envelope?.mailFrom?.address) &&
    isEmail(checkSRS(meta.session.envelope.mailFrom.address))
  ) {
    keywords.add(checkSRS(meta.session.envelope.mailFrom.address));
  }

  if (isFQDN(meta?.session?.resolvedClientHostname))
    keywords.add(meta.session.resolvedClientHostname);

  if (
    isSANB(meta?.session?.originalFromAddress) &&
    isEmail(checkSRS(meta.session.originalFromAddress))
  )
    keywords.add(checkSRS(meta.session.originalFromAddress));

  if (isSANB(meta?.session?.remoteAddress) && isIP(meta.session.remoteAddress))
    keywords.add(meta.session.remoteAddress);

  //
  // go through all keywords
  // if it was a domain then add the root domain as a keyword
  // if it was an email then add the username, +, domain, and root domain as a keyword
  //
  // eslint-disable-next-line unicorn/no-useless-spread
  for (const keyword of [...keywords]) {
    if (isFQDN(keyword)) {
      keywords.add(parseRootDomain(keyword));
    } else if (isEmail(checkSRS(keyword))) {
      const email = checkSRS(keyword);
      keywords.add(email);
      const [, domain] = email.split('@');
      keywords.add(domain);
      keywords.add(parseRootDomain(domain));
    }
  }

  // go through all keywords and if it was
  // a fqdn or if it was an email then
  // add the rev hashed lowercase versions
  // and for emails add username, domain, and + parts
  //
  // eslint-disable-next-line unicorn/no-useless-spread
  for (const keyword of [...keywords]) {
    if (isFQDN(keyword)) {
      keywords.add(revHash(keyword.toLowerCase()));
      keywords.delete(keyword);
    } else if (isEmail(keyword)) {
      const [username, domain] = keyword.toLowerCase().split('@');
      if (username.includes('+')) {
        const [str] = username.split('+');
        keywords.add(revHash(`${str}@${domain}`));
      } else {
        keywords.add(revHash(keyword.toLowerCase()));
      }

      keywords.delete(keyword);
    } else if (isIP(keyword)) {
      keywords.add(revHash(keyword));
      keywords.delete(keyword);
    } else {
      keywords.delete(keyword);
    }
  }

  this.keywords = _.compact([...keywords]);

  next();
});

Logs.pre('validate', function (next) {
  //
  // ensure the document is not more than MAX_BYTES
  // (prevents someone from sending huge client-side payloads)
  //
  try {
    // if it is a request to POST /v1/emails
    // then we need to delete the body from request
    if (
      this?.meta?.is_http &&
      this?.meta?.request?.pathname === '/v1/emails' &&
      this?.meta?.request?.url === '/v1/emails' &&
      this?.meta?.request?.body
    )
      delete this.meta.request.body;

    const docBytes = getDocByteSize(this);
    if (docBytes > MAX_BYTES) {
      //
      // Attempt to sanitize the payload before rejecting.
      // This gives oversized documents a chance to be trimmed
      // rather than silently dropped.
      //
      const sanitized = sanitizeLogPayload({
        err: this.err,
        message: this.message,
        meta: this.meta
      });
      this.err = sanitized.err;
      this.message = sanitized.message;
      this.meta = sanitized.meta;

      // Re-check after sanitization
      const newBytes = getDocByteSize(this);
      if (newBytes > MAX_BYTES)
        throw new Error('Log byte size exceeds maximum');
    }

    next();
  } catch (err) {
    err.is_duplicate_log = true;
    next(err);
  }
});

//
// we don't want to pollute our db (in addition to API endpoint rate limiting we check for duplicates)
//

function getQueryHash(log) {
  if (log.hash) return log.hash;

  //
  // if log.meta.ignore_hook is explicity false
  // then that means we want to definitely log the error
  // (in future we could use a different field to denote unique hash)
  //
  if (log?.meta?.ignore_hook === false) return revHash(safeStringify(log));

  //
  // an allowlisted sender's message has a log for each thing that happened
  // to it, its retries sharing it: not one for the message, by which the
  // first one stored (e.g. its spam scan's) left out the rest (e.g. its
  // deferral, which the domain's admins then did not see); a message an
  // authenticated sender submitted is the sender's (one log an hour, below),
  // from wherever it connected (a local address counts as allowlisted)
  //
  if (
    log?.meta?.session?.isAllowlisted &&
    log?.meta?.session?.fingerprint &&
    !isSANB(log?.meta?.session?.user?.id)
  )
    return revHash(
      safeStringify([
        log.meta.session.fingerprint,
        log?.meta?.level,
        log?.err?.responseCode,
        log?.message
      ])
    );

  const set = new Set();
  //
  // prepare db query for uniqueness
  //

  //
  // group together HTTP related queries into one conditional for performance
  //
  if (log?.meta?.is_http) {
    // ignore 304 not modified content w/o a content-type response
    if (
      log?.meta?.response?.status_code === 304 &&
      !log?.meta?.response?.headers?.['content-type']
    )
      throw new Error('Ignored modified HTTP response');

    // don't store logs for fonts, images, and other assets
    if (
      log?.meta?.response?.headers?.['content-type'] &&
      IGNORED_CONTENT_TYPES.some((c) =>
        log.meta.response.headers['content-type'].startsWith(c)
      )
    )
      throw new Error('Ignored content type');

    // don't store logs for JavaScript and CSS source map files
    if (
      log?.meta?.request?.url &&
      log?.meta?.response?.headers?.['content-type'] &&
      log.meta.response.headers['content-type'].startsWith(
        'application/json'
      ) &&
      (log.meta.request.url.endsWith('.css.map') ||
        log.meta.request.url.endsWith('.js.map'))
    )
      throw new Error('Ignored source map file');

    // don't store logs for banned users
    if (
      !log?.meta?.response?.status_code &&
      log?.err?.output?.statusCode === 403
    )
      throw new Error('Ignored banned user or rate limiting');

    // if no user but if had a metadata IP address
    if (!log?.user && log?.meta?.user?.ip_address)
      set.add(log.meta.user.ip_address);

    // check
    // + meta.response.status_code
    // + meta.request.method
    // + meta.request.pathname OR meta.request.url (otherwise unique querystrings won't be detected as duplicates)
    if (log?.meta?.response?.status_code)
      set.add(log.meta.response.status_code);

    if (log?.meta?.request?.method) set.add(log.meta.request.method);

    //
    // NOTE: pathname was added in `parse-request` v6.0.1
    //       (since /v1/lookup?q=... querystring was polluting logs)
    //
    if (log?.meta?.request?.pathname) {
      // > "/v1/domains/beep.com/aliases/beep".split('/')
      // [ '', 'v1', 'domains', 'beep.com', 'aliases', 'beep' ]
      const arr = log.meta.request.pathname.split('/');
      if (
        arr[0] === '' &&
        arr[1] === 'v1' &&
        arr[2] === 'domains' &&
        arr[3] &&
        arr[4] === 'aliases'
      ) {
        set.add('^' + _.escapeRegExp(arr.slice(0, 5).join('/')));
      } else {
        set.add(log.meta.request.pathname);
      }
    } else if (log?.meta?.request?.url) {
      set.add(log.meta.request.url);
    }
  }

  //
  // log.meta.level (log level)
  //
  const now = log.created_at || new Date();
  const $gte =
    log?.meta?.level && ['error', 'fatal'].includes(log.meta.level)
      ? dayjs(new Date(now)).startOf('hour').toDate()
      : dayjs(new Date(now)).startOf('day').toDate();

  if (log?.meta?.level) set.add(log.meta.level);

  if (!log?.meta?.is_http) {
    //
    // NOTE: if it was an HTTP request, then the `message` would always be unique
    //       (e.g. the response time might slightly vary in the message string)
    //
    // if (log?.message) $and.push({ $text: { $search: log.message } });

    //
    // NOTE: we need to use envelope to make it unique across domains
    //       (otherwise two domains won't see individual logs for denylisting)
    //
    // (a message an authenticated sender submitted is the sender's: one log
    //  an hour for what happened to their messages, not one for each domain
    //  they wrote to, e.g. a client sending the same refused message to one
    //  recipient after another)
    //
    if (
      isSANB(log?.meta?.session?.user?.id) &&
      Array.isArray(log?.meta?.session?.envelope?.rcptTo) &&
      log.meta.session.envelope.rcptTo.length > 0
    ) {
      set.add(`user:${log.meta.session.user.id}`);
    } else if (
      log?.meta?.session?.envelope?.rcptTo &&
      Array.isArray(log.meta.session.envelope.rcptTo) &&
      log.meta.session.envelope.rcptTo.length > 0
    ) {
      for (const rcptTo of log.meta.session.envelope.rcptTo) {
        if (isEmail(rcptTo?.address))
          set.add(
            parseRootDomain(parseHostFromDomainOrAddress(rcptTo.address))
          );
      }
    }

    let hasErrorWithUniqueMessage = false;
    for (const errorName of [
      'BSONObjectTooLarge',
      'VersionError',
      'RangeError',
      'DenylistError',
      'TimeoutError'
    ]) {
      if (
        log?.err?.name === errorName ||
        log?.meta?.err?.name === errorName ||
        log?.err?.codeName === errorName ||
        log?.meta?.err?.codeName === errorName
      ) {
        set.add(errorName);
        hasErrorWithUniqueMessage = true;
      }
    }

    if (isSANB(log?.err?.name)) set.add(log.err.name);
    else if (isSANB(log?.meta?.err?.name)) set.add(log.meta.err.name);

    // if it is not a non-unique error
    // TODO: should we remove this (?)
    if (!hasErrorWithUniqueMessage && isSANB(log?.message))
      set.add(log.message);

    // TODO: log.err.envelope.from log.err.envelope.to
    // TODO: log.err.webhook
    // TODO: log.err.bounces[x]

    if (isSANB(log?.err?.address)) set.add(log.err.address);

    if (typeof log?.err?.responseCode === 'number')
      set.add(log.err.responseCode);

    // if it was not an HTTP request then include date query
    // (we don't want the server itself to pollute the db on its own)
    if ($gte) set.add($gte);
  }

  // if it was a code bug
  if (log?.err?.isCodeBug === true || log?.meta?.err?.isCodeBug === true)
    set.add('isCodeBug');

  // if it was restricted or not
  if (typeof log.is_restricted === 'boolean')
    set.add({ is_restricted: log.is_restricted });

  // if had a user
  if (log?.user) set.add(log.user);

  /*
  // make it unique by mail from
  if (
    isSANB(log?.meta?.session?.envelope?.mailFrom?.address) &&
    isEmail(log.meta.session.envelope.mailFrom.address)
  )
    set.add(
      `/@.*${parseRootDomain(
        log.meta.session.envelope.mailFrom.address.split('@')[1]
      )}$/`
    );
  */

  // TODO: filter if it was a code bug or not
  // TODO: if err.responseCode and !err.bounces && !meta.session.resolvedClientHostname && meta.session.remoteAddress
  // TODO: else if err.responseCode and !err.bounces && meta.session.allowlistValue
  // TODO: else if err.responseCode and !err.bounces && meta.session.resolvedClientHostname
  // TODO: check count over time period for abuse
  // TODO: we should also store dkim, dmarc, spf, etc info that we do for webhooks here
  // TODO: daily digest email + dashboard + visual charts + real-time metric counters

  // safeguard to prevent empty query
  if (set.size === 0) throw new Error('Empty query');

  return revHash(safeStringify([...set]));
}

Logs.statics.getQueryHash = getQueryHash;

Logs.pre('validate', function (next) {
  try {
    // get query hash
    // TODO: hash should be log.meta.session.fingerprint
    //       if log.meta.session.isAllowlisted
    //       otherwise it should be rev hash of safe-guarded
    //       log.meta.session.attributes
    //       so we need to add that as a prop like trustedAttributes
    //
    // TODO: logs should live for 30d not 7d
    //
    this.hash = getQueryHash(this);
    next();
  } catch (err) {
    err.is_duplicate_log = true;
    next(err);
  }
});

Logs.pre('validate', function (next) {
  // store bounce info category
  if (typeof this?.err?.bounceInfo?.category === 'string')
    this.bounce_category = this.err.bounceInfo.category;
  next();
});

//
// NOTE: there is a snapshot array of domains that correlated to this log at the created_at time
//       and this is accomplished by both a pre('save') hook and also a job
//       that runs indefinitely to process 1000 logs at a time (both re-use this static function below)
//
//       - we always parse `meta.session.envelope.mailFrom.address` hostname (in case the email was attempting to be sent by them to them)
//       - we parse `meta.session.envelope.rcptTo[x].address` hostname (note we need to checkSRS)
//       - we lookup the verification record with redis/dns cache lookup
//       - then we check our DB for all distinct domain values with those record pairs (needs domain + record match)
//
//       also note that when we render these logs upon lookup to the user
//       we strip the other sensitive data (since RCPT TO could be to multiple separate users on our system)
//       (e.g. RCPT TO: a@a.com and b@b.com, whereas a.com and b.com are two completely separate and private users)
//
// TXT record strings of a host (none when it has none or does not exist)
async function resolveTxt(resolver, name) {
  try {
    const records = await resolver.resolveTxt(name);
    return records.map((record) => record.join('').trim());
  } catch (err) {
    if (err.code === 'ENODATA' || err.code === 'ENOTFOUND') return [];
    throw err;
  }
}

//
// The paid domain whose forwarding the subdomains of `root` inherit, if any:
// it opted in to `allow_subdomain_forwarding` and is verified by the one
// `forward-email-site-verification=` value published at `root` (a same-named
// domain of another account can never match, as in `get-forwarding-addresses`)
//
async function getInheritedDomain(resolver, root) {
  const domains = await Domains.find({
    name: root,
    plan: { $in: ['enhanced_protection', 'team'] },
    allow_subdomain_forwarding: true
  })
    .select('_id verification_record has_delivery_logs')
    .lean()
    .exec();

  // (no DNS lookup for root domains that did not opt in)
  if (domains.length === 0) return;

  const verifications = [];
  for (const str of await resolveTxt(resolver, root)) {
    if (str.startsWith(PREFIX)) verifications.push(str.replace(PREFIX, ''));
  }

  if (verifications.length !== 1) return;

  return domains.find((d) => d.verification_record === verifications[0]);
}

async function parseLog(log) {
  if (!log.resolver) return log;
  if (!log.is_restricted) return log;
  if (_.isDate(log.domains_checked_at)) return log;
  if (log.domains.length > 0) return log;
  try {
    const set = new Set();

    // meta.session.envelope.mailFrom.address
    if (
      isSANB(log?.meta?.session?.envelope?.mailFrom?.address) &&
      isEmail(log.meta.session.envelope.mailFrom.address)
    ) {
      set.add(
        log.meta.session.envelope.mailFrom.address.split('@')[1].toLowerCase()
      );
    }

    // meta.session.rcptTo
    // (recipient hosts can also inherit their root domain's forwarding)
    const rcptHosts = new Set();
    if (
      Array.isArray(log?.meta?.session?.envelope?.rcptTo) &&
      log.meta.session.envelope.rcptTo.length > 0
    ) {
      for (const rcpt of log.meta.session.envelope.rcptTo) {
        if (_.isObject(rcpt) && isSANB(rcpt.address) && isEmail(rcpt.address)) {
          const host = rcpt.address.split('@')[1].toLowerCase();
          set.add(host);
          rcptHosts.add(host);
        }
      }
    }

    // session.resolvedClientHostname
    if (
      isSANB(log?.meta?.session?.resolvedClientHostname) &&
      isFQDN(log.meta.session.resolvedClientHostname)
    ) {
      set.add(log.meta.session.resolvedClientHostname);
    }

    // if no domains were found then return early
    // (checked: with nothing to look up it was left unchecked, and parse-logs
    // read it again on every run)
    if (set.size === 0) {
      log.domains_checked_at = new Date();
      return log;
    }

    // root domains looked up for recipient hosts (shared by their subdomains)
    const roots = new Map();
    const inheritedHosts = [];
    let rootError;

    log.domains = await pMap(
      [...set],
      async (name) => {
        try {
          const records = await resolveTxt(log.resolver, name);
          const verifications = [];
          for (const str of records) {
            if (str.startsWith(PREFIX))
              verifications.push(str.replace(PREFIX, ''));
          }

          //
          // wildcard subdomain forwarding (see `allow_subdomain_forwarding`):
          // mail to a subdomain with no forwarding records of its own uses the
          // root domain's (as in `get-forwarding-addresses`), so its log is
          // the root domain's too
          //
          if (
            verifications.length === 0 &&
            rcptHosts.has(name) &&
            !records.some((str) => str.startsWith(`${config.recordPrefix}=`))
          ) {
            const root = parseRootDomain(name);
            if (
              root === name ||
              !name.endsWith(`.${root}`) ||
              config.truthSources.has(root)
            )
              return;
            //
            // (a failed root lookup only leaves this recipient unlinked, so
            // the log is still linked to the other recipients' domains; it is
            // rethrown below when it is the only one, to be parsed again)
            //
            if (!roots.has(root))
              roots.set(
                root,
                getInheritedDomain(log.resolver, root).catch((err) => {
                  if (DNS_ERROR_CODES.has(err.code)) rootError = err;
                  else logger.debug(err);
                })
              );
            const domain = await roots.get(root);
            if (!domain) return;
            // opt-in check for delivered message
            if (log.message === 'delivered' && !domain.has_delivery_logs)
              return;
            inheritedHosts.push(name);
            return domain._id;
          }

          if (verifications.length === 0) return;

          if (verifications.length > 1) {
            logger.warn(new Error('Multiple verification records'), {
              domain: name
            });
            return;
          }

          const domain = await Domains.findOne({
            name,
            verification_record: verifications[0],
            plan: { $in: ['enhanced_protection', 'team'] }
          })
            .select('_id has_delivery_logs')
            .lean()
            .exec();

          if (!domain) return;

          // opt-in check for delivered message
          if (log.message === 'delivered' && !domain.has_delivery_logs) return;

          return domain._id;
        } catch (err) {
          if (DNS_ERROR_CODES.has(err.code)) throw err;
          logger.debug(err);
        }
      },
      { concurrency }
    );

    // filter out null values (and a root domain linked more than once)
    log.domains = _.uniqBy(log.domains.filter(Boolean), (id) => id.toString());

    if (rootError && log.domains.length === 0) throw rootError;

    if (inheritedHosts.length > 0) log.inherited_hosts = inheritedHosts;

    log.domains_checked_at = new Date();
  } catch (err) {
    logger.error(err);
  }

  return log;
}

Logs.statics.parseLog = parseLog;

Logs.pre('save', async function (next) {
  //
  // if the log was newly created then we don't want to parse the DNS yet
  // (it runs in background job via bree, otherwise DNS requests would flood API)
  //
  // if (this.isNew) return next();

  try {
    await parseLog(this);

    //
    // if the log message was "delivered"
    // and no domains listed then delete the log
    // (see how we check for opt-in status in `parseLog`)
    //
    if (
      this.message === 'delivered' &&
      (!Array.isArray(this.domains) || this.domains.length === 0)
    ) {
      const err = new Error('Delivered message without domains');
      err.is_duplicate_log = true;
      throw err;
    }

    //
    // if it was not an error from an exchange then return early
    //
    if (
      !this?.meta?.app?.hostname ||
      !config.exchanges.includes(this.meta.app.hostname)
    )
      return next();

    // if it was not a SMTP response code error log then return early
    if (!this?.err?.responseCode || !Number.isFinite(this.err.responseCode))
      return next();

    if (Array.isArray(this.domains) && this.domains.length > 0) return next();

    // if it had ignore_hook or no session object
    if (
      this?.meta?.ignore_hook === false ||
      typeof this?.meta?.session === 'undefined'
    )
      return next();

    if (!_.isDate(this.domains_checked_at)) return next();

    const err = new Error('Unnecessary log to store without domains');
    err.is_denylist_without_domains = true;
    throw err;
  } catch (err) {
    next(err);
  }
});

Logs.pre('save', function (next) {
  this.is_empty_domains =
    !Array.isArray(this.domains) || this.domains.length === 0;

  //
  // NOTE: `smtp-server` instances of `SMTPServer` accept a `logger`
  //       and if a socket error occurs, it will have `err.remote` added
  //
  //       ❯ rg "err.remote" -uuu
  //       node_modules/.pnpm/smtp-server@3.13.6/node_modules/smtp-server/lib/smtp-connection.js
  //       388:        err.remote = this.remoteAddress;
  //
  if (
    typeof this?.err === 'object' &&
    typeof this?.err?.remote === 'string' &&
    isIP(this?.err?.remote) &&
    isRetryableError(this?.err)
  ) {
    const err = new Error('Suppressing SMTP server SMTP connection output');
    err.is_duplicate_log = true;
    return next(err);
  }

  next();
});

//
// Final size guard as pre('save') — runs AFTER parseLog/keywords pre-save hooks
// have potentially mutated the document. Uses MAX_DOC_BYTES (12 MB) which is
// comfortably below the 16 MiB BSON ceiling and under bson@4.7.2's 17 MiB
// scratch buffer that triggers ERR_OUT_OF_RANGE when exceeded.
//
Logs.pre('save', function (next) {
  try {
    const docBytes = getDocByteSize(this);
    if (docBytes > MAX_DOC_BYTES) {
      //
      // Attempt sanitization before rejecting
      //
      const sanitized = sanitizeLogPayload({
        err: this.err,
        message: this.message,
        meta: this.meta
      });
      this.err = sanitized.err;
      this.message = sanitized.message;
      this.meta = sanitized.meta;

      // Re-check after sanitization
      const newBytes = getDocByteSize(this);
      if (newBytes > MAX_DOC_BYTES) {
        const err = new Error(
          `Log document size (${newBytes} bytes) exceeds MAX_DOC_BYTES (${MAX_DOC_BYTES}) after sanitization`
        );
        err.is_duplicate_log = true;
        return next(err);
      }
    }

    next();
  } catch (err) {
    //
    // Catch BSONObjectTooLarge / ERR_OUT_OF_RANGE errors that may occur
    // during size measurement itself (e.g. from safeStringify on huge docs)
    //
    if (
      err.code === 'ERR_OUT_OF_RANGE' ||
      (err.message && err.message.includes('BSONObjectTooLarge')) ||
      err.name === 'RangeError'
    ) {
      err.is_duplicate_log = true;
    }

    next(err);
  }
});

//
// Materialize total delivery time (envelopeTime + messageTime) for efficient
// index-backed sorting on the my-account logs list page.
//
Logs.pre('save', function (next) {
  if (
    this?.meta?.info &&
    (this.meta.info.envelopeTime || this.meta.info.messageTime)
  ) {
    this.meta.info.deliveryTime =
      (this.meta.info.envelopeTime || 0) + (this.meta.info.messageTime || 0);
  }

  next();
});

//
// NOTE: we want instant notifications of code bugs
// (typically this would belong in a job but we're putting in here for speed)
//
Logs.pre('save', function (next) {
  this._isNew = this.isNew;
  next();
});

Logs.post('save', async (doc, next) => {
  if (!doc._isNew) return next();

  //
  // only logs written by our own servers can page admins: a log built from
  // outside input is `is_restricted: false`, and its `err.isCodeBug` and
  // `err.output.statusCode` cannot be trusted to mean a code bug of ours
  //
  if (doc.is_restricted === false) return next();

  const isRateLimiting = doc?.err?.output?.statusCode === 429;
  if (doc?.err?.isCodeBug !== true && !isRateLimiting) return next();

  //
  // NOTE: suppress alert emails for transient/timeout errors
  //       these are expected under load and are not actionable code bugs
  //       (e.g. TimeoutError, "took longer than 10s", ETIMEDOUT, AbortError, etc.)
  //
  if (isTimeoutError(doc?.err)) return next();

  // Suppress transient network errors from MongoDB persistence
  if (
    typeof doc?.err?.message === 'string' &&
    (doc.err.message === 'read ETIMEDOUT' ||
      doc.err.message === 'write ETIMEDOUT' ||
      doc.err.message === 'Premature close')
  )
    return next();

  /*
  // send an SMS to admins of the error
  if (twilioClient) {
    try {
      await twilioClient.messages.create({
        body: `${config.views.locals.emoji(
          doc.level === 'fatal' ? 'rotating_light' : 'warning'
        )} ${config.views.locals.striptags(
          doc?.err?.message || doc.message
        )} (Log ID ${doc.id})`,
        from: config.twilio.from,
        // assumes that sms forwarding rules are setup on twilio
        // (e.g. it forwards to a set of developer/engineer's phone numbers)
        to: config.twilio.to
      });
    } catch (err) {
      // <https://github.com/iamkun/dayjs/pull/2342>
      // <https://github.com/twilio/twilio-node/issues/934>
      if (!isErrorConstructorName(err, 'TypeError')) await logger.fatal(err);
    }
  }
  */

  //
  // NOTE: fire-and-forget to prevent alert emails from blocking log saves
  //       (the emailHelper transport has its own timeouts)
  //
  // send an email to admins of the error
  emailHelper({
    template: 'alert',
    message: {
      to: config.alertsEmail,
      subject: `Code Bug: ${doc?.err?.name} - ${doc?.err?.message} (${doc.id})`
    },
    locals: {
      message: `<pre><code>${encode(safeStringify(doc, null, 2))}</code></pre>`
    }
  })
    .then(() => {})
    .catch((err) => logger.fatal(err));
  next();
});

const conn = mongoose.connections.find(
  (conn) => conn[Symbol.for('connection.name')] === 'LOGS_URI'
);
if (!conn) throw new Error('Mongoose connection does not exist');
module.exports = conn.model('Logs', Logs);
