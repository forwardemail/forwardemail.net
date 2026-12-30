/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const crypto = require('node:crypto');

const Boom = require('@hapi/boom');

const _ = require('#helpers/lodash');
const config = require('#config');
const env = require('#config/env');
const arfSenderBlock = require('#helpers/arf-sender-block');
const emailHelper = require('#helpers/email');
const parseAddresses = require('#helpers/parse-addresses');
const parseRootDomain = require('#helpers/parse-root-domain');
const {
  getAuthenticatedSender,
  hasAlignedDkim
} = require('#helpers/arf-recipient-block');

//
// Report spam from a log (see #657): the log of a message our MX servers
// received for one of the viewer's domains, delivered or not (e.g. one that
// got through after it was greylisted, or one the alias's Sieve script
// rejected).
//
// Every report is sent to our abuse address as an abuse report (ARF, RFC
// 5965) made from the log, with the headers of the message and what our
// servers found (its client, SPF, DKIM and DMARC), for the abuse team to
// look into.  Not the message itself: a log has none.
//
// A report also counts against the sender as a report from the recipient's
// mailbox does (see `handleUserReport` in `helpers/arf-report.js`), so it is
// put on the denylist once several accounts reported it (`recordReport` in
// `helpers/arf-sender-block.js`, which tells the admins), when the log shows
// whose mail it was: a From address that passed DMARC with a DKIM signature
// of its own domain, to a recipient at a paid domain.  Mail that did not
// pass could be anyone's, so it is only shown to the abuse team.
//
// What is reported is read from the log, which our servers wrote and no one
// else can change.  Mail of our own (from our servers, or From our domain)
// cannot be reported, and a message is reported once for a domain however
// many logs it has (one for each time it was greylisted) and however many
// of the domain's members ask.
//
const USER_AGENT = 'ForwardEmail-Logs/1.0';
const MAX_HEADERS_LENGTH = 65536;

// (a value of the message goes on one line of a report)
function oneLine(value, max = 998) {
  return String(value ?? '')
    .replace(/\p{Cc}+/gu, ' ')
    .trim()
    .slice(0, max);
}

function getHeader(session, name) {
  if (!_.isObject(session?.headers)) return '';
  const key = Object.keys(session.headers).find(
    (key) => key.toLowerCase() === name
  );
  return key && typeof session.headers[key] === 'string'
    ? session.headers[key]
    : '';
}

function getDomain(address) {
  const value = String(address || '');
  return value.slice(value.lastIndexOf('@') + 1).toLowerCase();
}

// (whether a name is our own domain, or one under it)
function isOurs(name) {
  if (!name) return false;
  try {
    return parseRootDomain(name) === env.WEB_HOST;
  } catch {
    return false;
  }
}

function getFromAddress(session) {
  const from = getHeader(session, 'from');
  if (!from) return '';
  try {
    const [address] = parseAddresses(from);
    const value = typeof address === 'string' ? address : address?.address;
    return typeof value === 'string' ? value.toLowerCase() : '';
  } catch {
    return '';
  }
}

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

  const time = Number(session.arrivalTime);
  if (!Number.isFinite(time) || Date.now() - time > config.arf.maxAge)
    return null;

  const mailFrom = oneLine(session.envelope?.mailFrom?.address, 320);
  const from = oneLine(
    session.originalFromAddress || getFromAddress(session),
    320
  );

  // (not mail of our own: what our SMTP servers sent, which the abuse team
  //  looks into, nor mail From us or with our envelope sender)
  if (
    session.resolvedRootClientHostname === env.WEB_HOST ||
    isOurs(getDomain(from)) ||
    isOurs(getDomain(mailFrom))
  )
    return null;

  const authenticated =
    hasAlignedDkim(session) && getAuthenticatedSender(session);
  const sender = authenticated || from || mailFrom;
  if (!sender) return null;

  const ids = new Set(log.domains.map(String));
  for (const rcpt of Array.isArray(session.envelope?.rcptTo)
    ? session.envelope.rcptTo
    : []) {
    if (typeof rcpt?.address !== 'string') continue;
    const name = getDomain(rcpt.address);
    const domain = domains.find((d) => d.name === name && ids.has(d.id));
    if (!domain) continue;
    return {
      sender,
      mailFrom,
      recipient: oneLine(rcpt.address, 320),
      time,
      domain: domain.id,
      // (what counts against the sender, see above)
      counted:
        authenticated && domain.plan !== 'free'
          ? {
              sender: authenticated,
              recipient: rcpt.address,
              time,
              dkim: true,
              ours: false,
              domain: domain.id
            }
          : null
    };
  }

  return null;
}

// (one report of a message for a domain: by its Message-ID, which every log
//  of it has, or else by the log)
function getReportedKey(log, report) {
  const messageId = oneLine(getHeader(log.meta.session, 'message-id'));
  return `log_spam_report:${report.domain}:${crypto
    .createHash('sha256')
    .update(
      messageId
        ? `${messageId.toLowerCase()}|${report.sender}`
        : `log|${log.id}`
    )
    .digest('hex')}`;
}

async function isLogSpamReported(client, log, domains) {
  const report = getLogSpamReport(log, domains);
  if (!report) return false;
  return Boolean(await client.exists(getReportedKey(log, report)));
}

function getResult(value) {
  return oneLine(value?.status?.result || value?.result || 'none', 32);
}

// the abuse report of a log (RFC 5965): what a person reads, the fields a
// program reads, and the headers of the message
function getAbuseReport(log, report, user) {
  const { session } = log.meta;
  const dkim = Array.isArray(session.signingDomains)
    ? [...session.signingDomains].map((d) => oneLine(d, 255)).join(', ')
    : '';
  const response = oneLine(
    log.err?.responseCode
      ? `${log.err.responseCode} ${log.err.message || log.message || ''}`
      : log.message,
    512
  );
  const facts = [
    ['Log', log.id],
    ['Reported by', user.email],
    ['Recipient', report.recipient],
    ['From', report.sender],
    ['MAIL FROM', report.mailFrom],
    ['Subject', oneLine(getHeader(session, 'subject'), 512)],
    ['Message-ID', oneLine(getHeader(session, 'message-id'), 512)],
    ['Client IP', oneLine(session.remoteAddress, 64)],
    ['Client hostname', oneLine(session.resolvedClientHostname, 255)],
    ['Arrived', new Date(report.time).toISOString()],
    ['Our response', response],
    ['SPF', getResult(session.spf)],
    ['DKIM', dkim || getResult(session.dkim)],
    ['DMARC', getResult(session.dmarc)],
    [
      'Counted against the sender',
      report.counted ? 'yes' : 'no (not authenticated, or a free domain)'
    ]
  ].filter(([, value]) => value);

  const fields = [
    'Feedback-Type: abuse',
    `User-Agent: ${USER_AGENT}`,
    'Version: 1',
    report.mailFrom && `Original-Mail-From: <${report.mailFrom}>`,
    `Original-Rcpt-To: <${report.recipient}>`,
    `Arrival-Date: ${new Date(report.time).toUTCString()}`,
    session.remoteAddress && `Source-IP: ${oneLine(session.remoteAddress, 64)}`,
    `Reported-Domain: ${getDomain(report.sender)}`,
    `Authentication-Results: ${oneLine(
      log.meta.app.hostname,
      255
    )}; spf=${getResult(session.spf)}; dmarc=${getResult(session.dmarc)}`
  ].filter(Boolean);

  const headers = [];
  if (_.isObject(session.headers))
    for (const [name, value] of Object.entries(session.headers)) {
      if (!/^[\u0021-\u0039\u003B-\u007E]{1,128}$/.test(name)) continue;
      headers.push(`${name}: ${oneLine(value, 8192)}`);
    }

  return {
    subject: `Spam reported from logs: ${report.sender}`,
    message: `<p>A message was reported as spam from My Account &rarr; Logs.</p><ul>${facts
      .map(
        ([name, value]) =>
          `<li><strong>${_.escape(name)}:</strong> ${_.escape(value)}</li>`
      )
      .join('')}</ul>`,
    attachments: [
      {
        filename: 'report.txt',
        contentType: 'message/feedback-report',
        content: `${fields.join('\r\n')}\r\n`
      },
      {
        filename: 'headers.txt',
        contentType: 'text/rfc822-headers',
        content: `${headers.join('\r\n').slice(0, MAX_HEADERS_LENGTH)}\r\n`
      }
    ]
  };
}

async function reportLogSpam(ctx) {
  const { log, user } = ctx.state;
  const report = getLogSpamReport(log, ctx.state.domains);
  if (!report)
    throw Boom.badRequest(ctx.translateError('LOG_SPAM_REPORT_UNAVAILABLE'));

  // only the first report of a message gets through (set if not there yet)
  const key = getReportedKey(log, report);
  const first = await ctx.client.set(
    key,
    user.id,
    'PX',
    config.arf.maxAge,
    'NX'
  );
  if (first !== 'OK')
    throw Boom.badRequest(ctx.translateError('LOG_SPAM_ALREADY_REPORTED'));

  try {
    const { subject, message, attachments } = getAbuseReport(log, report, user);
    await emailHelper({
      template: 'alert',
      message: {
        to: config.abuseEmail,
        replyTo: user.email,
        subject,
        attachments
      },
      locals: { message }
    });
    if (report.counted)
      await arfSenderBlock.recordReport(
        ctx.client,
        ctx.resolver,
        report.counted
      );
  } catch (err) {
    // (not reported after all: it can be tried again)
    await ctx.client.del(key);
    throw err;
  }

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
module.exports.isLogSpamReported = isLogSpamReported;
