/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const Boom = require('@hapi/boom');
const Router = require('@koa/router');
const bodyParser = require('koa-bodyparser');
const bytes = require('@forwardemail/bytes');
const dayjs = require('dayjs-with-plugins');
const paginate = require('koa-ctx-paginate');
const { boolean } = require('boolean');

const _ = require('#helpers/lodash');
const api = require('#controllers/api');
const config = require('#config');
const env = require('#config/env');
const createMultipart = require('#helpers/multipart');
const ensureApiTokenOrAliasAuth = require('#helpers/ensure-api-token-or-alias-auth');
const isAmbientBrowserCredential = require('#helpers/is-ambient-browser-credential');
const policies = require('#helpers/policies');
const rateLimit = require('#helpers/rate-limit');
const web = require('#controllers/web');

const upload = createMultipart();

const fileUpload = createMultipart(
  {
    // storage: multer.memoryStorage() // this is the default
    limits: {
      //
      // TODO: note this technically allows 102 MB total file uploads
      //       but an alternative might be to use `koa-body` such as:
      //
      //       const { koaBody } = require('@koa/body');
      //
      //       koaBody({ // Add koaBody middleware here
      //         multipart: true,
      //         urlencoded: true,
      //         json: true,
      //         formLimit: '50mb', // Adjust as needed
      //         jsonLimit: '50mb', // Adjust as needed
      //         textLimit: '50mb', // Adjust as needed
      //         formidable: {
      //           maxFileSize: bytes('51MB'),
      //           keepExtensions: true,
      //         },
      //       }),
      //
      fieldSize: bytes('51MB'),
      fileSize: bytes('51MB'),
      // one "attachment" plus up to 50 "attachments" (see `fields` below)
      files: 51,
      // (this route is authenticated before parsing, so it keeps the higher
      // field and part counts, which its attachments and fields can need)
      fields: 1000,
      parts: 1000
    }
    // fileFilter(req, file, cb) {
    //   console.log('Multer fileFilter triggered:', file.originalname); // Add this
    //   cb(null, true);
    // }
  },
  {
    // the route below maps multer's error codes to its own messages
    rawErrors: true,
    // a message is at most SMTP_MESSAGE_MAX_SIZE (50 MB by default), and
    // attachments sent as base64 field values are a third larger than that
    maxTotalBytes: Math.max(
      bytes('100MB'),
      2 * bytes(env.SMTP_MESSAGE_MAX_SIZE)
    )
  }
);

const router = new Router({
  prefix: '/v1'
});

//
// Refuse an Authorization header that a browser sent on its own for another
// site's page (Basic credentials it remembered from its login prompt), so a
// page elsewhere cannot submit a form to the API as the signed-in alias.
//
router.use((ctx, next) => {
  if (isAmbientBrowserCredential(ctx.headers))
    throw Boom.forbidden(ctx.translateError('INVALID_API_CREDENTIALS'));
  return next();
});

// (a login with an alias password, or a domain-wide catch-all password,
// rather than an API token; these checks are for API token users, and
// `Emails.queue` checks the domain has a paying, verified, unbanned admin)
const isAliasOrCatchallLogin = (ctx) =>
  Boolean(ctx.state?.session?.db || ctx.state?.user?.catchall_send_only);

router.post(
  '/emails',
  // the only route that accepts a domain-wide catch-all password besides
  // SMTP, as a send-only login (see `helpers/on-auth.js`)
  (ctx, next) => {
    ctx.state.allowCatchallSend = true;
    return next();
  },
  ensureApiTokenOrAliasAuth,
  async (ctx, next) => {
    if (isAliasOrCatchallLogin(ctx)) return next();
    await policies.checkVerifiedEmail(ctx, next);
  },
  async (ctx, next) => {
    if (isAliasOrCatchallLogin(ctx)) return next();
    await web.myAccount.ensureNotBanned(ctx, next);
  },
  async (ctx, next) => {
    if (isAliasOrCatchallLogin(ctx)) return next();
    await api.v1.enforcePaidPlan(ctx, next);
  },
  async (ctx, next) => {
    if (isAliasOrCatchallLogin(ctx)) return next();
    await web.myAccount.ensurePaidToDate(ctx, next);
  },
  async (ctx, next) => {
    try {
      await next();
    } catch (err) {
      if (err instanceof createMultipart.MulterError) {
        // Handle Multer-specific errors
        switch (err.code) {
          case 'LIMIT_PART_COUNT': {
            throw Boom.badRequest('Too many parts in the form.');
          }

          case 'LIMIT_FILE_SIZE': {
            throw Boom.badRequest(
              `File size too large: Maximum allowed size for "${err.field}" is 50 MB.`
            );
          }

          case 'LIMIT_FILE_COUNT': {
            throw Boom.badRequest('Too many files uploaded.');
          }

          case 'LIMIT_FIELD_KEY': {
            throw Boom.badRequest(
              `Field name too long: Maximum allowed length is ${err.field}.`
            );
          }

          case 'LIMIT_FIELD_VALUE': {
            throw Boom.badRequest(
              `Field value too long for field: ${err.field}.`
            );
          }

          case 'LIMIT_FIELD_COUNT': {
            throw Boom.badRequest('Too many fields in the form.');
          }

          case 'LIMIT_FIELD_NESTING': {
            throw Boom.badRequest(`Field name nested too deep: ${err.field}.`);
          }

          case 'LIMIT_UNEXPECTED_FILE': {
            throw Boom.badRequest(
              `Unexpected file field: "${err.field}". You must use "attachment" or "attachments" as the file field name.`
            );
          }

          default: {
            throw err;
          }
        }
      }

      throw err;
    }
  },
  // support varying content types
  // - application/json
  // - application/x-www-form-urlencoded
  // - multipart/form-data
  async (ctx, next) => {
    if (ctx.request.type.startsWith('multipart/form-data')) {
      // support file uploads and binary content
      return fileUpload.fields([
        { name: 'attachment', maxCount: 1 },
        { name: 'attachments', maxCount: 50 }
      ])(ctx, next);
    }

    return bodyParser({
      formLimit: bytes('51MB'),
      jsonLimit: bytes('51MB')
    })(ctx, next);
  },
  api.v1.emails.create
);

//
// support form data (multipart/form-data)
//
router.use(upload.none());

router
  //
  // hidden
  //
  .get('/test', api.v1.test)
  .post('/stripe', api.v1.stripe)
  .post('/paypal', api.v1.paypal)
  // <https://api.forwardemail.net/v1/apple>
  .post('/apple', api.v1.apple)

  //
  // websocket
  // NOTE: actual WebSocket upgrades are handled by ApiWebSocketHandler;
  //       this route only serves non-upgrade HTTP requests to /v1/ws
  //
  .get('/ws', () => {
    throw Boom.badRequest(
      'This endpoint requires a WebSocket connection. See https://forwardemail.net/en/email-api#tag/websockets for setup instructions.'
    );
  })

  //
  // restricted
  //
  .get('/lookup', api.v1.restricted, api.v1.lookup)
  .get('/port', api.v1.restricted, api.v1.port)
  .get(
    '/max-forwarded-addresses',
    api.v1.restricted,
    api.v1.maxForwardedAddresses
  )
  .post('/self-test', api.v1.restricted, api.v1.selfTest)
  .get('/settings', api.v1.restricted, api.v1.settings)
  .post('/upgrade', api.v1.restricted, api.v1.upgrade)

  //
  // public
  //
  .use((ctx, next) => {
    if (
      ctx.method === 'DELETE' &&
      ctx.get('Origin') &&
      ctx.get('Origin').startsWith(config.urls.web)
    )
      throw Boom.badRequest(ctx.translateError('DELETE_PROTECTED'));
    return next();
  })
  .post('/account', rateLimit(5, 'create user'), api.v1.users.create)
  .post('/encrypt', rateLimit(50, 'encrypt'), web.encryptTxt)
  // whether a domain's mail is on Forward Email (asked by the mail apps
  // before a password is typed; a domain and nothing else)
  .get('/mail-route', rateLimit(300, 'mail route', '1h'), api.v1.mailRoute)
  .get(
    '/account',
    ensureApiTokenOrAliasAuth,
    async (ctx, next) => {
      if (ctx.state?.session?.db) return next();
      await policies.checkVerifiedEmail(ctx, next);
    },
    async (ctx, next) => {
      if (ctx.state?.session?.db) return next();
      await web.myAccount.ensureNotBanned(ctx, next);
    },
    async (ctx, next) => {
      if (ctx.state?.session?.db) return next();
      await api.v1.enforcePaidPlan(ctx, next);
    },
    async (ctx, next) => {
      if (ctx.state?.session?.db) return next();
      await web.myAccount.ensurePaidToDate(ctx, next);
    },
    api.v1.users.retrieve
  )
  .delete(
    '/account/api-token',
    policies.ensureApiToken,
    policies.checkVerifiedEmail,
    rateLimit(10, 'disable API token'),
    api.v1.users.disableAPIToken
  )
  .put(
    '/account',
    ensureApiTokenOrAliasAuth,
    async (ctx, next) => {
      if (ctx.state?.session?.db) return next();
      await policies.checkVerifiedEmail(ctx, next);
    },
    async (ctx, next) => {
      if (ctx.state?.session?.db) return next();
      await web.myAccount.ensureNotBanned(ctx, next);
    },
    async (ctx, next) => {
      if (ctx.state?.session?.db) return next();
      await api.v1.enforcePaidPlan(ctx, next);
    },
    async (ctx, next) => {
      if (ctx.state?.session?.db) return next();
      await web.myAccount.ensurePaidToDate(ctx, next);
    },
    api.v1.users.update
  );

// logs
router.get(
  '/logs/download',
  policies.ensureApiToken,
  policies.checkVerifiedEmail,
  web.myAccount.ensureNotBanned,
  api.v1.enforcePaidPlan,
  web.myAccount.ensurePaidToDate,
  rateLimit(20, 'download logs'),
  web.myAccount.retrieveDomains,
  web.myAccount.listLogs
);

// emails
router
  .use(
    '/emails',
    ensureApiTokenOrAliasAuth,
    async (ctx, next) => {
      if (ctx.state?.session?.db) return next();
      await policies.checkVerifiedEmail(ctx, next);
    },
    async (ctx, next) => {
      if (ctx.state?.session?.db) return next();
      await web.myAccount.ensureNotBanned(ctx, next);
    },
    async (ctx, next) => {
      if (ctx.state?.session?.db) return next();
      await api.v1.enforcePaidPlan(ctx, next);
    },
    async (ctx, next) => {
      if (ctx.state?.session?.db) return next();
      await web.myAccount.ensurePaidToDate(ctx, next);
    },
    async (ctx, next) => {
      if (ctx.api) ctx.state.breadcrumbHeaderCentered = true;
      return next();
    }
  )
  .get(
    '/emails',
    paginate.middleware(25, 100),
    web.myAccount.retrieveDomains,
    web.myAccount.listEmails,
    api.v1.emails.list
  )
  .get('/emails/limit', api.v1.emails.limit)
  .get('/emails/:id', web.myAccount.retrieveEmail, api.v1.emails.retrieve)
  .delete(
    '/emails/:id',
    web.myAccount.retrieveEmail,
    web.myAccount.removeEmail,
    api.v1.emails.retrieve
  );

// domains
router
  .use(
    '/domains',
    policies.ensureApiToken,
    policies.checkVerifiedEmail,
    web.myAccount.ensureNotBanned,
    web.myAccount.ensurePaidToDate,
    (ctx, next) => {
      //
      // starting November 1st we enforce API pagination on this endpoint
      // (unless user opts in beforehand using ?pagination=true)
      //
      const hasPagination = dayjs().isBefore('11/1/2024', 'M/D/YYYY')
        ? boolean(ctx.query.pagination) ||
          !_.isUndefined(ctx.query.limit) ||
          !_.isUndefined(ctx.query.page)
        : true;
      if (!hasPagination) return next();
      if (typeof ctx.query.limit === 'undefined') ctx.query.limit = 1000;
      let defaultLimit = 50;
      if (typeof ctx.query.limit === 'number' && ctx.query.limit < 50)
        defaultLimit = 10;
      else if (
        typeof ctx.query.limit === 'string' &&
        Number.isFinite(Number.parseInt(ctx.query.limit, 10)) &&
        Number.parseInt(ctx.query.limit, 10) < 50
      )
        defaultLimit = 10;
      return paginate.middleware(defaultLimit, 1000)(ctx, next);
    },
    web.myAccount.retrieveDomains
  )
  .get('/domains', web.myAccount.listDomains, api.v1.domains.list)
  .post(
    '/domains',
    web.myAccount.validateDomain,
    rateLimit(50, 'create domain'),
    api.v1.enforcePaidPlan,
    web.myAccount.createDomain,
    api.v1.domains.retrieveWithZoneFile
  )
  .get(
    '/domains/:domain_id',
    web.myAccount.retrieveDomain,
    api.v1.enforcePaidPlan,
    api.v1.domains.retrieveWithZoneFile
  )
  .get(
    '/domains/:domain_id/verify-records',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    api.v1.enforcePaidPlan,
    web.myAccount.verifyRecords
  )
  .get(
    '/domains/:domain_id/verify-smtp',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    api.v1.enforcePaidPlan,
    web.myAccount.ensureSMTPAccess,
    web.myAccount.verifySMTP
  )
  .post(
    '/domains/:domain_id/test-s3-connection',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    api.v1.enforcePaidPlan,
    web.myAccount.ensureUpgradedPlan,
    // (each test makes outbound requests to the given endpoint, with the
    // given keys; same limit as the website form)
    rateLimit(10, 'test s3 connection'),
    web.myAccount.testS3Connection
  )
  // Mail Server Tunnel (for a mail server behind CGNAT, e.g. Starlink)
  .get(
    '/domains/:domain_id/tunnel',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    api.v1.enforcePaidPlan,
    api.v1.tunnel.status
  )
  .post(
    '/domains/:domain_id/tunnel/imap',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    api.v1.enforcePaidPlan,
    web.myAccount.ensureUpgradedPlan,
    rateLimit(600, 'tunnel imap'),
    api.v1.tunnel.imap
  )
  .put(
    '/domains/:domain_id',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    api.v1.enforcePaidPlan,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.updateDomain,
    api.v1.domains.retrieve
  )
  .delete(
    '/domains/:domain_id',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    api.v1.enforcePaidPlan,
    web.myAccount.removeDomain,
    api.v1.domains.retrieve
  )

  // allowlist / denylist
  .put(
    '/domains/:domain_id/allowlist',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    api.v1.enforcePaidPlan,
    web.myAccount.ensureUpgradedPlan,
    rateLimit(100, 'update allowlist'),
    web.myAccount.updateAllowlistAndDenylist,
    api.v1.domains.retrieve
  )
  .put(
    '/domains/:domain_id/denylist',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    api.v1.enforcePaidPlan,
    web.myAccount.ensureUpgradedPlan,
    rateLimit(100, 'update denylist'),
    web.myAccount.updateAllowlistAndDenylist,
    api.v1.domains.retrieve
  )

  // invites
  .get('/domains/:domain_id/invites/:token', web.myAccount.retrieveInvite)
  .post(
    '/domains/:domain_id/invites',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureTeamPlan,
    api.v1.enforcePaidPlan,
    web.myAccount.ensureUpgradedPlan,
    rateLimit(10, 'create invite'),
    web.myAccount.createInvite,
    web.myAccount.retrieveDomains,
    web.myAccount.retrieveDomain,
    api.v1.domains.retrieve
  )
  .delete(
    '/domains/:domain_id/invites',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureTeamPlan,
    api.v1.enforcePaidPlan,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.removeInvite,
    web.myAccount.retrieveDomains,
    web.myAccount.retrieveDomain,
    api.v1.domains.retrieve
  )

  // members
  .put(
    '/domains/:domain_id/members/:member_id',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureTeamPlan,
    web.myAccount.ensureUpgradedPlan,
    api.v1.enforcePaidPlan,
    web.myAccount.retrieveAliases,
    rateLimit(100, 'update member'),
    web.myAccount.updateMember,
    web.myAccount.retrieveDomains,
    web.myAccount.retrieveDomain,
    api.v1.domains.retrieve
  )
  .delete(
    '/domains/:domain_id/members/:member_id',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureTeamPlan,
    web.myAccount.ensureUpgradedPlan,
    api.v1.enforcePaidPlan,
    web.myAccount.retrieveAliases,
    web.myAccount.removeMember,
    web.myAccount.retrieveDomains,
    web.myAccount.retrieveDomain,
    api.v1.domains.retrieve
  );

// aliases
router
  .use(
    '/domains/:domain_id/aliases',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureUpgradedPlan
  )
  .get(
    '/domains/:domain_id/aliases',
    (ctx, next) => {
      //
      // starting November 1st we enforce API pagination on this endpoint
      // (unless user opts in beforehand using ?pagination=true)
      //
      const hasPagination = dayjs().isBefore('11/1/2024', 'M/D/YYYY')
        ? boolean(ctx.query.pagination) ||
          !_.isUndefined(ctx.query.limit) ||
          !_.isUndefined(ctx.query.page)
        : true;
      if (!hasPagination) return next();
      if (typeof ctx.query.limit === 'undefined') ctx.query.limit = 1000;
      let defaultLimit = 50;
      if (typeof ctx.query.limit === 'number' && ctx.query.limit < 50)
        defaultLimit = 10;
      else if (
        typeof ctx.query.limit === 'string' &&
        Number.isFinite(Number.parseInt(ctx.query.limit, 10)) &&
        Number.parseInt(ctx.query.limit, 10) < 50
      )
        defaultLimit = 10;
      return paginate.middleware(defaultLimit, 1000)(ctx, next);
    },
    web.myAccount.retrieveAliases,
    api.v1.aliases.list
  )
  .post(
    '/domains/:domain_id/aliases',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.validateAlias,
    rateLimit(300, 'create alias'),
    web.myAccount.createAlias,
    api.v1.aliases.retrieve
  )
  .get(
    '/domains/:domain_id/aliases/:alias_id',
    web.myAccount.retrieveAlias,
    web.myAccount.ensureAliasAdmin,
    api.v1.aliases.retrieve
  )
  .put(
    '/domains/:domain_id/aliases/:alias_id',
    web.myAccount.retrieveAlias,
    web.myAccount.ensureAliasAdmin,
    web.myAccount.validateAlias,
    web.myAccount.updateAlias,
    api.v1.aliases.retrieve
  )
  .delete(
    '/domains/:domain_id/aliases/:alias_id',
    web.myAccount.retrieveAlias,
    web.myAccount.ensureAliasAdmin,
    web.myAccount.removeAlias,
    api.v1.aliases.retrieve
  )
  .post(
    '/domains/:domain_id/aliases/:alias_id/generate-password',
    // (same checks as the website form: no global or suspended domains)
    web.myAccount.ensureSMTPAccess,
    web.myAccount.retrieveAlias,
    web.myAccount.ensureAliasAdmin,
    rateLimit(300, 'generate alias password'),
    web.myAccount.generateAliasPassword
  )
  .get(
    '/domains/:domain_id/catch-all-passwords',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureUpgradedPlan,
    api.v1.domains.listCatchAllPasswords
  )
  .post(
    '/domains/:domain_id/catch-all-passwords',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureUpgradedPlan,
    rateLimit(100, 'create catch all password'),
    web.myAccount.createCatchAllPassword
  )
  .delete(
    '/domains/:domain_id/catch-all-passwords/:token_id',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureDomainAdmin,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.removeCatchAllPassword
  );

// inquiries
// router.post('/inquiries', api.v1.inquiries.create);

//
// Alias endpoints (CardDAV, CalDAV, IMAP/POP3)
// These use alias authentication instead of API token
//

// contacts (CardDAV)
router
  .use('/contacts', api.v1.aliasAuth)
  .get('/contacts', paginate.middleware(100, 10000), api.v1.contacts.list)
  .post('/contacts', api.v1.contacts.create)
  .get('/contacts/:id', api.v1.contacts.retrieve)
  .put('/contacts/:id', api.v1.contacts.update)
  .delete('/contacts/:id', api.v1.contacts.remove);

// calendars (CalDAV)
router
  .use('/calendars', api.v1.aliasAuth)
  .get('/calendars', paginate.middleware(25, 100), api.v1.calendars.list)
  .post('/calendars', api.v1.calendars.create)
  .get('/calendars/:id', api.v1.calendars.retrieve)
  .put('/calendars/:id', api.v1.calendars.update)
  .delete('/calendars/:id', api.v1.calendars.remove);

// calendar-events (CalDAV)
router
  .use('/calendar-events', api.v1.aliasAuth)
  .get(
    '/calendar-events',
    paginate.middleware(25, 100),
    api.v1.calendarEvents.list
  )
  .post('/calendar-events', api.v1.calendarEvents.create)
  .get('/calendar-events/:id', api.v1.calendarEvents.retrieve)
  .put('/calendar-events/:id', api.v1.calendarEvents.update)
  .delete('/calendar-events/:id', api.v1.calendarEvents.remove);

// messages (IMAP/POP3)
router
  .use('/messages', api.v1.aliasAuth)
  .get('/messages', paginate.middleware(25, 100), api.v1.messages.list)
  .post(
    '/messages',
    bodyParser({
      formLimit: bytes('51MB'),
      // the largest message as base64 (an import keeps its bytes so), and
      // room for the rest of the request; the message itself is held to
      // the largest size by `create`
      jsonLimit: Math.max(
        bytes('51MB'),
        Math.ceil((bytes(env.SMTP_MESSAGE_MAX_SIZE) * 4) / 3) + bytes('1MB')
      )
    }),
    api.v1.messages.create
  )
  .get('/messages/:id', api.v1.messages.retrieve)
  .put(
    '/messages/:id',
    bodyParser({
      formLimit: bytes('51MB'),
      jsonLimit: bytes('51MB')
    }),
    api.v1.messages.update
  )
  .delete('/messages/:id', api.v1.messages.remove);

// folders (IMAP/POP3)
router
  .use('/folders', api.v1.aliasAuth)
  .get('/folders', paginate.middleware(25, 100), api.v1.folders.list)
  .post('/folders', api.v1.folders.create)
  .get('/folders/:id', api.v1.folders.retrieve)
  .put('/folders/:id', api.v1.folders.update)
  .delete('/folders/:id', api.v1.folders.remove);

// push tokens (APNs, FCM, UnifiedPush, Web Push)
// Supports both alias auth and API token auth via ensureApiTokenOrAliasAuth
// (an API token user must have a verified email and not be banned, the same
// as on every other route that takes an API token)
router
  .use(
    '/push-tokens',
    ensureApiTokenOrAliasAuth,
    async (ctx, next) => {
      if (ctx.state?.session?.db) return next();
      await policies.checkVerifiedEmail(ctx, next);
    },
    async (ctx, next) => {
      if (ctx.state?.session?.db) return next();
      await web.myAccount.ensureNotBanned(ctx, next);
    }
  )
  .get('/push-tokens', api.v1.pushTokens.list)
  .post('/push-tokens', api.v1.pushTokens.create)
  .delete('/push-tokens', api.v1.pushTokens.removeAll)
  .delete('/push-tokens/:id', api.v1.pushTokens.remove);

// Sieve scripts (email filtering)
//
// Two authentication methods are supported:
// 1. API token auth: /v1/domains/:domain_id/aliases/:alias_id/sieve
//    - Uses API token in Basic Auth (username=token, password=empty)
//    - Requires domain_id and alias_id in URL path
// 2. Alias auth: /v1/sieve-scripts
//    - Uses alias credentials in Basic Auth (username=alias@domain, password=generated_password)
//    - No domain_id/alias_id needed in URL (derived from auth)
//

// API token auth routes (with domain/alias middleware)
router
  .use(
    '/domains/:domain_id/aliases/:alias_id/sieve',
    web.myAccount.retrieveDomain,
    web.myAccount.ensureUpgradedPlan,
    web.myAccount.retrieveAlias,
    web.myAccount.ensureAliasAdmin
  )
  .get('/domains/:domain_id/aliases/:alias_id/sieve', api.v1.sieve.list)
  .post('/domains/:domain_id/aliases/:alias_id/sieve', api.v1.sieve.create)
  .get(
    '/domains/:domain_id/aliases/:alias_id/sieve/:script_id',
    api.v1.sieve.retrieve
  )
  .put(
    '/domains/:domain_id/aliases/:alias_id/sieve/:script_id',
    api.v1.sieve.update
  )
  .delete(
    '/domains/:domain_id/aliases/:alias_id/sieve/:script_id',
    api.v1.sieve.remove
  )
  .post(
    '/domains/:domain_id/aliases/:alias_id/sieve/:script_id/activate',
    api.v1.sieve.activate
  );

// Alias auth routes (like contacts/messages/folders)
// Uses alias@domain:password authentication
router
  .use('/sieve-scripts', api.v1.aliasAuth, api.v1.sieveAliasAuth)
  .get('/sieve-scripts', api.v1.sieve.list)
  .post('/sieve-scripts', api.v1.sieve.create)
  .get('/sieve-scripts/:script_id', api.v1.sieve.retrieve)
  .put('/sieve-scripts/:script_id', api.v1.sieve.update)
  .delete('/sieve-scripts/:script_id', api.v1.sieve.remove)
  .post('/sieve-scripts/:script_id/activate', api.v1.sieve.activate);

module.exports = router;
