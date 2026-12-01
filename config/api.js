/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const Cabin = require('cabin');

const sharedConfig = require('@ladjs/shared-config');

const routes = require('../routes');

const env = require('./env');

const config = require('.');
const koaRedirectBackPolyfill = require('#helpers/koa-redirect-back-polyfill');
const limitBodyDepth = require('#helpers/limit-body-depth');
const sanitizeQueryLimit = require('#helpers/sanitize-query-limit');
const validateHostHeader = require('#helpers/validate-host-header');

const createTangerine = require('#helpers/create-tangerine');
const {
  refuseUnsafeRequestEncoding
} = require('#helpers/refuse-unsafe-encoding');
const i18n = require('#helpers/i18n');
const logger = require('#helpers/logger');
const analyticsMiddleware = require('#helpers/analytics-middleware');
const denylistMiddleware = require('#helpers/denylist-request');

const sharedAPIConfig = sharedConfig('API');

//
// setup our Cabin instance
//
// It describes a request anew for each line that is logged for it, and read
// its body each time, to mask what it holds: a line took over a second for
// an email of 40 MB.  No log carries a body (the logger redacts it, see
// `REDACTED_FIELDS` in helpers/logger), so it is not read for one.
//
const cabin = new Cabin({ logger, parseRequest: { parseBody: false } });

const RATELIMIT_ALLOWLIST =
  typeof env.RATELIMIT_ALLOWLIST === 'string'
    ? env.RATELIMIT_ALLOWLIST.split(',')
    : Array.isArray(env.RATELIMIT_ALLOWLIST)
    ? env.RATELIMIT_ALLOWLIST
    : [];

//
// POST /v1/emails is limited by the sender's SMTP limits rather than this
// (1000 requests a minute by default); listing emails, GET /v1/emails, is
// limited as any other request
//
const rateLimit = {
  ...sharedAPIConfig.rateLimit,
  ...config.rateLimit,
  id(ctx) {
    if (ctx.method === 'POST' && ctx.path === '/v1/emails') return false;
    return config.rateLimit.id(ctx);
  }
};

module.exports = {
  ...sharedAPIConfig,
  ...config,
  // (scripts in a browser can only read response headers that are exposed)
  cors: {
    ...sharedAPIConfig.cors,
    exposeHeaders: [
      'X-Page-Count',
      'X-Page-Current',
      'X-Page-Size',
      'X-Item-Count',
      'Link',
      'X-Lightweight-Fallback-Count',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
      'Retry-After',
      'ETag'
    ]
  },
  auth: false,
  rateLimit,
  routes: routes.api,
  logger: cabin,
  i18n,
  hookBeforeSetup(app) {
    // (before the body parser, which would Brotli-decode the body: see
    //  helpers/refuse-unsafe-encoding.js)
    app.use(refuseUnsafeRequestEncoding);
    // (and one nested deeper than a body is: see helpers/limit-body-depth.js)
    app.use(limitBodyDepth);
    // before anything reads ctx.hostname / ctx.origin
    app.use(validateHostHeader());
    // `?limit=0` must not mean "no limit" (see helpers/sanitize-query-limit.js)
    app.use(sanitizeQueryLimit);
    // Koa v3 polyfill for ctx.redirect('back')
    // @see https://github.com/koajs/koa/releases/tag/v3.0.0
    app.use(
      koaRedirectBackPolyfill({
        fallbackUrl: '/',
        allowedOrigins: [config.urls.web, config.urls.api]
      })
    );

    app.context.resolver = createTangerine(
      app.context.client,
      app.context.logger
    );
    // Denylist middleware: checks referer, IP, user email, and resolved hostname
    // Also handles IPv6 to IPv4 conversion and PTR lookup for allowlist
    app.use(denylistMiddleware(RATELIMIT_ALLOWLIST));

    // Analytics middleware for tracking API calls (excludes bots)
    app.use(analyticsMiddleware({ service: 'api', trackAPICalls: true }));
  },
  bodyParserIgnoredPathGlobs: [
    // (removed, but still sent to: answer 404 without reading the body)
    '/v1/log',
    '/v1/emails',
    '/v1/messages',
    '/v1/messages/**'
  ]
};
