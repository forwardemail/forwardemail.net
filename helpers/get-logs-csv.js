/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { once } = require('node:events');
const { pipeline } = require('node:stream/promises');

const dayjs = require('dayjs-with-plugins');
const humanize = require('humanize-string');
const titleize = require('titleize');
const _ = require('#helpers/lodash');
const csvEscape = require('#helpers/csv-escape');
const filterLogForViewer = require('#helpers/filter-log-for-viewer');

const Logs = require('#models/logs');

// Index hint for created_at queries
const CREATED_AT_INDEX_HINT = { created_at: 1 };

// large fields the CSV does not use (every other field is kept)
// (`domains` is kept for recipients of inherited subdomains)
const UNUSED_FIELDS = '-keywords -text_message -hash -domains_checked_at';

function makeDelimitedString(arr) {
  // <https://stackoverflow.com/a/17808731>
  // (values such as the subject and SMTP response come from external senders)
  return arr.map((a) => csvEscape((a || '').toString().trim())).join(',');
}

//
// The viewer's domain a recipient of a log is on: one of the log's domains
// (linked by the verification record in the name's DNS, see `parseLog`), as
// in `list-logs`. A domain of the same name the viewer added to their account
// without verifying it is not, e.g. one named after another customer's domain
// that received the same message.
//
function findLogDomain(userDomains, log, name) {
  if (typeof name !== 'string' || !Array.isArray(log?.domains)) return;
  name = name.toLowerCase();
  return userDomains.find(
    (d) =>
      typeof d.name === 'string' &&
      d.name.toLowerCase() === name &&
      log.domains.some((id) => id.toString() === d.id)
  );
}

// eslint-disable-next-line max-params
async function getLogsCsv(
  now = new Date(),
  query = {},
  isAdmin = false,
  userDomains = [],
  nonAdminDomainsToAliases = {}
) {
  if (!_.isObject(query) || _.isEmpty(query)) throw new Error('Invalid query');

  //
  // Write the CSV gzip-compressed to a temporary file to avoid memory issues
  // with large datasets. This streams data to disk instead of building it in
  // memory, and only the compressed file is read back (reading the whole CSV
  // back as a string and compressing it held it in memory more than once).
  //
  const tmpFilePath = path.join(
    os.tmpdir(),
    `logs-csv-${Date.now()}-${Math.random().toString(36).slice(2)}.csv.gz`
  );

  const categories = [];
  const set = new Set();
  let count = 0;
  let gzip;

  try {
    // (level 6 is zlib's default: level 9 took about twice the CPU for a file
    // a few percent smaller)
    const writeStream = zlib.createGzip({ level: 6 });
    const written = pipeline(writeStream, fs.createWriteStream(tmpFilePath));
    // don't treat an early failure as unhandled; it is awaited below
    written.catch(() => {});

    //
    // Write a chunk, waiting whenever the stream is full (so rows read faster
    // than they are compressed are not buffered in memory). If the file
    // cannot be written the pipeline fails and destroys the gzip stream,
    // which then never drains, so its failure is awaited instead.
    //
    const write = async (chunk) => {
      if (writeStream.destroyed) await written;
      if (!writeStream.write(chunk))
        await Promise.race([once(writeStream, 'drain'), written]);
    };

    // Write header row
    await write(
      makeDelimitedString([
        'Log ID',
        'Session ID',
        'Date',
        'Level',
        'Bounce Category',
        'Bounce Action',
        'Truth Source',
        'SMTP Response',
        'SMTP Code',
        'From',
        'From Allowlisted',
        'To',
        'Subject',
        'Message-ID',
        'MAIL FROM',
        'RCPT TO',
        'Client IP',
        'Client Hostname',
        'Client Allowlisted',
        'Target Host',
        'Target MX Hostname',
        'Target MX IP',
        'Target Type',
        'Opportunistic TLS',
        'Require TLS',
        'MX Hostname',
        'MX IP',
        'SPF',
        'DKIM',
        'Delivered To',
        'Delivery Time (ms)',
        'Message Size (bytes)'
      ]) + '\n'
    );

    //
    // bounces for both MX servers and SMTP servers are stored in logs
    // (e.g. since we use `createSession` approach to mirror MX behavior)
    //
    // NOTE: No maxTimeMS timeout - this runs in the background and emails results
    // The noCursorTimeout flag ensures the cursor stays open for large datasets
    //
    //
    // Track deliveries to deduplicate IMAP vs SMTP/webhook delivery logs.
    // When both IMAP storage and forwarding are configured for an alias, two
    // "delivered" logs are created per email. Keep only the first encountered
    // per fingerprint and alias (one message to two aliases keeps both of its
    // logs, as in `list-logs`). The value is whether the log kept is the IMAP
    // one and was not matched with a forward yet.
    //
    const csvDeliveries = new Map();

    // eslint-disable-next-line unicorn/no-array-callback-reference
    const cursor = Logs.find(query)
      .select(UNUSED_FIELDS)
      .sort({ created_at: 1 })
      .allowDiskUse(true)
      .lean();
    // (a query by domain or alias has indexes of its own; with this one it
    // would read the logs of every customer)
    if (Object.keys(query).every((key) => key === 'created_at'))
      cursor.hint(CREATED_AT_INDEX_HINT);

    //
    // Read as plain objects (lean) without the large fields the CSV does not
    // use: every log of the range (hundreds of thousands in four hours for the
    // bounce report) was built into a full Mongoose document, which took most
    // of a CPU core for up to an hour each run.
    //
    for await (const log of cursor
      .cursor({ batchSize: 1000 })
      .addCursorFlag('noCursorTimeout', true)) {
      if (!log?.meta?.session?.id) continue;

      // keep the delivery details of other recipients out
      // (where their aliases forward to and what those destinations replied)
      if (
        !isAdmin &&
        !filterLogForViewer(
          log,
          filterLogForViewer.createIsVisible({
            domains: userDomains,
            nonAdminDomainsToAliases,
            logDomains: log.domains,
            log
          })
        )
      )
        continue;

      // deduplicate IMAP vs SMTP/webhook delivery logs of each alias
      if (log.message === 'delivered' && log.meta.session.fingerprint) {
        const info = log.meta.info || {};
        const isImap =
          typeof info.response === 'string' &&
          info.response.startsWith('Appended to INBOX');
        const keys = (
          isImap ? [info.accepted].flat() : [info.forwardedFor].flat()
        )
          .filter((alias) => typeof alias === 'string')
          .map(
            (alias) => `${log.meta.session.fingerprint}|${alias.toLowerCase()}`
          );
        const isDuplicate =
          keys.length > 0 &&
          keys.every((key) =>
            isImap ? csvDeliveries.has(key) : csvDeliveries.get(key) === true
          );
        for (const key of keys)
          csvDeliveries.set(key, isImap && !csvDeliveries.has(key));
        if (isDuplicate) continue;
      }

      //
      // Filter RCPT TO to only show recipients relevant to the user
      //
      if (!isAdmin && Array.isArray(log?.meta?.session?.envelope?.rcptTo)) {
        log.meta.session.envelope.rcptTo =
          log.meta.session.envelope.rcptTo.filter((rcpt) => {
            if (!rcpt?.address || typeof rcpt.address !== 'string')
              return false;
            const username = rcpt.address.includes('+')
              ? rcpt.address.slice(0, rcpt.address.indexOf('+'))
              : rcpt.address.split('@')[0];
            const domain = rcpt.address.split('@')[1];

            let isAdminOfDomain = false;
            const matchingDomain = findLogDomain(userDomains, log, domain);

            if (!matchingDomain)
              return filterLogForViewer.isInheritedRecipient(
                userDomains,
                log,
                rcpt.address
              );

            if (matchingDomain.group === 'admin') {
              isAdminOfDomain = true;
            }

            if (isAdminOfDomain) return true;

            const email = `${username}@${domain}`.toLowerCase();
            const domainToAliases = nonAdminDomainsToAliases[matchingDomain.id];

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
      // Filter BCC header to only show BCC recipients relevant to the user
      //
      if (
        !isAdmin &&
        log?.meta?.session?.headers &&
        typeof log.meta.session.headers === 'object' &&
        log.meta.session.headers.Bcc
      ) {
        const bccHeader = log.meta.session.headers.Bcc;
        let bccEmails = [];

        if (typeof bccHeader === 'string') {
          bccEmails = bccHeader
            .split(',')
            .map((email) => email.trim())
            .filter((email) => email.length > 0);
        }

        const filteredBccEmails = bccEmails.filter((email) => {
          const atIndex = email.lastIndexOf('@');
          if (atIndex <= 0 || atIndex === email.length - 1) return false;

          const local = email.slice(0, atIndex);
          const username = local.includes('+')
            ? local.slice(0, local.indexOf('+'))
            : local;
          const domain = email.slice(atIndex + 1).toLowerCase();
          if (!username || !domain) return false;

          let isAdminOfDomain = false;
          const matchingDomain = findLogDomain(userDomains, log, domain);

          if (!matchingDomain)
            return filterLogForViewer.isInheritedRecipient(
              userDomains,
              log,
              email
            );

          if (matchingDomain.group === 'admin') {
            isAdminOfDomain = true;
          }

          if (isAdminOfDomain) return true;

          const emailLower = `${username}@${domain}`.toLowerCase();
          const domainToAliases = nonAdminDomainsToAliases[matchingDomain.id];

          if (!domainToAliases) return false;

          if (
            domainToAliases.includes(`*@${domain}`) ||
            domainToAliases.includes(emailLower)
          )
            return true;

          return false;
        });

        if (filteredBccEmails.length === 0) {
          delete log.meta.session.headers.Bcc;
        } else {
          log.meta.session.headers.Bcc = filteredBccEmails.join(', ');
        }
      }

      let response =
        log?.err?.response ||
        log?.err?.message ||
        log?.meta?.info?.response ||
        log.message;
      if (!isAdmin && log?.err?.isCodeBug === true)
        response = 'An unexpected internal server error has occurred';
      let smtpCode;
      if (log?.err?.responseCode) smtpCode = log?.err?.responseCode;
      if (log.message === 'delivered') smtpCode = 250;
      if (log?.meta?.is_webhook === true) smtpCode = 200;

      // Write row directly to disk
      await write(
        makeDelimitedString([
          // ID
          String(log._id),
          // Session ID
          log.meta.session.id,
          // Date
          dayjs(log.created_at).toISOString(),
          // Level
          log?.meta?.level,
          // Bounce Category
          log.bounce_category || 'none',
          // Bounce Action
          log?.err?.bounceInfo?.action || 'none',
          // Truth Source
          log?.err?.truthSource && log?.err?.truthSource
            ? log.err.truthSource
            : '',
          // SMTP Response
          response,
          // SMTP Code
          smtpCode,
          // From
          log?.meta?.session?.originalFromAddress || '',
          // From Allowlisted
          log?.meta?.session?.isOriginalFromAddressAllowlisted
            ? 'true'
            : 'false',
          // To
          log?.err?.envelope?.to || log?.meta?.session?.headers?.To || '',
          // Subject
          log?.meta?.session?.headers && log.meta.session.headers.Subject
            ? log.meta.session.headers.Subject
            : '',
          // Message-ID
          log?.meta?.session?.headers && log.meta.session.headers['Message-ID']
            ? log.meta.session.headers['Message-ID']
            : '',
          // MAIL FROM
          log?.meta?.session?.envelope?.mailFrom?.address || '',
          // RCPT TO
          log?.meta?.session?.envelope?.rcptTo
            ? log.meta.session.envelope.rcptTo.map((to) => to.address).join(' ')
            : '',
          // Client IP
          log?.meta?.session?.remoteAddress,
          // Client Hostname
          log?.meta?.session?.resolvedClientHostname || '',
          // Client Allowlisted
          log?.meta?.session?.isAllowlisted ? 'true' : 'false',
          // Target Host
          log?.err?.target || '',
          // Target MX Hostname
          log?.err?.mx?.hostname || '',
          // Target MX IP
          log?.err?.mx?.host || '',
          // Target Type
          typeof log?.err?.mx?.ipv4 === 'boolean'
            ? log.err.mx.ipv4
              ? 'IPv4'
              : 'IPv6'
            : '',
          // Opportunistic TLS
          typeof log?.err?.opportunisticTLS === 'boolean'
            ? log.err.opportunisticTLS
              ? 'true'
              : 'false'
            : '',
          // Require TLS
          typeof log?.err?.requireTLS === 'boolean'
            ? log.err.requireTLS
              ? 'true'
              : 'false'
            : '',
          // MX Hostname
          log?.meta?.app?.hostname || '',
          // MX IP
          log?.meta?.app?.ip || '',
          // SPF
          log?.meta?.session?.spf?.status?.result || '',
          // DKIM
          log?.meta?.session?.hadAlignedAndPassingDKIM ? 'true' : 'false',
          // Delivered To
          log?.meta?.info?.envelope?.to &&
          Array.isArray(log.meta.info.envelope.to) &&
          log.meta.info.envelope.to.length > 0
            ? log.meta.info.envelope.to.join(' ')
            : log?.meta?.info?.accepted &&
              Array.isArray(log.meta.info.accepted) &&
              log.meta.info.accepted.length > 0
            ? log.meta.info.accepted.join(' ')
            : log?.message === 'delivered' &&
              log?.meta?.session?.envelope?.rcptTo &&
              Array.isArray(log.meta.session.envelope.rcptTo)
            ? log.meta.session.envelope.rcptTo.map((to) => to.address).join(' ')
            : '',
          // Delivery Time (ms)
          log?.meta?.info?.envelopeTime || log?.meta?.info?.messageTime
            ? String(
                (log.meta.info.envelopeTime || 0) +
                  (log.meta.info.messageTime || 0)
              )
            : '',
          // Message Size (bytes)
          log?.meta?.info?.messageSize ? String(log.meta.info.messageSize) : ''
        ]) + '\n'
      );

      count++;

      if (!Number.isFinite(categories[log.bounce_category]))
        categories[log.bounce_category] = 0;

      // generic category counter
      categories[log.bounce_category]++;

      // truth source blocklist category counter
      if (log.bounce_category === 'blocklist' && log?.err?.truthSource)
        set.add(log.err.truthSource);
    }

    // Close the write stream and wait for the file to be written
    writeStream.end();
    await written;

    // Read the compressed CSV from the temp file
    gzip = await fs.promises.readFile(tmpFilePath);
  } finally {
    // Always clean up the temp file, even if an error occurred
    await fs.promises.rm(tmpFilePath, { force: true });
  }

  // super rudimentary and simple string concatenation
  const list = [];
  for (const key of Object.keys(categories).sort()) {
    list.push(
      `<li><strong>${titleize(humanize(key))}:</strong> ${categories[key]}</li>`
    );
  }

  const message = [];

  if (count === 0)
    message.push(
      `<p>No logs were available to download from ${dayjs(now).format(
        'M/D/YY h:mm A z'
      )}.</p>`
    );
  else
    message.push(
      `<p>Log download from ${dayjs(now).format('M/D/YY h:mm A z')}:</p>`
    );

  if (list.length > 0) {
    message.push(`<ul>`, ...list, `</ul>`);
  }

  if (set.size > 0) {
    message.push(
      `<p>Trusted hosts that were blocked:</p>`,
      `<ul><li>${[...set]
        .sort()
        .map((h) => `<code>${h}</code>`)
        .join('</li><li>')}</li></ul>`
    );
  }

  const subject = `(${count}) Email Deliverability Logs for ${dayjs(now).format(
    'M/D/YY h:mm A z'
  )} (${set.size} trusted hosts blocked)`;

  const filename = `email-deliverability-logs-${dayjs(now).format(
    'YYYY-MM-DD-h-mm-A-z'
  )}.csv`.toLowerCase();

  return {
    subject,
    filename,
    count,
    // gzip-compressed CSV (Buffer)
    gzip,
    set,
    message: message.join('\n')
  };
}

module.exports = getLogsCsv;
