/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

// eslint-disable-next-line import/no-unassigned-import
require('#helpers/polyfill-towellformed');
// eslint-disable-next-line import/no-unassigned-import
require('#config/env');

const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const punycode = require('node:punycode');
const { parentPort } = require('node:worker_threads');

// eslint-disable-next-line import/no-unassigned-import
require('#config/mongoose');

const Graceful = require('@ladjs/graceful');
const Redis = require('@ladjs/redis');
const dayjs = require('dayjs-with-plugins');
const pMap = require('p-map');
const sharedConfig = require('@ladjs/shared-config');
const mongoose = require('mongoose');
const _ = require('#helpers/lodash');

const Emails = require('#models/emails');
const Domains = require('#models/domains');
const config = require('#config');
const {
  getAdminDomainFlags,
  notifySMTPPending
} = require('#helpers/check-and-auto-approve-smtp');
const createTangerine = require('#helpers/create-tangerine');
const {
  UNAVAILABLE,
  getDomainCheckVerdict
} = require('#helpers/domain-check-verdict');
const emailHelper = require('#helpers/email');
const i18n = require('#helpers/i18n');
const logger = require('#helpers/logger');
const setupMongoose = require('#helpers/setup-mongoose');
const isTimeoutError = require('#helpers/is-timeout-error');
const { isTemporaryDnsError } = require('#helpers/is-retryable-error');

const breeSharedConfig = sharedConfig('BREE');
const client = new Redis(breeSharedConfig.redis, logger);
const resolver = createTangerine(client, logger);

const graceful = new Graceful({
  mongooses: [mongoose],
  redisClients: [client],
  logger
});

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
  // NOTE: ENODATA indicates there were no records set for MX or TXT
  // 'ENODATA',
  'ENOMEM',
  'ENONAME',
  // NOTE: ENOTFOUND indicates the record doesn't exist
  'ENOTFOUND',
  'ENOTIMP',
  'ENOTINITIALIZED',
  'EOF',
  'EREFUSED',
  // NOTE: ESERVFAIL indicates the NS does not work
  'ESERVFAIL',
  'ETIMEOUT'
]);

// store boolean if the job is cancelled
let isCancelled = false;

// handle cancellation (this is a very simple example)
if (parentPort)
  parentPort.once('message', (message) => {
    //
    // TODO: once we can manipulate concurrency option to p-map
    // we could make it `Number.MAX_VALUE` here to speed cancellation up
    // <https://github.com/sindresorhus/p-map/issues/28>
    //
    if (message === 'cancel') isCancelled = true;
  });

graceful.listen();

async function mapper(id) {
  // return early if the job was already cancelled
  if (isCancelled) return;

  try {
    const domain = await Domains.findById(id);

    // it could have been deleted by the user mid-process
    if (!domain) return;

    // if the domain was checked since this job started
    if (
      _.isDate(domain.smtp_last_checked_at) &&
      new Date(domain.smtp_last_checked_at).getTime() >=
        dayjs().subtract(2, 'hour').toDate().getTime()
    )
      return;

    // get recipients and the majority favored locale
    const { to, locale } = await Domains.getToAndMajorityLocaleByDomain(domain);

    // set locale of domain
    domain.locale = locale;
    domain.resolver = resolver;

    //
    // (without purging Cloudflare's cache of the domain's records first: that
    //  is four requests to Cloudflare and a one second wait for each domain,
    //  every run, and is for when a user verifies or sends; the lookups are
    //  still not answered from our own DNS cache)
    //
    const {
      ns,
      dkim,
      returnPath,
      dmarc,
      strictDmarc,
      spf,
      autoconfig,
      autodiscover,
      hasLegitimateHosting,
      errors
    } = await Domains.verifySMTP(domain, resolver, false);

    // skip verification since this is separate from domain forwarding setup
    domain.skip_verification = true;

    // store when we last checked smtp
    domain.smtp_last_checked_at = new Date();

    //
    // run a save on the domain name
    // (as long as `errors` does not have a temporary DNS error)
    //
    const hasDNSError =
      Array.isArray(errors) &&
      errors.some(
        (err) =>
          (err.code && DNS_RETRY_CODES.has(err.code)) ||
          isTimeoutError(err) ||
          isTemporaryDnsError(err)
      );

    // return early if DNS error occurred
    if (hasDNSError) {
      // Set audit metadata for system-initiated background job
      domain.__audit_metadata = {
        isSystem: true
      };

      // save the domain
      await domain.save();
      return;
    }

    // only email the user if there were emails in the past 30+ days
    // (otherwise we spam users that may no longer use outbound smtp)
    // (whether there is one: counting them read every email of the domain's
    //  past month from the index, for each domain, every run)
    const hasEmails = await Emails.exists({
      domain: domain._id,
      created_at: {
        $gte: dayjs().subtract(1, 'month').toDate()
      }
    });

    const isVerified = dkim && returnPath && dmarc;

    if (domain.has_smtp && !isVerified) {
      domain.smtp_verified_at = undefined;
      if (hasEmails && !_.isDate(domain.missing_smtp_sent_at)) {
        // if the domain has_smtp and it is not verified
        // and it hasn't been sent error notification
        // then send the notification and mark it as being sent
        const subject =
          config.views.locals.emoji('warning') +
          ' ' +
          i18n.translate('SMTP_ERROR_SUBJECT', locale, domain.name);
        const message = i18n.translate(
          'SMTP_ERROR_MESSAGE',
          locale,
          domain.name,
          `${config.urls.web}/${locale}/my-account/domains/${punycode.toASCII(
            domain.name
          )}/verify-smtp`
        );
        await emailHelper({
          template: 'alert',
          message: {
            to,
            // bcc: config.alertsEmail,
            subject
          },
          locals: {
            message,
            locale
          }
        });
        domain.missing_smtp_sent_at = new Date();
      }
    } else if (!domain.has_smtp && isVerified) {
      domain.missing_smtp_sent_at = undefined;
      if (hasEmails) {
        //
        // the domain waits for approval: support and its admins are told
        // once, as when it is verified or sends (sends and "Verify" also
        // remind support after 5 days; see `notifySMTPPending`)
        //
        let verdict;
        try {
          verdict = await getDomainCheckVerdict(client, domain._id);
        } catch (err) {
          logger.error(err);
          verdict = { categories: [UNAVAILABLE] };
        }

        const admin = domain.members.find((m) => m.group === 'admin');
        await notifySMTPPending({
          domain,
          client,
          remind: false,
          ns,
          hasLegitimateHosting,
          flaggedCategories: verdict ? verdict.categories : [],
          ...(admin
            ? await getAdminDomainFlags({ domain, userId: admin.user })
            : {
                hasExistingApprovedDomains: false,
                hasSomeSuspendedDomains: false
              })
        });
      }
    }

    // set the values (since we are skipping some verification)
    domain.has_dkim_record = dkim;
    domain.has_return_path_record = returnPath;
    domain.has_dmarc_record = dmarc;
    domain.has_strict_dmarc = strictDmarc;
    domain.has_spf_record = spf;
    domain.has_autoconfig_record = autoconfig;
    domain.has_autodiscover_record = autodiscover;
    if (ns) domain.ns = ns;

    // Set audit metadata for system-initiated background job
    domain.__audit_metadata = {
      isSystem: true
    };

    // save the domain
    await domain.save();

    //
    // TODO: store historical checks (so we can evaluate Cloudflare accuracy)
    // TODO: if the last 3 historical checks failed in a
    //       row failed including this one then send an email alert
    //
  } catch (err) {
    logger.warn(err);
  }
}

(async () => {
  await setupMongoose(logger);

  try {
    //
    // TODO: in the future when we integrate historical checks
    //       and routine checking (e.g. 3 in a row fail)
    //       then we will need to modify this query
    //
    // get all non-API created domains (sorted by last_checked_at)
    const results = await Domains.aggregate([
      {
        $match: {
          $and: [
            {
              plan: {
                $in: ['enhanced_protection', 'team']
              }
            },
            {
              $or: [
                {
                  smtp_last_checked_at: {
                    $exists: false
                  }
                },
                {
                  smtp_last_checked_at: {
                    $lte: dayjs().subtract(2, 'hour').toDate()
                  }
                },
                {
                  smtp_verified_at: {
                    $exists: false
                  }
                }
              ]
            }
          ]
        }
      },
      {
        $sort: {
          smtp_last_checked_at: 1
        }
      },
      {
        $group: {
          _id: '$_id'
        }
      }
    ]);

    // flatten array
    const ids = results.map((r) => r._id);

    logger.info('checking domains', { count: ids.length });

    await pMap(ids, mapper, { concurrency: 25 });
  } catch (err) {
    await logger.error(err);
  }

  if (parentPort) parentPort.postMessage('done');
  else process.exit(0);
})().catch(async (err) => {
  // (otherwise the worker keeps running, holding its job slot, until bree
  // restarts)
  await Promise.race([logger.error(err), delay(10_000)]);
  process.exit(1);
});
