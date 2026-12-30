/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const path = require('node:path');

const Boom = require('@hapi/boom');
const Router = require('@koa/router');
const dashify = require('dashify');
const dayjs = require('dayjs-with-plugins');
const isSANB = require('is-string-and-not-blank');
const ms = require('ms');
const pTimeout = require('p-timeout');
const pWaitFor = require('p-wait-for');
const pug = require('pug');
const puppeteer = require('puppeteer');
const render = require('koa-views-render');
const revHash = require('rev-hash');
const { gzip } = require('node-gzip');
// const { parse } = require('node-html-parser');

// dynamically import mermaid cli
let parseMMD;

import('@mermaid-js/mermaid-cli').then((obj) => {
  parseMMD = obj.parseMMD;
});

const admin = require('./admin');
const auth = require('./auth');
const myAccount = require('./my-account');
const otp = require('./otp');

const _ = require('#helpers/lodash');
const config = require('#config');
const policies = require('#helpers/policies');
const rateLimit = require('#helpers/rate-limit');
const parseMermaidQuery = require('#helpers/parse-mermaid-query');
const {
  developerDocs,
  nsProviders,
  platforms,
  thinUseCases,
  useCaseContent,
  useCaseRedirects,
  useCases
} = require('#config/utilities');
const { web } = require('#controllers');
const getAppDownloads = require('#helpers/get-app-downloads');
const { getAggregateRating } = require('#helpers/aggregate-rating');
const getFaqIndex = require('#helpers/get-faq-index');
const { getLatestTti, getSummaryTti } = require('#helpers/get-latest-tti');

const { filterFaqIndex, faqFilePathForLocale } = getFaqIndex;
const getFaqSchema = require('#helpers/get-faq-schema');
const { getLatestMailAppRelease } = require('#helpers/get-mail-app-releases');

const MAX_AGE = ms('1y') / 1000;

const filePath = path.join(config.views.root, '_tti.pug');

// The FAQ index and its structured data for /faq, per locale. Their Redis
// copies are about 1 MB together, too much to fetch and parse on every page
// view; the markdown changes only on deploy, which restarts the process, so
// the hour is only a guard (as in app/controllers/web/guides.js).
const faqMemo = new Map();

const router = new Router();

function hasSidebar(ctx, next) {
  ctx.state.hasSidebar = true;
  return next();
}

async function loadTtiSummary(ctx, next) {
  try {
    // most recent healthy sample (never blocks on the logs database once
    // cached; see helpers/get-latest-tti.js)
    ctx.state.tti = await getSummaryTti();
  } catch (err) {
    ctx.logger.error(err);
    ctx.state.tti = null;
  }

  return next();
}

router
  // status page crawlers often send `HEAD /` requests
  .get('/', (ctx, next) => {
    if (ctx.method === 'HEAD') {
      ctx.body = 'OK';
      return;
    }

    return next();
  })

  //
  // NOTE: we allow users to scan a QR code which links them to download a file
  //       (which lets them easily set up their accounts without having to type out config/ports)
  //
  // TODO: we should make this into a template and use it ourselves too
  //       <https://github.com/Monogramm/autodiscover-email-settings>
  //
  // iOS config download
  .get(
    '/c/:username.mobileconfig',
    rateLimit(20, 'config download'),
    web.mobileConfig
  )
  // K-9 config download
  .get('/c/:username.k9s', rateLimit(20, 'config download'), web.mobileConfig)

  // email client autodiscovery
  // <https://wiki.mozilla.org/Thunderbird:Autoconfiguration:ConfigFileFormat>
  .get('/mail/config-v1.1.xml', rateLimit(50, 'autoconfig'), web.autoconfig)
  .get(
    '/.well-known/autoconfig/mail/config-v1.1.xml',
    rateLimit(50, 'autoconfig'),
    web.autoconfig
  )
  // <https://learn.microsoft.com/en-us/exchange/client-developer/web-service-reference/pox-autodiscover-request-for-exchange>
  .post(
    '/autodiscover/autodiscover.xml',
    rateLimit(50, 'autodiscover'),
    web.autodiscover
  )
  // support GET as well for clients that don't POST
  .get(
    '/autodiscover/autodiscover.xml',
    rateLimit(50, 'autodiscover'),
    web.autodiscover
  )

  // ips
  .get('/ips.txt', web.ips)
  .get('/ips.json', web.ips)
  .get('/ips/hostnames.txt', web.ips)
  .get('/ips/hostnames.json', web.ips)
  .get('/ips/v4', web.ips)
  .get('/ips/v4.txt', web.ips)
  .get('/ips/v6', web.ips)
  .get('/ips/v6.txt', web.ips)
  .get('/ips/v4.json', web.ips)
  .get('/ips/v6.json', web.ips)
  // AI agent and API discovery documents
  // (AI Catalog 1.0, RFC 9727 API catalog, MCP server card)
  .get('/.well-known/ai-catalog.json', web.aiDiscovery.aiCatalog)
  .get('/.well-known/api-catalog', web.aiDiscovery.apiCatalog)
  .get('/.well-known/mcp/server-card.json', web.aiDiscovery.mcpServerCard)
  // sitemap
  .get('/sitemap.xml', web.sitemap)
  // feed
  .get('/blog/feed/atom', web.feed)
  .get('/blog/feed/rss', web.feed)
  .get('/blog/feed/json', web.feed)
  // calendar
  .get('/calendar.ics', web.calendar)
  // event feed
  .get('/event-feed', web.eventFeed, render('event-feed'))
  // report URI support (not locale specific)
  .post('/report', web.report)

  .post('/encrypt', rateLimit(50, 'encrypt'), web.encryptTxt)

  // (each check makes an outbound whois/RDAP lookup)
  .post(
    '/domain-availability',
    rateLimit(300, 'domain availability', ms('1h')),
    web.domainAvailability
  )
  // (each bulk check makes up to 50 outbound whois/RDAP lookups)
  .post(
    '/domain-availability/bulk',
    rateLimit(60, 'domain availability bulk', ms('1h')),
    web.domainAvailabilityBulk
  )

  // domain suggestions (protected by global rate limit)
  .post('/domain-suggestions', web.domainSuggestions)

  // domain connect
  .get('/domain-connect', render('domain-connect'))
  .post('/domain-connect', rateLimit(10, 'domain-connect'), web.domainConnect)

  // mermaid charts
  // TODO: once svg fixed we can use that instead
  // <https://github.com/mermaid-js/mermaid-cli/issues/632>
  .get('/mermaid.png', async (ctx, next) => {
    // in test environments we don't want to spawn the browser process
    if (config.env === 'test') return next();

    const mermaidQuery = parseMermaidQuery(ctx);
    let browser;
    try {
      const hash = revHash(`${mermaidQuery.theme}:${mermaidQuery.code}`);

      if (global.mermaid && global.mermaid[hash]) {
        ctx.type = 'image/png';
        ctx.set('Cache-Control', `public, max-age=${MAX_AGE}`);
        // <https://github.com/koajs/compress/blob/41d501bd5db02d810572cfe154088c5fa6fcb957/lib/index.js#L89-L90>
        ctx.set('Content-Encoding', 'gzip');
        if (!ctx.res.headersSent) ctx.res.removeHeader('Content-Length');
        ctx.body = global.mermaid[hash];
        return;
      }

      // attempt to find in redis cache a buffer
      try {
        const buffer = await pTimeout(
          ctx.client.getBuffer(`buffer-gzip-mermaid:${hash}`),
          1000
        );
        if (buffer) {
          if (!global.mermaid) global.mermaid = {};
          global.mermaid[hash] = buffer;
          ctx.type = 'image/png';
          ctx.set('Cache-Control', `public, max-age=${MAX_AGE}`);
          // <https://github.com/koajs/compress/blob/41d501bd5db02d810572cfe154088c5fa6fcb957/lib/index.js#L89-L90>
          ctx.set('Content-Encoding', 'gzip');
          if (!ctx.res.headersSent) ctx.res.removeHeader('Content-Length');
          ctx.body = buffer;
          return;
        }
      } catch (err) {
        ctx.logger.error(err);
      }

      if (!parseMMD)
        await pWaitFor(() => Boolean(parseMMD), { timeout: ms('15s') });

      browser = await puppeteer.launch();
      const svg = await parseMMD(browser, mermaidQuery.code, 'png', {
        viewport: {
          width: 3000,
          height: 3000,
          deviceScaleFactor: 2
        },
        mermaidConfig: {
          diagramPadding: 100,
          theme: mermaidQuery.theme
        },
        backgroundColor:
          mermaidQuery.theme === 'default' ? 'white' : 'transparent'
      });
      browser
        .close()
        .then()
        .catch((err) => ctx.logger.error(err));
      const compressed = await gzip(svg);
      if (!global.mermaid) global.mermaid = {};
      global.mermaid[hash] = compressed;
      ctx.type = 'image/png';
      ctx.set('Cache-Control', `public, max-age=${MAX_AGE}`);
      // <https://github.com/koajs/compress/blob/41d501bd5db02d810572cfe154088c5fa6fcb957/lib/index.js#L89-L90>
      ctx.set('Content-Encoding', 'gzip');
      if (!ctx.res.headersSent) ctx.res.removeHeader('Content-Length');
      // (the gzipped image, as the header above says and as a cached one is)
      ctx.body = compressed;
      // store buffer in cache
      try {
        await ctx.client.set(`buffer-gzip-mermaid:${hash}`, compressed);
      } catch (err) {
        ctx.logger.error(err);
      }
    } catch (err) {
      if (browser)
        browser
          .close()
          .then()
          .catch((err) => ctx.logger.error(err));
      ctx.logger.error(err);
      throw Boom.badRequest(ctx.translateError('UNKNOWN_ERROR'));
    }
  });

const localeRouter = new Router({ prefix: '/:locale' });

localeRouter
  // add HTTP Link header to GET requests
  // for canonical urls for search engines
  // <https://developers.google.com/search/docs/crawling-indexing/consolidate-duplicate-urls#rel-canonical-header-method>
  .use((ctx, next) => {
    if (ctx.method === 'GET')
      ctx.set('Link', `<${config.urls.web}${ctx.path}>; rel="canonical"`);

    return next();
  })

  // our Trustpilot rating, for the pages whose structured data carries it
  // and which show it (the home page and the alternatives pages, see
  // helpers/aggregate-rating.js and _schema.pug)
  .use(async (ctx, next) => {
    if (
      ctx.method === 'GET' &&
      (ctx.pathWithoutLocale === '/' ||
        ctx.pathWithoutLocale.includes('alternative'))
    )
      ctx.state.aggregateRating = await getAggregateRating(ctx.client);

    return next();
  })

  // locale specific sitemap
  .get('/sitemap.xml', web.sitemap)

  // encrypt domain txt record
  .get('/encrypt', render('encrypt'))
  .post('/encrypt', rateLimit(50, 'encrypt'), web.encryptTxt)
  // (each check makes an outbound whois/RDAP lookup)
  .post(
    '/domain-availability',
    rateLimit(300, 'domain availability', ms('1h')),
    web.domainAvailability
  )
  // (each bulk check makes up to 50 outbound whois/RDAP lookups)
  .post(
    '/domain-availability/bulk',
    rateLimit(60, 'domain availability bulk', ms('1h')),
    web.domainAvailabilityBulk
  )
  // domain suggestions (protected by global rate limit)
  .post('/domain-suggestions', web.domainSuggestions)
  // domain connect
  .get('/domain-connect', render('domain-connect'))
  .post('/domain-connect', rateLimit(10, 'domain-connect'), web.domainConnect)
  //
  // ips
  //
  .get('/ips', web.ips)
  .get('/ips.txt', web.ips)
  .get('/ips.json', web.ips)
  .get('/ips/hostnames.txt', web.ips)
  .get('/ips/hostnames.json', web.ips)
  .get('/ips/v4', web.ips)
  .get('/ips/v4.txt', web.ips)
  .get('/ips/v6', web.ips)
  .get('/ips/v6.txt', web.ips)
  .get('/ips/v4.json', web.ips)
  .get('/ips/v6.json', web.ips)

  // ubuntu one
  .get('/ubuntu', render('ubuntu'))
  .get('/kubuntu', render('ubuntu'))
  .get('/lubuntu', render('ubuntu'))
  .get('/edubuntu', render('ubuntu'))
  .get('/ubuntu-studio', render('ubuntu'))

  .get('/search', web.search)
  // svg dynamically generated og images
  // (any path that ends in one of these extensions, such as /en.png and
  // /en/faq.png; a regular expression route takes no locale prefix)
  .get(/^\/.*\.(png|svg|jpeg)$/i, web.generateOpenGraphImage)
  .get('/', loadTtiSummary, web.auth.homeOrDomains)
  .post(
    '/',
    web.myAccount.retrieveDomains,
    policies.ensureTurnstile,
    rateLimit(50, 'onboard'),
    web.onboard
  )

  .get('/tti', hasSidebar, async (ctx) => {
    try {
      ({ tti: ctx.state.tti, ttiChartData: ctx.state.ttiChartData } =
        await getLatestTti({ includeHistory: true }));
    } catch (err) {
      ctx.logger.error(err);
    }

    if (ctx.accepts('html')) {
      if (!ctx.state.tti)
        throw Boom.clientTimeout(ctx.translateError('WEBSITE_OUTAGE'));
      return ctx.render('time-to-inbox');
    }

    const html = pug.renderFile(filePath, { ...ctx.state, ctx });

    ctx.body = html;
  })

  // denylist removal (only 5 requests per 24 hours and removal is instant for paid users)
  .get(
    '/denylist',
    policies.ensureLoggedIn,
    policies.ensureOtp,
    web.myAccount.ensureNotBanned,
    render('denylist')
  )
  .post(
    '/denylist',
    policies.ensureLoggedIn,
    policies.ensureOtp,
    web.myAccount.ensureNotBanned,
    policies.ensureTurnstile,
    web.denylist.validate,
    rateLimit(5, 'denylist'),
    web.denylist.remove
  )
  // recipient verification
  // A wildcard captures everything including forward slashes in encrypted token
  .get('/v/{*text}', web.recipientVerification)
  // one-click unsubscribe (RFC 8058)
  // supports both GET (user clicks link) and POST (mail client one-click)
  .get('/unsubscribe/:token', rateLimit(50, 'unsubscribe'), web.unsubscribe)
  .post('/unsubscribe/:token', rateLimit(50, 'unsubscribe'), web.unsubscribe)
  // calendar invite responses (RFC 6638 iMIP)
  // supports both GET (display confirmation) and POST (process response)
  .get(
    '/calendar/respond/:response/:token',
    rateLimit(50, 'calendar-response'),
    web.calendarResponse.showResponsePage
  )
  .post(
    '/calendar/respond/:response/:token',
    rateLimit(50, 'calendar-response'),
    web.calendarResponse.processResponse
  )
  .get('/calendar/response-success', render('calendar-response-success'))
  .get('/dashboard', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/my-account'));
  })
  .get('/features', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/private-business-email'));
  })
  .get('/rfc', (ctx) => {
    ctx.status = 301;
    ctx.redirect(
      ctx.state.l(
        '/blog/docs/email-protocols-rfc-compliance-imap-smtp-pop3-comparison'
      )
    );
  })
  .get('/pricing', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/private-business-email'));
  })
  .get('/gmail-alternative', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/gmail-alternative-open-source'));
  })
  .get(['/proton-alternative', '/protonmail-alternative'], (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/protonmail-alternative-open-source'));
  })
  .get('/fastmail-alternative', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/fastmail-alternative-cheaper'));
  })
  .get(['/zoho-alternative', '/zoho-mail-alternative'], (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/zoho-mail-alternative-open-source'));
  })
  .get('/postmark-alternative', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/postmark-alternative-open-source'));
  })
  .get('/improvmx-alternative', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/improvmx-alternative-better-features'));
  })
  .get('/icloud-alternative', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/icloud-email-alternative'));
  })
  .get('/outlook-alternative', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/outlook-alternative-open-source'));
  })
  .get('/office365-alternative', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/office365-alternative-cheaper'));
  })
  .get('/yahoo-alternative', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/yahoo-mail-alternative-business'));
  })
  .get(['/tuta-alternative', '/tutanota-alternative'], (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/tutanota-alternative-open-source'));
  })
  .get(
    '/private-business-email',
    web.myAccount.retrieveDomains,
    web.myAccount.sortedDomains,
    loadTtiSummary,
    render('pricing')
  )
  // Answers the help form's "related FAQ answers" list as someone types their
  // message. Public, like the FAQ itself; the help form that calls it is not.
  .get(
    '/faq/suggest.json',
    rateLimit(60, 'faq_suggest', ms('1m')),
    web.faqSuggest
  )
  .get(
    '/faq',
    // hasSidebar is gone: the page carries its own topic rail and scroll spy
    // (faq-search.js), and that flag would also turn on bootstrap's scrollspy.
    // The navbar still goes full width (isContainerFluid) so its wordmark
    // lines up with the rail at the top left, as on articles.
    async (ctx, next) => {
      ctx.state.isContainerFluid = true;
      // Load FAQ structured data (JSON-LD) from Redis cache or parse from
      // markdown: the locale's own, as the page shows (it was always the
      // English questions, also on /de/faq). None for a search (?q=), whose
      // page shows only the answers that match.
      // (both are kept per process and per locale, see faqMemo)
      const hit = faqMemo.get(ctx.locale);
      const memo =
        hit && hit.expires > Date.now()
          ? hit
          : { expires: Date.now() + ms('1h') };
      if (!isSANB(ctx.query.q))
        try {
          ctx.state.faqSchemaData =
            memo.schema ||
            (await getFaqSchema(
              ctx.client,
              faqFilePathForLocale(config.views.root, ctx.locale),
              ctx.logger,
              ctx.locale
            ));
          // (an empty one, from a file that could not be read, is not kept)
          if (ctx.state.faqSchemaData?.mainEntity?.length > 0)
            memo.schema = ctx.state.faqSchemaData;
        } catch (err) {
          ctx.logger.error(err);
        }

      // Set unconditionally, before the branch. web.onboard further down this
      // chain re-renders this same view itself with pug.renderFile(ctx.state),
      // so the view needs `faq` on that path too, not only on the one that
      // calls ctx.render here.
      try {
        const index =
          memo.index ||
          (await getFaqIndex(ctx.client, config.views.root, ctx.locale));
        memo.index = index;
        // `q` is what the search form submits with JavaScript off. Filtering
        // here means that request returns a narrowed page rather than the
        // whole list with a prefilled box that looks broken.
        ctx.state.faq = isSANB(ctx.query.q)
          ? filterFaqIndex(index, ctx.query.q)
          : index;
      } catch (err) {
        ctx.logger.error(err);
        ctx.state.faq = { categories: [], total: 0 };
      }

      if (memo.schema || memo.index) faqMemo.set(ctx.locale, memo);

      // The rest of the chain exists for the onboarding form, which arrives
      // with a domain or email in the query. A plain read, including a
      // search, renders straight away and skips the domain lookup.
      const queryKeys = Object.keys(ctx.query);
      const isPlainRead =
        queryKeys.length === 0 ||
        (queryKeys.length === 1 && queryKeys[0] === 'q');

      if (isPlainRead && !ctx.isAuthenticated()) return ctx.render('faq');

      return next();
    },
    web.myAccount.retrieveDomains,
    web.onboard,
    web.faq
  )
  .post(
    '/faq',
    web.myAccount.retrieveDomains,
    policies.ensureTurnstile,
    rateLimit(50, 'onboard'),
    web.onboard,
    web.auth.parseReturnOrRedirectTo,
    web.faq
  )
  .get('/api', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/email-api'));
  })
  .get('/mcp', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/blog/docs/mcp'));
  })
  .get('/email-forwarding-api', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/email-api'));
  })
  .get('/email-api', web.api)
  .get(
    '/help',
    policies.ensureLoggedIn,
    policies.ensureOtp,
    web.myAccount.ensureNotBanned,
    render('help')
  )
  .post(
    '/help',
    policies.ensureLoggedIn,
    policies.ensureOtp,
    web.myAccount.ensureNotBanned,
    policies.ensureTurnstile,
    rateLimit(3, 'help'),
    web.help
  )
  .get('/about', hasSidebar, render('about'))
  .get('/press', hasSidebar, render('press'))
  .get('/security', hasSidebar, render('security'))
  .get(
    '/domain-registration',
    web.myAccount.retrieveDomains,
    web.onboard,
    render('domain-registration')
  )
  .get('/free-disposable-addresses', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/disposable-addresses'));
  })
  .get(
    '/disposable-addresses',
    web.myAccount.retrieveDomains,
    web.onboard,
    render('disposable-addresses')
  )
  .get(
    '/reserved-email-addresses',
    web.reservedEmailAddresses,
    web.myAccount.retrieveDomains,
    web.onboard,
    render('reserved-email-addresses')
  )
  .get('/encrypted-email', (ctx) => {
    ctx.status = 301;
    ctx.redirect(
      ctx.state.l('/blog/docs/best-quantum-safe-encrypted-email-service')
    );
  })
  .get(
    '/free-email-webhooks',
    web.myAccount.retrieveDomains,
    web.onboard,
    render('free-email-webhooks')
  )
  .get(
    '/email-forwarding-regex-pattern-filter',
    web.myAccount.retrieveDomains,
    web.onboard,
    render('email-forwarding-regex-pattern-filter')
  )
  // The desktop and mobile app downloads, built from the latest release of
  // forwardemail/mail.forwardemail.net. The release is already polled and
  // cached in redis for the app update websocket, so this reads that cache
  // rather than adding traffic against the github rate limit. If the fetch
  // or the cache is unavailable the page still renders, with every download
  // pointing at the release page on github instead of straight at a file.
  //
  // With ?auto_detect (what the QR codes on the website hold) a phone is
  // sent on to its store. Any other device gets the page, which goes to the
  // install steps of its system (see assets/js/download.js).
  .get('/download', async (ctx) => {
    if (ctx.query.auto_detect !== undefined) {
      const store = getAppDownloads.getMobileStore(ctx.get('User-Agent'));
      if (store) return ctx.redirect(store.url);
    }

    ctx.state.appQrCode = await getAppDownloads.getQrCode();
    ctx.state.appStores = getAppDownloads.STORES;

    let release = null;
    try {
      release = await getLatestMailAppRelease({ client: ctx.client });
    } catch (err) {
      ctx.logger.error(err);
    }

    ctx.state.downloads = getAppDownloads(release);
    return ctx.render('download');
  })
  .get('/self-hosted', render('self-hosted'))
  // self-hosted mail server behind CGNAT (see tools/mail-server-tunnel)
  .get('/starlink', render('starlink'))
  .get(
    '/guides/self-hosted-mail-server-behind-cgnat',
    render('guides/self-hosted-mail-server-behind-cgnat')
  )
  .get('/resources', render('resources'))
  .get('/guides', render('guides'))
  .get('/projects', render('projects'))
  // feed
  .get('/blog/feed/atom', web.feed)
  .get('/blog/feed/rss', web.feed)
  .get('/blog/feed/json', web.feed)
  // calendar
  .get('/calendar.ics', web.calendar)
  // event feed
  .get('/event-feed', web.eventFeed, render('event-feed'))
  .get('/blog/docs', render('docs'))
  .get('/guides/send-mail-as-using-gmail', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/guides/send-mail-as-gmail-custom-domain'));
  })
  .get(
    '/guides/send-email-with-custom-domain-smtp',
    web.guides.sendEmailWithCustomDomainSMTP,
    render('guides/send-email-with-custom-domain-smtp')
  )
  .get(
    '/guides/send-mail-as-gmail-custom-domain',
    web.guides.sendMailAs,
    render('guides/send-mail-as-using-gmail')
  )
  .get(
    '/guides/smtp-integration',
    web.onboard,
    hasSidebar,
    render('guides/smtp-integration')
  )
  .get(
    '/guides/port-25-blocked-by-isp-workaround',
    web.onboard,
    hasSidebar,
    render('guides/port-25-blocked-by-isp-workaround')
  )
  .get(
    '/guides/nas-email-notifications-smtp-setup-guide-synology-qnap-truenas',
    hasSidebar,
    render(
      'guides/nas-email-notifications-smtp-setup-guide-synology-qnap-truenas'
    )
  )
  .get(
    '/guides/printer-camera-fax-scanner-email-smtp-setup-guide-tls-compatibility',
    hasSidebar,
    render(
      'guides/printer-camera-fax-scanner-email-smtp-setup-guide-tls-compatibility'
    )
  )
  .get(
    '/guides/raspberry-pi-ftp-server-email-relay-security-camera',
    hasSidebar,
    render('guides/raspberry-pi-ftp-server-email-relay-security-camera')
  )
  .get(
    '/guides/newsletter-with-listmonk',
    hasSidebar,
    render('guides/newsletter-with-listmonk')
  )
  .get(
    '/guides/selfhosted-on-debian',
    hasSidebar,
    render('guides/selfhosted-on-debian')
  )
  .get(
    '/guides/selfhosted-on-ubuntu',
    hasSidebar,
    render('guides/selfhosted-on-ubuntu')
  )
  .get('/donate', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/'));
  })
  .get('/terms', hasSidebar, render('terms'))
  .get('/gdpr', hasSidebar, render('gdpr'))
  .get('/dpa', hasSidebar, render('dpa'))
  .get('/report-abuse', hasSidebar, render('report-abuse'))
  .get('/privacy', hasSidebar, render('privacy'))
  .get('/open-startup', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/'));
  })
  .get('/forgot-password', policies.ensureLoggedOut, render('forgot-password'))
  .post(
    '/forgot-password',
    policies.ensureLoggedOut,
    policies.ensureTurnstile,
    rateLimit(10, 'forgot password'),
    web.auth.forgotPassword
  )
  .get(
    // one-time alias password link (see helpers/alias-password-link.js)
    '/ap/:token',
    rateLimit(20, 'regenerate alias password'),
    web.regenerateAliasPassword
  )
  .post(
    // the button of the page that a link for emailed instructions opens
    '/ap/:token',
    rateLimit(20, 'regenerate alias password'),
    web.regenerateAliasPassword
  )
  .get(
    // previous link format (it carried the encrypted password in the URL);
    // no longer accepted, always answers "link expired or invalid"
    '/ap/:domain_id/:alias_id/{*password}',
    rateLimit(20, 'regenerate alias password'),
    web.regenerateAliasPassword
  )
  .get(
    '/reset-password/:token',
    web.auth.logoutBeforeReset,
    render('reset-password')
  )
  .post(
    '/reset-password/:token',
    web.auth.logoutBeforeReset,
    policies.ensureTurnstile,
    rateLimit(10, 'reset password'),
    web.auth.resetPassword
  )
  .get(
    config.verifyRoute,
    policies.ensureLoggedIn,
    web.auth.parseReturnOrRedirectTo,
    rateLimit(10, 'verify'),
    web.auth.verify
  )
  .post(
    config.verifyRoute,
    policies.ensureLoggedIn,
    web.auth.parseReturnOrRedirectTo,
    rateLimit(10, 'verify'),
    web.auth.verify
  )
  .get('/logout', web.auth.logout)
  .get(
    config.loginRoute,
    web.auth.parseReturnOrRedirectTo,
    web.auth.registerOrLogin
  )
  .post(
    config.loginRoute,
    policies.ensureTurnstile,
    rateLimit(50, 'login'),
    web.auth.login
  )
  .get('/signup', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/register'));
  })
  .get(
    '/register',
    policies.ensureLoggedOut,
    web.auth.parseReturnOrRedirectTo,
    web.auth.registerOrLogin
  )
  .post(
    '/register',
    policies.ensureLoggedOut,
    policies.ensureTurnstile,
    rateLimit(10, 'create user'),
    web.auth.register
  );

for (const route of Object.keys(useCases)) {
  localeRouter.get(
    route,
    web.myAccount.retrieveDomains,
    web.myAccount.sortedDomains,
    (ctx, next) => {
      // A page that is only a headline (see `thinUseCases`) is canonical to
      // /private-business-email unless it has content of its own (see
      // `useCaseContent`); every other use case is its own canonical page
      const hasOwnContent =
        !thinUseCases.has(route) || Boolean(useCaseContent[route]);

      ctx.state.canonical = hasOwnContent
        ? `${config.urls.web}/${ctx.locale}${ctx.pathWithoutLocale}`
        : `${config.urls.web}/${ctx.locale}/private-business-email`;

      return next();
    },
    loadTtiSummary,
    render('pricing')
  );
}

// the fourteen other pages each noun used to have
for (const [from, to] of Object.entries(useCaseRedirects)) {
  localeRouter.get(from, (ctx) => {
    ctx.status = 301;
    ctx.redirect(`${ctx.state.l(to)}${ctx.search}`);
  });
}

for (const doc of developerDocs) {
  // legacy redirect
  localeRouter.get(doc.slug.replace('/blog/docs', '/docs'), (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l(doc.slug));
  });
  localeRouter.get(
    doc.slug,
    (ctx, next) => {
      if (doc.hasSidebar) ctx.state.hasSidebar = true;
      if (doc.ogImage) ctx.state.ogImage = ctx.state.manifest(doc.ogImage);
      return next();
    },
    render(doc.slug.replace('/blog/', ''))
  );
}

localeRouter.get('/docs/nodejs-spam-filter-contact-form', (ctx) => {
  ctx.status = 301;
  ctx.redirect(ctx.state.l('/blog/docs/best-email-spam-protection-filter'));
});

if (platforms.length > 0) {
  // legacy redirect
  localeRouter.get('/open-source', (ctx) => {
    ctx.status = 301;
    ctx.redirect(ctx.state.l('/blog/open-source'));
  });
  localeRouter.get('/blog/open-source', render('open-source'));
}

for (const [x, platform] of platforms.entries()) {
  // legacy redirect
  localeRouter.get(`/open-source/${dashify(platform)}-email-server`, (ctx) => {
    ctx.status = 301;
    ctx.redirect(
      ctx.state.l(`/blog/open-source/${dashify(platform)}-email-server`)
    );
  });
  localeRouter.get(
    `/blog/open-source/${dashify(platform)}-email-server`,
    (ctx, next) => {
      // override open graph to arbitrarily update publish time
      ctx.state.publishedISOString = dayjs()
        .startOf('day')
        .subtract(x, 'days')
        .toISOString();
      ctx.state.platform = platform;
      return next();
    },
    render('open-source')
  );
  // legacy redirect
  localeRouter.get(`/open-source/${dashify(platform)}-email-clients`, (ctx) => {
    ctx.status = 301;
    ctx.redirect(
      ctx.state.l(`/blog/open-source/${dashify(platform)}-email-clients`)
    );
  });
  localeRouter.get(
    `/blog/open-source/${dashify(platform)}-email-clients`,
    (ctx, next) => {
      // override open graph to arbitrarily update publish time
      ctx.state.publishedISOString = dayjs()
        .startOf('day')
        .subtract(x, 'days')
        .toISOString();
      ctx.state.platform = platform;
      return next();
    },
    render('open-source')
  );
}

// YouTube warns "site may be harmful" if it has a dot extension
// (e.g. "domains.com" -> "domains-com")
localeRouter.get('/guides/domains.com', (ctx) => {
  ctx.status = 301;
  ctx.redirect(ctx.state.l('/guides/domains-com'));
});
localeRouter.get('/guides/name.com', (ctx) => {
  ctx.status = 301;
  ctx.redirect(ctx.state.l('/guides/name-com'));
});

for (const [x, provider] of nsProviders.entries()) {
  localeRouter.get(
    `/guides/${provider.slug}`,
    (ctx, next) => {
      // override open graph to arbitrarily update publish time
      ctx.state.publishedISOString = dayjs()
        .startOf('day')
        .subtract(x, 'days')
        .toISOString();

      // set open graph data
      if (provider.video) ctx.state.video = provider.video;
      if (provider.gif) ctx.state.gif = provider.gif;

      /*
      // dynamically load the DNS Management by Registrar table from FAQ
      try {
        const html = pug.renderFile(
          path.join(config.views.root, 'faq', 'index.pug'),
          // make flash a noop so we don't interfere with messages/session
          {
            ...ctx.state,
            flash() {
              return {};
            }
          }
        );

        // expose it to the view
        const root = parse(html);
        ctx.state.modalFAQTable = root.querySelector(
          '#table-dns-management-by-registrar'
        ).outerHTML;
      } catch (err) {
        ctx.logger.error(err);
      }
      */

      return next();
    },
    render('guides/provider')
  );
}

localeRouter.get('/blog/best-email-service', (ctx) => {
  return ctx.render('compare', { alternatives: config.alternatives });
});

localeRouter.get('/blog/best-private-email-service', (ctx) => {
  // sort by oss
  const alts = [];
  for (let i = 0; i < config.alternatives.length; i++) {
    const alt = { ...config.alternatives[i] };
    if (!alt.e2ee && !alt.openpgp && !alt.wkd) continue;
    alts.push(alt);
  }

  ctx.state.alternatives = alts;
  return ctx.render('compare');
});

localeRouter.get('/blog/best-open-source-email-service', (ctx) => {
  // sort by oss
  const alts = [];
  for (let i = 0; i < config.alternatives.length; i++) {
    const alt = { ...config.alternatives[i] };
    if (!alt.oss) continue;
    alts.push(alt);
  }

  ctx.state.alternatives = alts;
  return ctx.render('compare');
});

localeRouter.get('/blog/best-transactional-email-service', (ctx) => {
  // sort by transactional (api)
  const alts = [];
  for (let i = 0; i < config.alternatives.length; i++) {
    const alt = { ...config.alternatives[i] };
    if (!alt.api) continue;
    if (alt.smtp === 'Requires 3rd party') continue;
    alts.push(alt);
  }

  ctx.state.alternatives = alts;
  return ctx.render('compare');
});

localeRouter.get('/blog/best-email-api-developer-service', (ctx) => {
  // sort by transactional (api)
  const alts = [];
  for (let i = 0; i < config.alternatives.length; i++) {
    const alt = { ...config.alternatives[i] };
    if (!alt.api) continue;
    if (alt.smtp === 'Requires 3rd party') continue;
    alts.push(alt);
  }

  ctx.state.alternatives = alts;
  return ctx.render('compare');
});

localeRouter.get('/blog/best-email-spam-filtering-service', (ctx) => {
  // sort by spam filter only (api)
  const alts = [];
  for (let i = 0; i < config.alternatives.length; i++) {
    const alt = { ...config.alternatives[i] };
    if (alt.name === 'Forward Email') {
      alts.push(alt);
    } else if (
      alt.smtp === 'Requires 3rd party' &&
      alt.imap === 'Requires 3rd party' &&
      alt.pop3 === 'Requires 3rd party'
    ) {
      alts.push(alt);
    }
  }

  ctx.state.alternatives = alts;
  return ctx.render('compare');
});

for (let x = 0; x < config.alternatives.length; x++) {
  const alternative = config.alternatives[x];
  localeRouter.get(`/blog/best-${alternative.slug}-alternative`, (ctx) => {
    // sort and push to top (below FE)
    const alts = [];
    for (let i = 0; i < config.alternatives.length; i++) {
      const alt = { ...config.alternatives[i] };
      alt._key = `${
        alt.name === alternative.name || alt.name === 'Forward Email'
          ? '0'
          : '1'
      }_${i}`;
      if (alt.name === alternative.name) alt.comparison = true;

      alts.push(alt);
    }

    let sample;
    if (x < 3) {
      sample = 'Top';
    } else if (x < 6) {
      sample = 'Best';
    } else if (x < 9) {
      sample = 'Top-Rated';
    } else if (x < 12) {
      sample = 'Most Popular';
    } else if (x < 15) {
      sample = 'Highest-Rated';
    } else if (x < 18) {
      sample = 'Greatest';
    } else if (x < 21) {
      sample = 'Amazing';
    } else if (x < 24) {
      sample = 'Excellent';
    } else if (x < 27) {
      sample = 'Favorited';
    } else if (x < 30) {
      sample = 'Notable';
    } else if (x < 33) {
      sample = 'Leading';
    } else if (x < 36) {
      sample = 'Outstanding';
    } else if (x < 39) {
      sample = 'Important';
    } else if (x < 41) {
      sample = 'Mighty';
    } else if (x < 44) {
      sample = 'Best';
    } else {
      sample = 'Top';
    }

    // override open graph to arbitrarily update publish time
    ctx.state.publishedISOString = dayjs()
      .startOf('day')
      .subtract(x, 'days')
      .toISOString();

    ctx.state.meta.title = ctx.state.t(
      '<span class="notranslate">%d</span> <span class="notranslate">%s</span> <span class="notranslate">%s</span> Alternatives in <span class="notranslate">%s</span>',
      config.alternatives.length - 1,
      ctx.state.t(sample),
      alternative.name,
      dayjs().format('YYYY')
    );

    ctx.state.meta.description = ctx.state.t(
      'Explore the <span class="notranslate">%d</span> <span class="notranslate">%s</span> alternatives to <span class="notranslate">%s</span> email service. Side-by-side feature comparison, pricing analysis, privacy review, and screenshots to find your ideal email provider.',
      config.alternatives.length - 1,
      ctx.state.t(sample.toLowerCase()),
      alternative.name
    );

    ctx.state.alternativeTo = alternative.name;
    ctx.state.alternatives = _.sortBy(alts, '_key');
    return ctx.render('compare');
  });
  for (const a of config.alternatives) {
    if (a.name === alternative.name) continue;
    localeRouter.get(
      `/blog/${alternative.slug}-vs-${a.slug}-email-service-comparison`,
      (ctx) => {
        ctx.state.meta.title = ctx.state.t(
          `<span class="notranslate">%s</span> vs <span class="notranslate">%s</span> Comparison (<span class="notranslate">%s</span>)`,
          alternative.name,
          a.name,
          dayjs().format('YYYY')
        );

        ctx.state.meta.description = ctx.state.t(
          `Compare <span class="notranslate">%s</span> vs <span class="notranslate">%s</span> email services. In-depth analysis of features, pricing, security, privacy, and storage to find the best email provider for your needs.`,
          alternative.name,
          a.name
        );

        // sort and push to top (below FE)
        const alts = [];
        for (let i = 0; i < config.alternatives.length; i++) {
          const alt = { ...config.alternatives[i] };
          if (alt.name === alternative.name || alt.name === a.name)
            alt.comparison = true;
          if (!alt.comparison) continue;
          alt._key = alt.name === alternative.name ? 0 : 1;
          alts.push(alt);
        }

        ctx.state.alternativeTo = alternative.name;
        ctx.state.alternatives = _.sortBy(alts, '_key');
        ctx.state.comparison = true;
        return ctx.render('compare');
      }
    );
  }
}

localeRouter.use(myAccount.routes()).use(admin.routes()).use(otp.routes());

router.use(auth.routes()).use(localeRouter.routes());

module.exports = router;
