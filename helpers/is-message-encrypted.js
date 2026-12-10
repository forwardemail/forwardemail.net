/*
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * This file incorporates work covered by the following copyright and
 * permission notice:
 *
 *   WildDuck Mail Agent is licensed under the European Union Public License 1.2 or later.
 *   https://github.com/nodemailer/wildduck
 */

const { Buffer } = require('node:buffer');

const libmime = require('libmime');

// (S/MIME types of application/pkcs7-mime that are not encrypted, RFC 8551
//  section 3.2.2)
const NOT_ENVELOPED = new Set(['signed-data', 'certs-only', 'compressed-data']);

//
// Which encryption a message already has: "pgp", "smime" or false (each
// encrypting helper leaves alone only a message encrypted its own way, see
// `helpers/encrypt-message.js` and `helpers/encrypt-message-smime.js`)
//
// <https://github.com/nodemailer/wildduck/blob/a15878c7d709473c5b0d4eec2062e9425c9b5e31/lib/message-handler.js#L1688>
function getEncryption(raw) {
  if (typeof raw === 'string') raw = Buffer.from(raw);
  else if (typeof raw === 'object' && Array.isArray(raw.chunks) && raw.chunklen)
    raw = Buffer.concat(raw.chunks, raw.chunklen);

  if (!Buffer.isBuffer(raw)) throw new TypeError('Raw must be a Buffer');

  let headerEnd = raw.length;

  // split the message into header and body
  // (the bytes before `i` are read from `raw` itself: an array of the last
  // ones, shifted for every byte, took seconds for a header of megabytes,
  // and this runs for every message forwarded or sent)
  for (let i = 0, len = raw.length; i < len; i++) {
    let pos = 0;
    if (raw[i - pos] !== 0x0a) {
      continue;
    }

    pos++;
    if (raw[i - pos] === 0x0d) {
      pos++;
    }

    if (raw[i - pos] !== 0x0a) {
      continue;
    }

    pos++;
    if (raw[i - pos] === 0x0d) {
      pos++;
    }

    // we have a match!'
    headerEnd = i + 1 - pos;
    break;
  }

  const header = raw.slice(0, headerEnd);

  //
  // its Content-Type (unfolded, the first one), and the encryption it names:
  // what a message says of itself is not taken at its word, as any sender
  // could otherwise have their plaintext stored or forwarded unencrypted to
  // a recipient who asked for encryption, by calling it encrypted:
  //
  // - OpenPGP (RFC 3156): multipart/encrypted for application/pgp-encrypted,
  //   with an OpenPGP message in it
  // - S/MIME (RFC 8551): application/pkcs7-mime that is not only signed,
  //   certificates or compressed (its smime-type; none is enveloped-data)
  //
  const field = header
    .toString('binary')
    .split(/\r?\n(?![ \t])/)
    .find((line) => /^content-type\s*:/i.test(line));
  if (!field) return false;

  const { value, params } = libmime.parseHeaderValue(
    field.slice(field.indexOf(':') + 1).replace(/\r?\n[ \t]+/g, ' ')
  );
  const type = value.trim().toLowerCase();

  if (
    type === 'multipart/encrypted' &&
    String(params.protocol || '').toLowerCase() ===
      'application/pgp-encrypted' &&
    raw.includes('-----BEGIN PGP MESSAGE-----', headerEnd)
  )
    return 'pgp';

  if (
    (type === 'application/pkcs7-mime' ||
      type === 'application/x-pkcs7-mime') &&
    !NOT_ENVELOPED.has(String(params['smime-type'] || '').toLowerCase())
  )
    return 'smime';

  return false;
}

function isMessageEncrypted(raw) {
  return getEncryption(raw) !== false;
}

module.exports = isMessageEncrypted;
module.exports.getEncryption = getEncryption;
