/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const isDaneError = require('./is-dane-error');
const isRequireTLSError = require('./is-requiretls-error');
const isTimeoutError = require('./is-timeout-error');
const isSocketError = require('./is-socket-error');

const HTTP_RETRY_STATUS_CODES = new Set([408, 413, 429, 550]);

const HTTP_RETRY_ERROR_CODES = new Set([
  'ETIMEDOUT',
  //
  // NOTE: ECONNABORTED occurs when the request times out
  //       <https://github.com/visionmedia/superagent/blob/29fd1f917a6cc78c9a2a9984269c06f8b4e63dcb/src/request-base.js#L773>
  //       (and we should indicate SMTP response to retry later in case the webhook server resolves itself)
  //
  'ECONNABORTED',
  'ECONNRESET',
  'EADDRINUSE',
  'ECONNREFUSED',
  'EPIPE',
  'ENOTFOUND',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'EADDRNOTAVAIL',
  'ENETDOWN',
  'ENETRESET',

  // undici related errors
  // <https://github.com/nodejs/undici/blob/main/docs/api/Errors.md>
  'UND_ERR',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_HEADERS_OVERFLOW',
  'UND_ERR_BODY_TIMEOUT',
  // NOTE: we do not want to include this: 'UND_ERR_RESPONSE_STATUS_CODE'
  'UND_ERR_INVALID_ARG',
  'UND_ERR_INVALID_RETURN_VALUE',
  'UND_ERR_ABORTED',
  'UND_ERR_DESTROYED',
  'UND_ERR_CLOSED',
  'UND_ERR_SOCKET',
  'UND_ERR_NOT_SUPPORTED',
  'UND_ERR_REQ_CONTENT_LENGTH_MISMATCH',
  'UND_ERR_RES_CONTENT_LENGTH_MISMATCH',
  'UND_ERR_INFO',
  'UND_ERR_RES_EXCEEDED_MAX_SIZE'
]);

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
  'ENODATA',
  'ENOMEM',
  'ENONAME',
  'ENOTFOUND',
  'ENOTIMP',
  'ENOTINITIALIZED',
  'EOF',
  'EREFUSED',
  'ESERVFAIL',
  'ETIMEOUT'
]);

//
// The DNS errors of a lookup that got no answer: our resolver timed out,
// failed, was refused or throttled (e.g. Cloudflare limiting our servers), or
// was cancelled. Not ENOTFOUND or ENODATA, which are answers (the name or its
// records do not exist), nor a name that cannot be looked up (EBADNAME).
//
const TEMPORARY_DNS_CODES = new Set([
  'EADDRGETNETWORKPARAMS',
  'EAI_AGAIN',
  'EAI_FAIL',
  'EBADQUERY',
  'EBADRESP',
  'ECANCELLED',
  'EDESTRUCTION',
  'EFORMERR',
  'ELOADIPHLPAPI',
  'ENOTIMP',
  'ENOTINITIALIZED',
  'EREFUSED',
  'ESERVFAIL',
  'ETIMEOUT'
]);

// (codes a lookup also fails with, that other errors have too, e.g. a
//  connection refused: only from a lookup, see `isLookup`)
const SHARED_DNS_CODES = new Set([
  'ECANCELED',
  'ECONNREFUSED',
  'EFILE',
  'ENOMEM',
  'EOF'
]);

// whether an error is from a DNS lookup (Node's resolver and Tangerine set its
// `syscall`, mx-connect its `category`, nodemailer its code)
function isLookup(err) {
  return (
    err.code === 'EDNS' ||
    err.category === 'dns' ||
    (typeof err.syscall === 'string' &&
      /^(?:query|getaddrinfo|gethostbyaddr)/i.test(err.syscall))
  );
}

// (the code a lookup error was written with: "queryMx ETIMEOUT example.com",
//  as Node's resolver and Tangerine write it, or nodemailer's own lookup that
//  timed out, "DNS lookup for smtp.example.com timed out")
const REGEX_DNS_QUERY_CODE =
  /^(?:query[A-Z][A-Za-z]*|getaddrinfo|getHostByAddr) (E[A-Z_]+) /;
const REGEX_DNS_LOOKUP_TIMED_OUT = /^DNS lookup for \S+ timed out/;

//
// Whether an error is, or was caused by, a DNS lookup that got no answer (see
// `TEMPORARY_DNS_CODES`), so it is about our resolver (or the one asked)
// right now and not about anyone's setup: such a failure is retried, and never
// emailed to customers as a problem with their domain, alias or message (e.g.
// the forwarding issue, domain configuration and outbound SMTP emails).
//
// Looks at its code, nodemailer's `originalCode` (its EDNS errors), the
// errors it was made from (`cause`, Tangerine's `error` and `errors`), and,
// for an error whose code was lost (e.g. stored and read back), its message.
//
function isTemporaryDnsError(err, depth = 0) {
  if (!err || typeof err !== 'object' || depth > 3) return false;
  for (const code of [err.code, err.originalCode])
    if (
      typeof code === 'string' &&
      (TEMPORARY_DNS_CODES.has(code) ||
        (SHARED_DNS_CODES.has(code) && isLookup(err)))
    )
      return true;

  // (by its message only when it has no code, as when it was stored without
  //  one: a reply from a mail server can say anything)
  if (typeof err.code !== 'string')
    for (const message of [err.message, err._message]) {
      if (typeof message !== 'string') continue;
      if (REGEX_DNS_LOOKUP_TIMED_OUT.test(message)) return true;
      const match = REGEX_DNS_QUERY_CODE.exec(message);
      if (
        match &&
        (TEMPORARY_DNS_CODES.has(match[1]) || SHARED_DNS_CODES.has(match[1]))
      )
        return true;
    }

  if (
    isTemporaryDnsError(err.cause, depth + 1) ||
    isTemporaryDnsError(err.error, depth + 1)
  )
    return true;
  return (
    Array.isArray(err.errors) &&
    err.errors.some((error) => isTemporaryDnsError(error, depth + 1))
  );
}

const MAIL_RETRY_ERROR_CODES = new Set([
  'ECONNRESET',
  'ESOCKET',
  'ECONNECTION',
  'ETIMEDOUT',
  'EDNS',
  'EPROTOCOL',
  'EPROTO'
]);

//
// TLS/SSL related error codes that should be retried
// These can occur due to transient TLS handshake failures
// <https://nodejs.org/api/tls.html>
//
const TLS_RETRY_ERROR_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_CHAIN_TOO_LONG',
  'CERT_NOT_YET_VALID',
  'CERT_REJECTED',
  'CERT_SIGNATURE_FAILURE',
  'CERT_UNTRUSTED',
  'CRL_HAS_EXPIRED',
  'CRL_NOT_YET_VALID',
  'CRL_SIGNATURE_FAILURE',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_SSL_PROTOCOL_ERROR'
]);

//
// websocket-as-promised: the connection dropped after the request was sent,
// or no response came in time, so the SQLite server may have run it already
// (or may still be running it), and only a request that is safe to run twice
// is sent again (see helpers/create-websocket-as-promised.js)
//
// (`_message` once refineAndLogError replaced the message)
function isClosedBeforeResponse(err) {
  return [err?.message, err?._message].some(
    (message) =>
      typeof message === 'string' &&
      (message.includes('WebSocket closed with reason') ||
        message.includes('WebSocket request was rejected by timeout'))
  );
}

//
// A request that timed out may still be running on the SQLite server (it
// cannot be cancelled there), so sending it again only adds the same work to
// a server that is already behind
//
function isRequestTimeout(err) {
  return [err?.message, err?._message].some(
    (message) =>
      typeof message === 'string' &&
      message.includes('WebSocket request was rejected by timeout')
  );
}

function isRetryableError(err) {
  //
  // RFC 7672 Section 2.2: DANE verification failures are permanent errors.
  // They MUST NOT be retried or downgraded to plaintext delivery.
  // The certificate did not match the TLSA record — retrying will not help.
  //
  if (isDaneError(err)) return false;

  if (isTimeoutError(err)) return true;
  if (isSocketError(err)) return true;

  // websocket-as-promised: the connection dropped before the response
  // (e.g. the SQLite server restarted), retried as a timeout is
  if (
    isClosedBeforeResponse(err) ||
    (typeof err?.message === 'string' &&
      err.message.includes('WebSocket is not opened'))
  )
    return true;

  // RFC 8689: REQUIRETLS errors should be retried (try other MX hosts)
  if (isRequireTLSError(err)) return true;

  // Error {
  //   address: '192.168.1.16',
  //   category: 'network',
  //   code: 'ECONNRESET',
  //   errno: -54,
  //   port: 30972,
  //   response: 'Network error: Network error when connecting to MX server 192.168.1.16[192.168.1.16] for 192.168.1.16: Connection reset by peer',
  //   syscall: 'connect',
  //   temporary: true,
  //   message: 'Network error when connecting to MX server 192.168.1.16[192.168.1.16] for 192.168.1.16: Connection reset by peer',
  // }
  if (err?.temporary === true) return true;

  if (
    typeof err.code === 'string' &&
    (DNS_RETRY_CODES.has(err.code) ||
      HTTP_RETRY_ERROR_CODES.has(err.code) ||
      MAIL_RETRY_ERROR_CODES.has(err.code) ||
      TLS_RETRY_ERROR_CODES.has(err.code))
  )
    return true;

  //
  // Handle "TypeError: fetch failed" errors from undici/Node.js fetch
  // These errors wrap the underlying cause in err.cause
  // <https://github.com/nodejs/undici/issues/1248>
  // <https://github.com/nodejs/node/issues/48318>
  //
  if (
    err.message === 'fetch failed' &&
    err.cause &&
    typeof err.cause.code === 'string' &&
    (DNS_RETRY_CODES.has(err.cause.code) ||
      HTTP_RETRY_ERROR_CODES.has(err.cause.code) ||
      MAIL_RETRY_ERROR_CODES.has(err.cause.code) ||
      TLS_RETRY_ERROR_CODES.has(err.cause.code))
  )
    return true;

  //
  // mx-connect has "err.category" property set that is either:
  //
  // - dns (e.g. 550 error, will start with "550 " string in err.response)
  // - compliancy (not properly formatted IP address)
  // - connect
  // - network
  // - policy (MTA-STS issue)
  //
  // and we want to retry for up to 5 days for all permanent DNS errors
  // (but for a recipient's domain with no MX, A or AAAA record at all, which
  //  bounces at once, see `helpers/process-email.js`)
  //
  if (
    err.category === 'dns' &&
    typeof err.response === 'string' &&
    err.response.startsWith('550 ')
  )
    return true;

  if (typeof err.status === 'number' && HTTP_RETRY_STATUS_CODES.has(err.status))
    return true;

  // undici v7 uses statusCode instead of status
  if (
    typeof err.statusCode === 'number' &&
    HTTP_RETRY_STATUS_CODES.has(err.statusCode)
  )
    return true;

  if (err.responseCode === 421) return true;

  // Database was evicted from LRU cache mid-operation; caller should re-acquire
  if (
    typeof err.message === 'string' &&
    err.message.includes('database connection is not open')
  )
    return true;

  //
  // SQLite transient errors that should be retried
  // (busy, locked, protocol, I/O errors that resolve after WAL checkpoint)
  //
  if (
    typeof err.code === 'string' &&
    (err.code === 'SQLITE_BUSY' ||
      err.code === 'SQLITE_LOCKED' ||
      err.code === 'SQLITE_PROTOCOL' ||
      err.code === 'SQLITE_IOERR')
  )
    return true;

  //
  // NOTE: 'no such table' and 'database disk image is malformed' are
  // NOT retryable — they are permanent errors that will never succeed
  // on retry and waste 10s (10 retries × 1s) blocking the worker.
  //
  if (
    typeof err.message === 'string' &&
    (err.message.includes('busy executing a query') ||
      err.message.includes('database is locked'))
  )
    return true;

  if (
    err.isBoom &&
    err?.output?.statusCode &&
    HTTP_RETRY_STATUS_CODES.has(err.output.statusCode)
  )
    return true;

  return false;
}

module.exports = isRetryableError;
module.exports.isTemporaryDnsError = isTemporaryDnsError;
module.exports.isClosedBeforeResponse = isClosedBeforeResponse;
module.exports.isRequestTimeout = isRequestTimeout;
