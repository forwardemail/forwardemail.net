/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const Boom = require('@hapi/boom');

const config = require('#config');
const env = require('#config/env');
const arfSenderBlock = require('#helpers/arf-sender-block');
const {
  getAuthenticatedSender,
  hasAlignedDkim
} = require('#helpers/arf-recipient-block');

//
// Report spam from a log (see #657): the log of a message our MX servers
// received (delivered or not, e.g. rejected by the alias's Sieve script)
// counts against its sender as a report from the recipient's mailbox does
// (see `handleUserReport` in `helpers/arf-report.js`), so it is put on the
// denylist once several accounts reported it (`recordReport` in
// `helpers/arf-sender-block.js`, which tells the admins).
//
// What is counted is read from the log, which our servers wrote and no one
// else can change: the From address that passed DMARC with a DKIM signature
// of its own domain, the recipient at one of the viewer's paid domains, and
// when it arrived.  So, as with a report from a mailbox, a sender is only
// counted for mail that was theirs, to a recipient who reported it, and an
// account counts once however often it reports them.
//
function getLogSpamReport(log, domains) {
  const session = log?.meta?.session;
  if (
    !session ||
    log.email ||
    ![env.MX1_HOST, env.MX2_HOST].includes(log.meta.app?.hostname) ||
    !Array.isArray(log.domains) ||
    !Array.isArray(domains)
  )
    return null;

  // (not mail our own SMTP servers sent, which the abuse team looks into)
  if (session.resolvedRootClientHostname === env.WEB_HOST) return null;

  const time = Number(session.arrivalTime);
  if (!Number.isFinite(time) || Date.now() - time > config.arf.maxAge)
    return null;

  const sender = getAuthenticatedSender(session);
  if (!sender || !hasAlignedDkim(session)) return null;

  const ids = new Set(log.domains.map(String));
  for (const rcpt of Array.isArray(session.envelope?.rcptTo)
    ? session.envelope.rcptTo
    : []) {
    if (typeof rcpt?.address !== 'string') continue;
    const name = rcpt.address.split('@')[1]?.toLowerCase();
    const domain = domains.find(
      (d) => d.plan !== 'free' && d.name === name && ids.has(d.id)
    );
    if (domain)
      return {
        sender,
        recipient: rcpt.address,
        time,
        dkim: true,
        ours: false,
        domain: domain.id
      };
  }

  return null;
}

async function reportLogSpam(ctx) {
  const report = getLogSpamReport(ctx.state.log, ctx.state.domains);
  if (!report)
    throw Boom.badRequest(ctx.translateError('LOG_SPAM_REPORT_UNAVAILABLE'));

  await arfSenderBlock.recordReport(ctx.client, ctx.resolver, report);

  ctx.flash('custom', {
    title: ctx.request.t('Success'),
    text: ctx.translate('LOG_SPAM_REPORTED'),
    type: 'success',
    toast: true,
    showConfirmButton: false,
    timer: 3000,
    position: 'top'
  });
  const redirectTo = ctx.state.l(`/my-account/logs/${ctx.params.id}`);
  if (ctx.accepts('html')) ctx.redirect(redirectTo);
  else ctx.body = { redirectTo };
}

module.exports = reportLogSpam;
module.exports.getLogSpamReport = getLogSpamReport;
