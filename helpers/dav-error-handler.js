/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { Buffer } = require('node:buffer');
const Boom = require('@hapi/boom');
const statuses = require('statuses');

const isCodeBug = require('#helpers/is-code-bug');
const isTimeoutError = require('#helpers/is-timeout-error');

// how long a client waits before it retries after a transient error
const RETRY_AFTER_SECONDS = '30';

const XML_ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;'
};

function escapeXML(str) {
  return String(str).replaceAll(/["&'<>]/g, (char) => XML_ESCAPES[char]);
}

function getStatus(err) {
  const status = err.isBoom ? err.output.statusCode : err.status;
  return Number.isInteger(status) && status >= 400 && status < 600
    ? status
    : 500;
}

//
// Error responses for the CalDAV and CardDAV servers.
//
// The API's error handler (koa-better-error-handler) answers in text, JSON
// or HTML, as the request's Accept header allows.  DAV clients ask for
// `text/xml` or `application/xml` (eM Client, DAVx5), which it cannot
// answer, so it replaced the status of every error with 406 Not
// Acceptable: an unauthenticated request got 406 where the client waited
// for 401 to send its credentials, and a transient failure looked like a
// permanent refusal.  Those requests now get the error's own status, with
// a DAV error body.
//
// A transient failure (a database lock or timeout, a Redis or MongoDB
// connection error) is 503 with Retry-After, whatever the Accept header,
// so the client syncs again later rather than reporting a failure.
//
function davErrorHandler(onerror) {
  return function (err) {
    // (a status of 500 is what the middleware before gave any error)
    if (
      err &&
      !err.isBoom &&
      (err.status === undefined || err.status === 500) &&
      isTimeoutError(err)
    ) {
      Boom.boomify(err, { statusCode: 503 });
      if (!this.headerSent) this.set('Retry-After', RETRY_AFTER_SECONDS);
    }

    if (!err || this.accepts(['text', 'json', 'html']))
      return onerror.call(this, err);

    const status = getStatus(err);
    err.status = status;
    err.statusCode = status;
    this.app.emit('error', err, this);
    if (this.headerSent || !this.writable) return;

    // (as the API's error handler does: e.g. the Accept-Encoding of a
    //  refused request encoding, or the WWW-Authenticate of a Boom error)
    for (const headers of [err.headers, err.isBoom && err.output.headers]) {
      if (headers && typeof headers === 'object') this.set(headers);
    }

    // nothing of a server error or a code bug is told to the client
    const message =
      status >= 500 || isCodeBug(err)
        ? statuses.message[status] || 'Internal Server Error'
        : (err.isBoom ? err.output.payload.message : err.message) ||
          statuses.message[status];

    this.status = status;
    this.type = 'application/xml; charset=utf-8';
    this.body = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<D:error xmlns:D="DAV:">',
      `  <D:status>HTTP/1.1 ${status} ${escapeXML(message)}</D:status>`,
      '</D:error>',
      ''
    ].join('\n');
    this.length = Buffer.byteLength(this.body);
    this.res.end(this.body);
  };
}

module.exports = davErrorHandler;
