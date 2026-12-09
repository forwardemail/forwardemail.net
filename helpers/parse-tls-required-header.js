/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { Buffer } = require('node:buffer');

/**
 * Parse TLS-Required header from raw message (RFC 8689 Section 5)
 * @param {Buffer|String} raw - Raw email message
 * @returns {Object} - { tlsOptional: boolean }
 */
function parseTLSRequiredHeader(raw) {
  // Extract headers (everything before first blank line)
  // (a Buffer is searched as it is, so that only the headers are decoded and
  // not the whole message)
  const headerEnd = raw.indexOf('\r\n\r\n');
  const end = headerEnd === -1 ? raw.length : headerEnd;
  const headers = Buffer.isBuffer(raw)
    ? raw.toString('utf8', 0, end)
    : raw.slice(0, end);

  // Look for TLS-Required header (case-insensitive)
  const match = headers.match(/^tls-required:\s*(.+?)$/im);

  if (!match) {
    return { tlsOptional: false };
  }

  const value = match[1].trim();

  // RFC 8689 Section 5: Only valid value is "No"
  if (value.toLowerCase() === 'no') {
    return { tlsOptional: true };
  }

  return { tlsOptional: false };
}

module.exports = parseTLSRequiredHeader;
