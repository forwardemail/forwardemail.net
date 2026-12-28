/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { Buffer } = require('node:buffer');

const Boom = require('@hapi/boom');
const Email = require('email-templates');
const humanize = require('humanize-string');
const mongoose = require('mongoose');
const nodemailer = require('nodemailer');
const striptags = require('striptags');
const titleize = require('titleize');
const { boolean } = require('boolean');
const { decode } = require('html-entities');

const isEmail = require('./is-email');
const getEmailLocals = require('./get-email-locals');
const logger = require('./logger');
const { generateUnsubscribeLink, hashEmail } = require('./unsubscribe');
const _ = require('./lodash');

const config = require('#config');
const env = require('#config/env');

/*
const emailConn = mongoose.connections.find(
  (conn) => conn[Symbol.for('connection.name')] === 'MONGO_URI'
);
if (!emailConn) throw new Error('Mongoose connection does not exist');
const emailTemplates = new EmailTemplates(config.email);
const emailTemplatesFallback = new EmailTemplates({
  ...config.email,
  transport: nodemailer.createTransport({
    host: env.SMTP_TRANSPORT_HOST,
    port: env.SMTP_TRANSPORT_PORT,
    secure: env.SMTP_TRANSPORT_SECURE,
    auth: {
      user: env.SMTP_TRANSPORT_USER,
      pass: env.SMTP_TRANSPORT_PASS
    },
    logger,
    debug: boolean(env.TRANSPORT_DEBUG)
  })
});
*/

const transport = nodemailer.createTransport({
  host: env.SMTP_TRANSPORT_HOST,
  port: env.SMTP_TRANSPORT_PORT,
  secure: env.SMTP_TRANSPORT_SECURE,
  auth: {
    user: env.SMTP_TRANSPORT_USER,
    pass: env.SMTP_TRANSPORT_PASS
  },
  // NOTE: Do NOT use the app logger here. Nodemailer transport logging
  // triggers the full logger pipeline (pre-hook serialization + post-hook
  // MongoDB save) for every SMTP command. Under load this creates a
  // vicious feedback loop: slow SMTP → nodemailer logs → MongoDB pressure
  // → pool exhaustion → queue freeze → more SMTP backlog.
  // logger,
  debug: boolean(env.TRANSPORT_DEBUG),
  // Prevent alert emails from hanging indefinitely when the SMTP
  // transport host (our own service) is rate-limiting or overloaded.
  // Without these, nodemailer defaults to 2min connect / 10min socket
  // which can block processEmail for the entire duration.
  connectionTimeout: 10000, // 10s to establish TCP connection
  greetingTimeout: 15000, // 15s to receive SMTP greeting
  socketTimeout: 30000 // 30s for any socket inactivity
});

const email = new Email({ ...config.email, transport });

let conn;

// emails an account needs, which cannot be unsubscribed from
const criticalTemplates = new Set([
  'verify',
  'reset-password',
  'change-email',
  'account-update',
  'domain-update',
  'recovery',
  'payment',
  'payment-reminder',
  'alert',
  'inquiry',
  'inquiry-response',
  'storage-upgrade'
]);

// the addresses in the To, Cc and Bcc headers of a message
function getRecipients(message) {
  const emails = [];
  for (const key of ['to', 'cc', 'bcc']) {
    if (isEmail(message[key])) {
      emails.push(message[key].toLowerCase());
    } else if (_.isArray(message[key])) {
      for (const addr of message[key]) {
        if (isEmail(addr)) emails.push(addr.toLowerCase());
      }
    }
  }

  return emails;
}

// takes the addresses that unsubscribed out of those headers
function removeRecipients(message, optedOutEmails) {
  for (const key of ['to', 'cc', 'bcc']) {
    if (isEmail(message[key])) {
      if (optedOutEmails.includes(message[key].toLowerCase()))
        delete message[key];
    } else if (_.isArray(message[key])) {
      message[key] = message[key].filter((v) =>
        isEmail(v) ? !optedOutEmails.includes(v.toLowerCase()) : true
      );
      if (_.isEmpty(message[key])) delete message[key];
    }
  }
}

// what is logged for an email: never the bodies or attachment contents
// (logging the whole payload serialized every report and attachment into
// the log and its database copy)
function summarize(data) {
  const message = _.isObject(data?.message) ? data.message : {};
  const summary = {
    template: data?.template,
    message: {
      to: message.to,
      cc: message.cc,
      bcc: message.bcc,
      subject: message.subject
    }
  };

  if (_.isArray(message.attachments))
    summary.message.attachments = message.attachments.map((a) => ({
      filename: a?.filename,
      size:
        typeof a?.content === 'string'
          ? Buffer.byteLength(a.content)
          : Buffer.isBuffer(a?.content)
          ? a.content.length
          : undefined
    }));

  if (_.isObject(data?.locals)) {
    summary.locals = _.omit(data.locals, ['message']);
    if (typeof data.locals.message === 'string')
      summary.locals.message =
        data.locals.message.length > 1000
          ? `${data.locals.message.slice(0, 1000)}…`
          : data.locals.message;
  }

  return summary;
}

module.exports = async (data) => {
  try {
    logger.info('sending email', { data: summarize(data) });
    if (!_.isObject(data.locals)) data.locals = {};
    const emailLocals = await getEmailLocals();
    Object.assign(data.locals, emailLocals);
    if (data?.message?.subject)
      data.message.subject = decode(striptags(data.message.subject));

    //
    // if `template` was set and it's included in `config.optOutTemplates`
    // then go through `data.to`, `data.cc`, `data.bcc` and
    // if the value is an array, iterate over each
    // otherwise if it's a string then check it using a simple
    // `Users.exists({ email: someEmailAddress, opt_out_templates: template });
    // and if a value is returned (e.g. non null) then continue along
    // otherwise the user specifically opted out from these emails
    //
    const isCriticalEmail =
      typeof data?.template === 'string' &&
      criticalTemplates.has(data.template);

    // (whether it had recipients before those that unsubscribed are removed)
    const hadRecipients =
      _.isObject(data.message) && getRecipients(data.message).length > 0;

    if (
      _.isObject(data.message) &&
      typeof data?.template === 'string' &&
      config.optOutTemplates.includes(data.template)
    ) {
      const emails = getRecipients(data.message);
      if (emails.length > 0) {
        if (!conn)
          conn = mongoose.connections.find(
            (conn) => conn[Symbol.for('connection.name')] === 'MONGO_URI'
          );
        if (!conn) throw new Error('Mongoose connection does not exist');
        const optedOutEmails = await conn.models.Users.distinct('email', {
          email: {
            $in: emails
          },
          opt_out_templates: data.template
        });
        removeRecipients(data.message, optedOutEmails);
      }
    }

    //
    // An address without an account that unsubscribed (see the unsubscribe
    // controller) is not sent what it unsubscribed from either: every email
    // with an unsubscribe link, or the one kind it was sent
    //
    if (
      _.isObject(data.message) &&
      typeof data?.template === 'string' &&
      !isCriticalEmail
    ) {
      const emails = getRecipients(data.message);
      if (emails.length > 0) {
        // (required here: the models require this helper)
        const EmailOptOuts = require('#models/email-opt-outs');
        const hashes = await EmailOptOuts.distinct('hash', {
          hash: { $in: emails.map((email) => hashEmail(email)) },
          $or: [{ all: true }, { templates: data.template }]
        });
        if (hashes.length > 0)
          removeRecipients(
            data.message,
            emails.filter((email) => hashes.includes(hashEmail(email)))
          );
      }
    }

    // safeguard
    if (
      !data?.message?.raw &&
      ((!data?.message?.to && !_.isArray(data?.message?.to)) ||
        data.message.to.length === 0) &&
      ((!data?.message?.cc && !_.isArray(data?.message?.cc)) ||
        data.message.cc.length === 0) &&
      ((!data?.message?.bcc && !_.isArray(data?.message?.bcc)) ||
        data.message.bcc.length === 0)
    ) {
      let msg =
        'Email must contain at least one valid address in the To, Cc, or Bcc headers.';
      if (typeof data?.template === 'string')
        msg += ` Recipients may have unsubscribed from ${humanize(
          titleize(data.template)
        )} emails.`;
      const err = Boom.badRequest(msg);
      // (every recipient unsubscribed: callers may count it as sent)
      if (hadRecipients) err.noRecipients = true;
      throw err;
    }

    //
    // Add List-Unsubscribe and List-Unsubscribe-Post headers for one-click unsubscribe (RFC 8058)
    // This enables mail clients to show an "Unsubscribe" button
    //
    // Get the primary recipient email for the unsubscribe link
    let recipientEmail;
    if (isEmail(data?.message?.to)) {
      recipientEmail = data.message.to;
    } else if (_.isArray(data?.message?.to) && data.message.to.length > 0) {
      // Get the first valid email from the array
      for (const addr of data.message.to) {
        if (isEmail(addr)) {
          recipientEmail = addr;
          break;
        }
      }
    }

    // Only add unsubscribe headers if we have a recipient email
    // and this is not a critical account email (like password reset, verification, etc.)
    if (recipientEmail && !isCriticalEmail) {
      // Determine the locale from data.locals or default to 'en'
      const locale = data?.locals?.locale || 'en';

      // Determine if this is a template-specific unsubscribe or global
      // If template is in optOutTemplates, use template-specific unsubscribe
      // Otherwise, use global unsubscribe (null template)
      const template =
        typeof data?.template === 'string' &&
        config.optOutTemplates.includes(data.template)
          ? data.template
          : null;

      const unsubscribeUrl = generateUnsubscribeLink(
        recipientEmail,
        template,
        locale
      );

      // Initialize headers object if it doesn't exist
      if (!_.isObject(data.message.headers)) {
        data.message.headers = {};
      }

      // Add List-Unsubscribe header with HTTP URL (RFC 2369)
      // Format: <URL>
      data.message.headers['List-Unsubscribe'] = `<${unsubscribeUrl}>`;

      // Add List-Unsubscribe-Post header for one-click unsubscribe (RFC 8058)
      // This tells mail clients they can POST to the URL to unsubscribe
      data.message.headers['List-Unsubscribe-Post'] =
        'List-Unsubscribe=One-Click';

      // Pass the unsubscribe URL to the template locals for the email footer
      data.locals.unsubscribeUrl = unsubscribeUrl;
    }

    const info = await email.send(data);
    return { info };
  } catch (err) {
    if (err.noRecipients) logger.debug(err, { data: summarize(data) });
    else logger.error(err, { data: summarize(data) });
    throw err;
  }
};

// (our SMTP server, to send a raw message through it)
module.exports.transport = transport;

// TODO: temp reverted until we figure out issue
/*
// TODO: email-templates should strip tags from HTML in subject
module.exports = async (data) => {
  try {
    if (
      !conn?.models?.Users ||
      !conn?.models?.Domains ||
      !emailConn?.models?.Emails
    )
      throw new TypeError('Models were not available');

    logger.info('sending email', { data });
    if (!_.isObject(data.locals)) data.locals = {};
    const emailLocals = await getEmailLocals();
    Object.assign(data.locals, emailLocals);
    if (data?.message?.subject)
      data.message.subject = decode(striptags(data.message.subject));

    const adminIds = await conn.models.Users.distinct('_id', {
      group: 'admin'
    });

    const domain = await conn.models.Domains.findOne({
      name: env.WEB_HOST,
      'members.user': { $in: adminIds },
      has_txt_record: true
    }).populate(
      'members.user',
      `id plan ${config.userFields.isBanned} ${config.userFields.hasVerifiedEmail} ${config.userFields.planExpiresAt} ${config.userFields.stripeSubscriptionID} ${config.userFields.paypalSubscriptionID}`
    );

    // alert admins they can configure and verify domain for faster email queueing
    if (!domain) {
      const err = new TypeError(
        `Configure and verify a new admin-owned domain for ${env.WEB_HOST} for faster email queuing`
      );
      err.isCodeBug = true;
      logger.fatal(err);
    }

    // info.message is a stream
    let info = domain
      ? await emailTemplates.send(data)
      : await emailTemplatesFallback.send(data);
    let email = null;

    if (domain) {
      try {
        email = await emailConn.models.Emails.queue({
          user: adminIds[0],
          info,
          domain,
          catchall: true
        });
      } catch (err) {
        err.isCodeBug = true;
        logger.fatal(err);
        // fallback
        info = await emailTemplatesFallback.send(data);
      }
    }

    return { info, email };
  } catch (err) {
    logger.error(err, { data });
    throw err;
  }
};
*/
