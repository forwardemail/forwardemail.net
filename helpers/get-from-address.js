/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const punycode = require('node:punycode');
const { createRequire } = require('node:module');

// the parser mailauth itself uses for the From header (its own nodemailer)
const addressParser = createRequire(
  require.resolve('mailauth/lib/dkim/dkim-verifier')
)('nodemailer/lib/addressparser');

const SMTPError = require('#helpers/smtp-error');
const { checkHeaderSRS } = require('#helpers/check-srs');
const isEmail = require('#helpers/is-email');
const parseAddresses = require('#helpers/parse-addresses');

const MAX_CROSS_CHECK_LENGTH = 4096;

// white space and the special characters an address ends at (RFC 5322 3.2.3)
const DELIMITERS = /[\s<>()[\]:;,\\"]+/;

// a field as it is sent (see `getHeaderAsSent` in helpers/get-headers.js)
// without its line breaks, which is how it is read once unfolded
function unfold(from) {
  return from.replace(/\r?\n/g, '');
}

// the addresses DMARC (mailauth) reads from a From field as it is sent: it
// gives the field to addressparser with its line breaks, and takes no address
// from the members of a group
function getDmarcAddresses(from) {
  return from.length <= MAX_CROSS_CHECK_LENGTH
    ? addressParser(from.trim())
        .map((addr) => addr?.address)
        .filter(Boolean)
    : [];
}

//
// A From field outside of its quoted strings (each left as its opening `"`)
// and comments, which hold a name or a note, and whether readers may end one
// of them at different places.  They may when the field has an escaped
// character, a square bracket or a bare CR, a quoted string or comment with a
// line break (Python's `email.utils.parseaddr` ends it there) or one that is
// not closed, a comment in a comment, or a closing parenthesis of no comment.
//
function getUnquoted(from) {
  let rest = '';
  let depth = 0;
  let isQuoted = false;
  let isUncertain = /\r(?!\n)|[\\[\]]/.test(from);
  for (let i = 0; i < from.length; i++) {
    const char = from[i];
    if (isQuoted || depth > 0) {
      if (char === '\n' || (depth > 0 && char === '(')) isUncertain = true;
      if (char === '\\') i++;
      else if (isQuoted) isQuoted = char !== '"';
      else if (char === '(') depth++;
      else if (char === ')') depth--;
    } else {
      if (char === ')') isUncertain = true;
      isQuoted = char === '"';
      depth = char === '(' ? 1 : 0;
      rest += depth > 0 ? ' ' : char;
    }
  }

  return isQuoted || depth > 0
    ? { rest: from, isUncertain: true }
    : { rest, isUncertain };
}

// What has an "@" in a From field outside of its quoted strings and comments,
// or anywhere in it when readers may differ on where those are
function getAddressTokens(from) {
  const { rest, isUncertain } = getUnquoted(from);
  return (isUncertain ? from : rest)
    .split(DELIMITERS)
    .filter((token) => token.includes('@'));
}

//
// Whether `address` is the one address a From field names to every reader.
// Mail our users send is held to this (see `Emails.queue`): readers take the
// address of `alias@example.com <other@example.com>`,
// `<alias@example.com> other@example.com` or `other . alias@example.com` from
// different places, and some decode the field first, so such a field was
// checked as one address and shown to its recipients as another.
//
// - as it is sent (`from`) and as it decodes (`decoded`), we read that one
//   address, and DMARC reads no other (it reads none from a group)
// - as it is sent, outside of its quoted strings and comments, it is that
//   address alone, or a name without an "@" (or the address again) and then
//   that address alone in angle brackets, and it has no other "@" there
// - as it decodes, it has no other "@" with text on both sides there (a name
//   may decode to an "@" of its own, e.g. `Jane @ Example`)
//
function isOnlyAddress(from, decoded, address) {
  if (typeof from !== 'string' || typeof decoded !== 'string') return false;
  const isAddress = (value) => value.toLowerCase() === address.toLowerCase();
  const getWords = (value) => value.split(/[\s,;]+/).filter(Boolean);
  const { rest } = getUnquoted(from);
  const [, name, inner, tail] = /^([^<>]*)<([^<>]*)>([^<>]*)$/.exec(rest) || [];
  return (
    (inner === undefined
      ? getWords(rest).length === 1 && isAddress(getWords(rest)[0])
      : isAddress(inner.trim()) &&
        getWords(tail).length === 0 &&
        (!name.includes('@') || isAddress(name.trim()))) &&
    getAddressTokens(from).every((token) => isAddress(token)) &&
    getAddressTokens(decoded).every(
      (token) => isAddress(token) || !/[^@]@[^@]/.test(token)
    ) &&
    [unfold(from), decoded].every((value) => {
      const addresses = parseAddresses(value);
      return addresses.length === 1 && isAddress(addresses[0]);
    }) &&
    getDmarcAddresses(from).every((value) => isAddress(value))
  );
}

// (`originalFrom` is the From field as it is sent, not decoded)
function getFromAddress(originalFrom) {
  if (!originalFrom)
    throw new SMTPError(
      'Your message is not RFC 5322 compliant, please include a valid "From" header'
    );

  //
  // parse the original from and ensure that there is one valid email address
  //
  // <https://github.com/nodemailer/nodemailer/issues/1102>
  // <https://github.com/jackbearheart/email-addresses/issues/12>
  //
  // TODO: we probably should rewrite this with something else (!!!!)
  //
  const originalFromAddresses = parseAddresses(unfold(originalFrom));

  if (originalFromAddresses.length !== 1)
    throw new SMTPError(
      'Your message must contain one valid email address in the "From" header'
    );

  //
  // DMARC (mailauth) takes the From address from nodemailer's addressparser,
  // which reads it from the angle brackets.  For a header whose display name
  // is itself an address, e.g. `support@example.com <attacker@evil.com>` or
  // `alice@example.org via Group <group@example.net>` (not valid RFC 5322,
  // but sent by some list managers), the parser above takes the display name
  // instead, so every check that trusts this address after DMARC passed
  // (impersonation, allowlists, DMARC policy) would have trusted a domain
  // that was never authenticated.  The address in the angle brackets is the
  // sender (it is what DMARC authenticated), so it is used, without the
  // quotes of a local part that needs none.  One that cannot be used, e.g.
  // `support@example.com <attacker@evil.com.>`, is still the one DMARC
  // authenticated, so the field is refused: the display name is not the
  // sender.  (Only for headers of ordinary length: addressparser is slow on
  // very long values, see helpers/parse-addresses.js.)
  //
  let [address] = originalFromAddresses;
  const dmarcAddresses = getDmarcAddresses(originalFrom);
  if (dmarcAddresses.length === 1) {
    const dmarcAddress = dmarcAddresses[0].replace(/^"([^"\\]+)"@/, '$1@');
    if (dmarcAddress.toLowerCase() !== address.toLowerCase()) {
      if (!isEmail(dmarcAddress))
        throw new SMTPError(
          'Your message must contain one valid email address in the "From" header'
        );
      address = dmarcAddress;
    }
  }

  // (`punycode.toASCII` below drops what follows a second "@", and DMARC is
  //  checked for the domain that follows the first one)
  if (address.indexOf('@') !== address.lastIndexOf('@'))
    throw new SMTPError(
      'Your message must contain one valid email address in the "From" header'
    );

  // set original from address that was parsed
  // (an SRS address only on our own domain, see `checkHeaderSRS`)
  return checkHeaderSRS(punycode.toASCII(address)).toLowerCase();
}

module.exports = getFromAddress;
module.exports.isOnlyAddress = isOnlyAddress;
