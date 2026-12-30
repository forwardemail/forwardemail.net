/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { isIP } = require('node:net');

const Boom = require('@hapi/boom');
const dayjs = require('dayjs-with-plugins');
const isFQDN = require('is-fqdn');
const isSANB = require('is-string-and-not-blank');
const paginate = require('koa-ctx-paginate');
const revHash = require('rev-hash');
const ms = require('ms');
const { getLogSpamReport } = require('./report-log-spam');
const _ = require('#helpers/lodash');
const filterLogForViewer = require('#helpers/filter-log-for-viewer');
const isEmail = require('#helpers/is-email');

const config = require('#config');
const emailHelper = require('#helpers/email');
const getLogsCsv = require('#helpers/get-logs-csv');
const parseRootDomain = require('#helpers/parse-root-domain');
const getAllowedSort = require('#helpers/get-allowed-sort');
const getOneClickUnsubscribeUrl = require('#helpers/get-one-click-unsubscribe-url');
const {
  getFilterUrl,
  isResponseCode,
  parseDateRange,
  parseResponseCodes
} = require('#helpers/list-filters');
const { Aliases, Logs } = require('#models');

const SIXTY_SECONDS = ms('60s');
const LOG_SORT_FIELDS = new Set([
  'created_at',
  'meta.info.messageSize',
  'meta.info.deliveryTime',
  'err.responseCode'
]);

async function listLogs(ctx) {
  //
  // NOTE: this is a safeguard since logs are sensitive
  //
  if (!ctx.isAuthenticated())
    throw Boom.badRequest(ctx.translateError('LOGIN_REQUIRED'));

  //
  // FIX: Normalize URL parameters for consistency
  // Email links use 'response_code' (singular) but UI uses 'response_codes' (plural)
  // This ensures both work correctly with the filter logic
  //
  if (isSANB(ctx.query.response_code) && !ctx.query.response_codes) {
    ctx.query.response_codes = ctx.query.response_code;
  }

  const domains = new Set();

  //
  // this is some extra dummy-proofing in case user manually is typing in the URL bar
  // and this supports both strings and arrays in ?domain or ?domains with FQDN's
  //
  for (const str of ['domain', 'domains']) {
    if (isSANB(ctx.query[str])) {
      for (const domain of ctx.query[str].split(',')) {
        if (isSANB(domain) && isFQDN(domain)) domains.add(domain.toLowerCase());
      }
    } else if (Array.isArray(ctx.query[str])) {
      for (const domain of ctx.query[str]) {
        if (isSANB(domain) && isFQDN(domain)) domains.add(domain.toLowerCase());
      }
    }
  }

  const filteredDomains =
    domains.size > 0
      ? ctx.state.domains.filter(
          (d) => d.plan !== 'free' && domains.has(d.name)
        )
      : ctx.state.domains.filter((d) => d.plan !== 'free');

  //
  // the query is an $or query with either filtered domains that the user is an admin of
  // or filtered domains along with RCPT TO matches
  //
  let query = {};

  const adminDomains = filteredDomains.filter((d) => d.group === 'admin');

  //
  // go through all domains that the user is not an admin of
  // and add those respective aliases as an $or query for logs
  // (e.g. this allows global vanity domain logs for the user)
  //
  const nonAdminDomains = filteredDomains.filter((d) => d.group !== 'admin');
  // KEEP: Required for BCC/RCPT filtering security features
  const nonAdminDomainsToAliases = {};

  if (nonAdminDomains.length > 0) {
    const aliases = await Aliases.find({
      user: ctx.state.user._id,
      domain: {
        $in: nonAdminDomains.map((d) => d._id)
      }
    })
      .select('name domain created_at')
      .lean()
      .exec();

    if (aliases.length > 0) {
      const $or = [];
      if (adminDomains.length > 0)
        $or.push({
          domains: { $in: adminDomains.map((d) => d._id) }
        });
      for (const alias of aliases) {
        if (!alias.domain) continue;

        // safeguard since non-admins should never be able to create a catch-all
        if (alias.name === '*') continue;

        // safeguard since non-admins should never be able to create a regex
        if (alias.name.startsWith('/')) continue;

        const domain = nonAdminDomains.find(
          (d) => d.id === alias.domain.toString()
        );

        if (!domain) continue;

        // KEEP: Required for BCC/RCPT filtering
        if (!nonAdminDomainsToAliases[domain.id])
          nonAdminDomainsToAliases[domain.id] = [];

        nonAdminDomainsToAliases[domain.id].push(
          `${alias.name}@${domain.name}`
        );

        $or.push({
          domains: { $in: [domain._id] },
          keywords: { $in: [revHash(`${alias.name}@${domain.name}`)] },
          // (logs from before the alias are of whoever had the name before)
          ...(alias.created_at
            ? { created_at: { $gte: alias.created_at } }
            : {})
        });
      }

      if ($or.length > 0) query = { $or };
    } else if (adminDomains.length > 0) {
      query.domains = {
        $in: adminDomains.map((d) => d._id)
      };
    }
  } else if (adminDomains.length > 0) {
    query.domains = {
      $in: adminDomains.map((d) => d._id)
    };
  }

  // safeguard
  if (_.isEmpty(query))
    throw Boom.badRequest(ctx.translateError('NO_RESULTS_FOUND'));

  // the logs the user can see, before any search or filter is added
  const scope = { ...query };

  //
  // exclude DMARC reports from the logs listing
  // (DMARC reports are shown on the dedicated DMARC Reports page instead)
  //
  query.is_dmarc_report = { $ne: true };

  let subject;
  let date;

  const searchKeywords = new Set();

  if (isSANB(ctx.query.q)) {
    const q = ctx.query.q.trim();
    if (isEmail(q)) {
      const email = q.toLowerCase();
      const [username, domain] = email.toLowerCase().split('@');
      if (username.includes('+')) {
        const [str] = username.split('+');
        searchKeywords.add(revHash(`${str}@${domain}`));
      } else {
        searchKeywords.add(revHash(email));
      }
    } else if (isFQDN(q)) {
      const domain = q.toLowerCase();
      searchKeywords.add(revHash(domain));
      searchKeywords.add(revHash(parseRootDomain(domain)));
    } else if (isIP(q)) {
      searchKeywords.add(revHash(q));
    } else if (
      // M/Y or M/D/YY
      ([2, 3].includes(q.split('/').filter((s) => /^\d+$/.test(s)).length) ||
        // M-D or M-D-YY
        [2, 3].includes(q.split('-').filter((s) => /^\d+$/.test(s)).length) ||
        // M.D.YY
        [2, 3].includes(q.split('.').filter((s) => /^\d+$/.test(s)).length)) &&
      dayjs(q).isValid()
    ) {
      //
      // NOTE: the default year if only 2 length is going to be 2001 due to this issue
      //       <https://github.com/iamkun/dayjs/issues/1251>
      //       <https://github.com/iamkun/dayjs/issues/1251#issuecomment-1136995011>
      //
      // string must have either two "/", "-", or "."
      // and at least split into 3 digit-only keys
      // if user is searching for a date
      date = dayjs(q).startOf('day');
      if (date.year() === 2001) date = date.set('year', dayjs().year());
      else if (date.year() > dayjs().year())
        date = date.set('year', dayjs().year());
      // if the date is more than log retention days ago and year is different
      // then set the year to the current year
      // (this is mainly useful for when a new year passes and users still typing in the same year from before)
      // (e.g. it's 1/1/24 and they search 1/1/23)
      if (dayjs().diff(date, 'ms') > ms(config.logRetention))
        date = date.set('year', dayjs().year());
      date = date.toDate();
    } else {
      // NOTE: user's cannot search for dates by themselves in subject line
      subject = q;
    }
  }

  if (searchKeywords.size > 0) {
    if (query.$or) {
      query = {
        $and: [
          {
            $or: query.$or
          },
          {
            keywords: {
              $in: [...searchKeywords]
            }
          }
        ]
      };
    } else {
      query.keywords = {
        $in: [...searchKeywords]
      };
    }
  }

  //
  // if we have to query by date then query against
  // both `created_at` and the `date` header if one exists
  //
  if (date) {
    if (query.$or) {
      query = {
        $and: [
          {
            $or: query.$or
          },
          {
            created_at: {
              $gte: date,
              $lte: dayjs(new Date(date)).endOf('day').toDate()
            }
          }
        ]
      };
    } else if (query.$and) {
      query.$and.push({
        created_at: {
          $gte: date,
          $lte: dayjs(new Date(date)).endOf('day').toDate()
        }
      });
    } else {
      query.created_at = {
        $gte: date,
        $lte: dayjs(new Date(date)).endOf('day').toDate()
      };
    }
  }

  //
  // Date range filtering via start_date and end_date query parameters
  // Supports ISO 8601 format (e.g., 2024-01-15) or common date formats
  //
  // (in the time zone the Date column is shown in)
  //
  const dateRangeFilter = parseDateRange(
    ctx.query.start_date,
    ctx.query.end_date,
    ctx.state.user.timezone
  );

  // Apply date range filter if either start_date or end_date is provided
  if (dateRangeFilter) {
    if (query.$or) {
      query = {
        $and: [{ $or: query.$or }, { created_at: dateRangeFilter }]
      };
    } else if (query.$and) {
      query.$and.push({ created_at: dateRangeFilter });
    } else {
      query.created_at = dateRangeFilter;
    }
  }

  //
  // FIX: Use MongoDB $regex for subject search instead of in-memory filtering
  // This is the key performance fix - the in-memory approach was causing timeouts
  // for users with 200-300K logs
  //
  if (isSANB(subject)) {
    const regexCondition = {
      $or: [
        {
          subject: {
            $regex: new RegExp(_.escapeRegExp(subject), 'i')
          }
        },
        {
          text_message: {
            $regex: new RegExp(_.escapeRegExp(subject), 'i')
          }
        }
      ]
    };

    if (query.$or) {
      query = {
        $and: [
          {
            $or: query.$or
          },
          regexCondition
        ]
      };
    } else if (query.$and) {
      query.$and.push(regexCondition);
    } else {
      query = {
        $and: [query, regexCondition]
      };
    }
  }

  // response_code -> 'err.responseCode'
  // Supports multiple codes via comma-separated string or array (e.g., ?response_codes=421,450,550)
  // NOTE: response_code (singular) is already normalized to response_codes above
  const responseCodesToFilter = parseResponseCodes(ctx.query);
  ctx.state.selectedResponseCodes = responseCodesToFilter;

  if (responseCodesToFilter.length > 0) {
    const $or = [
      { 'err.responseCode': { $in: responseCodesToFilter } },
      // (a member sees the code of their own bounce, see filter-log-for-viewer)
      { 'err.bounces.err.responseCode': { $in: responseCodesToFilter } }
    ];
    // (delivered logs are shown with a 250 response, and webhooks with 200)
    if (responseCodesToFilter.includes(250))
      $or.push({ message: 'delivered', 'meta.is_webhook': { $ne: true } });
    if (responseCodesToFilter.includes(200))
      $or.push({ message: 'delivered', 'meta.is_webhook': true });
    const codeFilter = { $or };

    if (query.$or) {
      query = {
        $and: [
          {
            $or: query.$or
          },
          codeFilter
        ]
      };
    } else if (query.$and) {
      query.$and.push(codeFilter);
    } else {
      query = {
        $and: [query, codeFilter]
      };
    }
  }

  // bounce_category -> 'bounce_category'
  if (isSANB(ctx.query.bounce_category)) {
    const bounceCategory = ctx.query.bounce_category.trim().toLowerCase();
    if (query.$or) {
      query = {
        $and: [
          {
            $or: query.$or
          },
          {
            bounce_category: bounceCategory
          }
        ]
      };
    } else if (query.$and) {
      query.$and.push({
        bounce_category: bounceCategory
      });
    } else {
      query = {
        $and: [
          query,
          {
            bounce_category: bounceCategory
          }
        ]
      };
    }
  }

  //
  // show_errors filter - "Just show errors" feature request
  // Filters to only show logs with errors (bounced/rejected emails)
  // This includes: 4xx codes (temporary failures), 5xx codes (permanent failures),
  // or logs with bounce_category set
  //
  if (ctx.query.show_errors === 'true') {
    const errorsFilter = {
      $or: [
        // 4xx temporary errors (e.g., 421, 450, 451, 452)
        {
          'err.responseCode': {
            $gte: 400,
            $lt: 500
          }
        },
        // 5xx permanent errors (e.g., 550, 552, 553, 554)
        {
          'err.responseCode': {
            $gte: 500,
            $lt: 600
          }
        },
        // Any log with a bounce category set to something other than 'none'
        // (covers DMARC, spam, virus, blocklist, etc.)
        {
          bounce_category: { $exists: true, $ne: null, $nin: ['none', ''] }
        }
      ]
    };

    if (query.$or) {
      query = {
        $and: [
          {
            $or: query.$or
          },
          errorsFilter
        ]
      };
    } else if (query.$and) {
      query.$and.push(errorsFilter);
    } else {
      query = {
        $and: [query, errorsFilter]
      };
    }
  }

  //
  // Filter out logs with err.isCodeBug=true for my-account users
  // (all my-account users should be treated as non-admin for this filtering)
  // Also include logs with message: "delivered" to support success logs
  //
  const codebugFilter = {
    $or: [
      { err: { $exists: false } },
      { 'err.isCodeBug': { $ne: true } },
      { message: 'delivered' }
    ]
  };

  // (DMARC reports stay out, as set above, also when a filter above rebuilt
  // the query from its `$or` alone)
  query = { $and: [query, { is_dmarc_report: { $ne: true } }] };

  if (query.$and) {
    query.$and.push(codebugFilter);
  } else if (query.$or) {
    query = {
      $and: [query, codebugFilter]
    };
  } else {
    query = {
      $and: [query, codebugFilter]
    };
  }

  //
  // Filter out transient timeout/infrastructure errors from user-facing logs.
  // These are retry-related messages that are not actionable by users
  // and create false alarm noise in the logs UI.
  //
  const timeoutFilter = {
    'err.message': {
      $ne: 'Message delivery was temporarily interrupted, please try again later.'
    }
  };

  if (query.$and) {
    query.$and.push(timeoutFilter);
  } else if (query.$or) {
    query = {
      $and: [query, timeoutFilter]
    };
  } else {
    query = {
      $and: [query, timeoutFilter]
    };
  }

  // in the future we can move this to a background job
  if (
    ctx.pathWithoutLocale === '/my-account/logs/download' ||
    (ctx.api &&
      ctx.pathWithoutLocale === '/v1/logs/download' &&
      ctx.method === 'GET')
  ) {
    // download in background and email to users
    const now = new Date();
    const alwaysSendEmail =
      ctx.query.always_send_email === 'true' ||
      ctx.query.always_send_email === '1';
    // KEEP: Updated getLogsCsv call with additional parameters for BCC filtering
    getLogsCsv(
      now,
      query,
      ctx.state.user.group === 'admin',
      ctx.state.domains,
      nonAdminDomainsToAliases
    )
      .then((results) => {
        // if no results return early (unless always_send_email is set)
        if (!ctx.api && !alwaysSendEmail && results.count === 0) return;
        // email the spreadsheet to admins
        emailHelper({
          template: 'alert',
          message: {
            to: ctx.state.user.email,
            // bcc: config.alertsEmail,
            subject: results.subject,
            attachments:
              results.count > 0
                ? [
                    {
                      filename: results.filename + '.gz',
                      content: results.gzip
                    }
                  ]
                : []
          },
          locals: {
            message: results.message
          }
        })
          .then()
          .catch((err) => {
            err.isCodeBug = true;
            ctx.logger.fatal(err);
          });
      })
      .catch((err) => {
        err.isCodeBug = true;
        ctx.logger.fatal(err);
      });

    const message = ctx.translate('LOG_DOWNLOAD_IN_PROGRESS');
    const redirectTo = ctx.state.l('/my-account/logs');

    if (ctx.api) {
      ctx.body = message;
    } else if (ctx.accepts('html')) {
      ctx.flash('success', message);
      ctx.redirect(redirectTo);
    } else {
      ctx.body = {
        message,
        redirectTo
      };
    }

    return;
  }

  //
  // FIX: Use capped count for performance instead of full countDocuments
  // This prevents scanning 200-300K documents just to get a count
  //
  const MAX_COUNT_LIMIT = 10_000;

  //
  // FIX: Cap the skip value to prevent accessing pages beyond MAX_COUNT_LIMIT
  // This prevents empty pages when users manually enter high page numbers
  //
  const cappedSkip = Math.min(
    ctx.paginate.skip,
    MAX_COUNT_LIMIT - ctx.query.limit
  );

  let sort = getAllowedSort(
    ctx.query.sort,
    LOG_SORT_FIELDS,
    ctx.api ? 'created_at' : '-created_at'
  );
  // (logs with the same size, code, etc. stay in the same order across
  // pages, newest first)
  if (sort.replace(/^-/, '') !== 'created_at') sort = `${sort} -created_at`;

  const [logs, itemCount, responseCodes, bounceCategories] = await Promise.all([
    // eslint-disable-next-line unicorn/no-array-callback-reference
    Logs.find(query)
      .limit(ctx.query.limit)
      .skip(Math.max(0, cappedSkip))
      .sort(sort)
      // KEEP: Field selection optimization to reduce data transfer
      // (the table needs `message`, e.g. a "delivered" log is shown as a 250
      // with its Delivered To, and the IMAP copy of a delivery is hidden below)
      .select('-meta.os -meta.cpus -meta.networkInterfaces -meta.worker')
      .lean()
      .maxTimeMS(SIXTY_SECONDS)
      .exec(),
    // FIX: Use capped aggregation for count (much faster for large datasets)
    Logs.aggregate(
      [{ $match: query }, { $limit: MAX_COUNT_LIMIT }, { $count: 'total' }],
      { maxTimeMS: SIXTY_SECONDS }
    ).then((result) => result[0]?.total || 0),
    // FIX: Scope distinct queries to the logs the user can see, to avoid leaking other users' data
    // (every user is a member of the vanity domains, which hold the logs of all customers)
    Logs.distinct('err.responseCode', scope).maxTimeMS(SIXTY_SECONDS),
    Logs.distinct('bounce_category', scope).maxTimeMS(SIXTY_SECONDS)
  ]);

  ctx.state.logs = logs;
  ctx.state.itemCount = itemCount;

  // KEEP: Filter and sort for cleaner UI
  ctx.state.responseCodes = responseCodes
    .filter((code) => code !== null && code !== undefined)
    .sort((a, b) => a - b);
  ctx.state.bounceCategories = bounceCategories
    .filter((cat) => cat !== null && cat !== undefined)
    .sort();

  //
  // FIX: Cap page count based on MAX_COUNT_LIMIT to prevent pagination
  // from showing pages that have no data (due to capped count)
  // This prevents empty pages when capped count is reached
  //
  const maxPageCount = Math.ceil(MAX_COUNT_LIMIT / ctx.query.limit);
  ctx.state.pageCount = Math.min(
    Math.ceil(ctx.state.itemCount / ctx.query.limit),
    maxPageCount
  );
  ctx.state.pages = paginate.getArrayPages(ctx)(
    6,
    ctx.state.pageCount,
    ctx.query.page
  );

  //
  // KEEP: Filter out BCC recipients that don't belong to the user
  // (users should only see recipients relevant to them)
  // This is a critical security/privacy fix from Dec 15
  //
  if (ctx.state.user.group !== 'admin') {
    //
    // go through each log and filter out RCPT TO values
    // that do not belong to this user
    //
    ctx.state.logs = _.compact(
      ctx.state.logs.map((log) => {
        // keep the delivery details of other recipients out
        // (where their aliases forward to and what those destinations replied)
        const isVisible = filterLogForViewer.createIsVisible({
          domains: ctx.state.domains,
          nonAdminDomainsToAliases,
          logDomains: log.domains,
          log
        });
        log = filterLogForViewer(log, isVisible);
        if (!log) return null;

        // TODO: if user is an admin of the domain then return early with no modifications

        // TODO: otherwise only render the logs relevant to the user

        if (Array.isArray(log?.meta?.session?.envelope?.rcptTo)) {
          log.meta.session.envelope.rcptTo =
            log.meta.session.envelope.rcptTo.filter((rcpt) => {
              //
              // `rcptTo` entries come from an unstructured Mixed `meta` field,
              // so an entry may be missing a string `address` (or be malformed).
              // Without this guard, `rcpt.address.includes('+')` throws a
              // TypeError that escapes into the render and surfaces as an
              // uncaptured "Internal Server Error" on the entire Logs page.
              //
              if (!rcpt || typeof rcpt.address !== 'string') return false;

              // get the portion without the "+" symbol since aliases don't permit use of "+" (automatic support)
              const username = rcpt.address.includes('+')
                ? rcpt.address.slice(0, rcpt.address.indexOf('+'))
                : rcpt.address.split('@')[0];
              const domain = rcpt.address.split('@')[1];

              // get a match where the domain name matches and id existed
              let isAdmin = false;
              const match = log.domains.find((logDomain) => {
                const find = ctx.state.domains.find(
                  (d) =>
                    d.id === logDomain.toString() &&
                    d.name === domain.toLowerCase()
                );
                if (!find) return false;
                if (find.group === 'admin') isAdmin = true;
                return true;
              });

              if (!match)
                return filterLogForViewer.isInheritedRecipient(
                  ctx.state.domains,
                  log,
                  rcpt.address
                );

              // if the user is not an admin of the domain then filter for individual rcpts
              if (isAdmin) return true;

              const email = `${username}@${domain}`.toLowerCase();

              const domainToAliases =
                nonAdminDomainsToAliases[match.toString()];

              if (!domainToAliases) return false;

              if (
                domainToAliases.includes(`*@${domain}`) ||
                domainToAliases.includes(email)
              )
                return true;

              return false;
            });
        }

        //
        // KEEP: Filter BCC header to only show BCC recipients relevant to this user
        // This is a critical security/privacy fix from Dec 15
        //
        filterLogForViewer.normalizeBccHeader(log?.meta?.session?.headers);
        if (
          log?.meta?.session?.headers &&
          typeof log.meta.session.headers === 'object' &&
          log.meta.session.headers.Bcc
        ) {
          // Parse BCC header (can be a string with comma-separated emails)
          const bccHeader = log.meta.session.headers.Bcc;
          let bccEmails = [];

          if (typeof bccHeader === 'string') {
            // Split by comma and clean up whitespace
            bccEmails = bccHeader
              .split(',')
              .map((email) => email.trim())
              .filter((email) => email.length > 0);
          }

          // Filter BCC emails using the same logic as RCPT TO
          const filteredBccEmails = bccEmails.filter((email) => {
            // Extract username and domain
            const emailLower = email.toLowerCase();
            const parts = emailLower.split('@');
            if (parts.length !== 2) return false;

            const username = parts[0].includes('+')
              ? parts[0].slice(0, parts[0].indexOf('+'))
              : parts[0];
            const domain = parts[1];

            // Check if user is admin of the domain
            let isAdmin = false;
            const match = log.domains.find((logDomain) => {
              const find = ctx.state.domains.find(
                (d) =>
                  d.id === logDomain.toString() &&
                  d.name === domain.toLowerCase()
              );
              if (!find) return false;
              if (find.group === 'admin') isAdmin = true;
              return true;
            });

            if (!match)
              return filterLogForViewer.isInheritedRecipient(
                ctx.state.domains,
                log,
                emailLower
              );

            // If admin, show all BCC recipients for this domain
            if (isAdmin) return true;

            // Otherwise, only show if this email belongs to the user
            const fullEmail = `${username}@${domain}`.toLowerCase();
            const domainToAliases = nonAdminDomainsToAliases[match.toString()];

            if (!domainToAliases) return false;

            if (
              domainToAliases.includes(`*@${domain}`) ||
              domainToAliases.includes(fullEmail)
            )
              return true;

            return false;
          });

          // Update or remove the BCC header
          if (filteredBccEmails.length === 0) {
            // Remove BCC header entirely if no relevant recipients
            delete log.meta.session.headers.Bcc;
          } else {
            // Update BCC header with filtered recipients
            log.meta.session.headers.Bcc = filteredBccEmails.join(', ');
          }
        }

        // safeguard in case query returns results we don't want to render
        // (a message the user sent is still shown, e.g. with SMTP to others,
        // as it is when opened, see retrieve-log)
        if (
          (!Array.isArray(log?.meta?.session?.envelope?.rcptTo) ||
            log.meta.session.envelope.rcptTo.length === 0) &&
          !(
            (log.email || log.meta?.email) &&
            isVisible(log.meta?.session?.envelope?.mailFrom?.address)
          )
        )
          return null;

        return log;
      })
    );

    //
    // KEEP: Deduplicate logs by Message-ID ONLY for BCC messages from system domain
    // to prevent users from guessing how many people were on the BCC chain
    // This is a privacy enhancement from Dec 15
    //
    const webHostDomain = config.webHost; // e.g., "forwardemail.net"
    const seen = new Map();

    ctx.state.logs = ctx.state.logs.filter((log) => {
      // Only deduplicate if MAIL FROM is from system domain
      const mailFrom = log?.meta?.session?.envelope?.mailFrom?.address;
      if (!mailFrom) return true; // Keep if no MAIL FROM

      const mailFromDomain = mailFrom.split('@')[1];
      if (mailFromDomain !== webHostDomain) return true; // Keep if not from system domain

      // Check if user owns the MAIL FROM address (i.e., they are the sender)
      const username = mailFrom.includes('+')
        ? mailFrom.slice(0, mailFrom.indexOf('+'))
        : mailFrom.split('@')[0];
      const domain = mailFromDomain;

      // Check if user is admin or owns this alias
      let userOwnsSender = false;

      // Check if user has this alias
      for (const d of ctx.state.domains) {
        if (d.name === domain) {
          if (d.group === 'admin') {
            // User is admin of sender domain, they own it
            userOwnsSender = true;
            break;
          }

          // Check if user has this specific alias
          const email = `${username}@${domain}`.toLowerCase();
          if (
            nonAdminDomainsToAliases[d.id]?.includes(email) ||
            nonAdminDomainsToAliases[d.id]?.includes(`*@${domain}`)
          ) {
            userOwnsSender = true;
            break;
          }
        }
      }

      // If user owns the sender address, don't deduplicate (their sent email)
      if (userOwnsSender) return true;

      // User is BCC'd on a system email, deduplicate by Message-ID
      const messageId = log?.meta?.session?.headers?.['Message-ID'];
      if (!messageId) return true; // Keep if no Message-ID

      if (seen.has(messageId)) return false; // Skip duplicates

      seen.set(messageId, true);
      return true; // Keep first occurrence
    });

    //
    // FIX: Track the actual number of logs after privacy filtering
    // This allows the view layer to handle the mismatch between itemCount and rendered logs
    //
    // The itemCount from the database query represents the total matching logs,
    // while ctx.state.logs.length is only the filtered logs on the current page.
    // We don't update itemCount directly as that would break pagination.
    // Instead, we pass additional state to the view for intelligent display.
    //
    ctx.state.filteredLogsCount = ctx.state.logs.length;

    //
    // FIX: When post-filtering results in zero logs but itemCount > 0,
    // we have a mismatch that would confuse users ("X results found" but nothing shown).
    // Set a flag to hide the misleading itemCount in this case.
    //
    if (ctx.state.logs.length === 0 && ctx.state.itemCount > 0) {
      ctx.state.hideItemCount = true;
    }
  }

  //
  // Deduplicate delivered logs by session fingerprint.
  // (after the logs the user may not see were filtered out above, so their
  // own log is not dropped for a log of the same message they cannot see)
  // When IMAP storage and SMTP forwarding are both configured for an alias,
  // two "delivered" logs are created for the same inbound email
  // (one for the IMAP append, one for the SMTP forward).
  // Prefer the SMTP/webhook log since it has the actual delivery response.
  // (only for the same alias: one message to two aliases, one stored and one
  // forwarded, keeps both of its logs)
  //
  {
    const isImapLog = (log) =>
      typeof log?.meta?.info?.response === 'string' &&
      log.meta.info.response.startsWith('Appended to INBOX');
    const getKey = (log, alias) =>
      typeof alias === 'string'
        ? `${log.meta.session.fingerprint}|${alias.toLowerCase()}`
        : undefined;

    // first pass: the aliases each message was forwarded (or sent to a
    // webhook) for
    const forwarded = new Set();
    for (const log of ctx.state.logs) {
      if (log.message !== 'delivered' || isImapLog(log)) continue;
      if (!log?.meta?.session?.fingerprint) continue;
      for (const alias of [log.meta.info?.forwardedFor].flat()) {
        const key = getKey(log, alias);
        if (key) forwarded.add(key);
      }
    }

    // second pass: remove IMAP logs of an alias whose message was forwarded
    if (forwarded.size > 0) {
      ctx.state.logs = ctx.state.logs.filter((log) => {
        if (log.message !== 'delivered' || !isImapLog(log)) return true;
        if (!log?.meta?.session?.fingerprint) return true;
        const { accepted } = log.meta.info;
        const key = getKey(
          log,
          Array.isArray(accepted) ? accepted[0] : undefined
        );
        return !key || !forwarded.has(key);
      });
    }
  }

  //
  // FIX: Track active filters for contextual empty state messages
  //
  ctx.state.activeFilters = {
    hasSearch: isSANB(ctx.query.q),
    // (several codes are an array, e.g. from the dropdown by the header)
    hasResponseCodes: responseCodesToFilter.length > 0,
    hasBounceCategory: isSANB(ctx.query.bounce_category),
    hasDateRange: isSANB(ctx.query.start_date) || isSANB(ctx.query.end_date),
    hasShowErrors: ctx.query.show_errors === 'true',
    hasDomainFilter: domains.size > 0
  };
  ctx.state.hasAnyFilter = Object.values(ctx.state.activeFilters).some(Boolean);

  // (for the Unsubscribe button)
  ctx.state.getOneClickUnsubscribeUrl = getOneClickUnsubscribeUrl;
  ctx.state.getLogSpamReport = getLogSpamReport;
  // (for the filters in the table, see app/views/my-account/logs/_table.pug)
  ctx.state.getFilterUrl = (changes) => getFilterUrl(ctx, changes);
  ctx.state.isResponseCode = isResponseCode;

  if (ctx.accepts('html')) return ctx.render('my-account/logs');

  const table = await ctx.render('my-account/logs/_table');
  ctx.body = { table };
}

module.exports = listLogs;
