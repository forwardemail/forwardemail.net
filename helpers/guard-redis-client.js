/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { Buffer } = require('node:buffer');

const IORedis = require('ioredis');
const ms = require('ms');
const { CONNECTION_CLOSED_ERROR_MSG } = require('ioredis/built/utils');

//
// ioredis sends the commands a closed connection did not answer again on the
// next one.  When the server closes the connection because of one of them
// (e.g. a command it refuses as a protocol error), that command is sent again
// on every connection, which closes again, without end: ioredis's limit of
// retries (`maxRetriesPerRequest`) starts counting again each time a
// connection is ready.  Meanwhile nothing the process asks of Redis is
// answered, the growing queue is written out again twice a second (holding
// the event loop for seconds) and memory grows until the process is
// restarted.
//
// So when a connection closes with commands not answered for the second time
// within 10 seconds, they fail with ioredis's own "Connection is closed."
// error (which `isRedisError` knows, e.g. a 421 to try again later) instead
// of being sent a third time.  The first time (a restart of Redis, a network
// fault) is left to ioredis as before: its commands are sent again, unless
// there are more than 10,000 of them.  That many are only waiting when Redis
// had stopped answering well before the connection closed, so their callers
// have given up, and sending them all again at once is the flood (hundreds of
// megabytes in one write) that this guards against.
//
// Every client of this process is covered (see `config/env.js`): the ones
// libraries and models make too, and the ones made later by `duplicate()`.
//
const AGAIN_WITHIN = ms('10s');
const MAX_SENT_AGAIN = 10_000;
const ALERT_EVERY = ms('1h');
const guarded = new WeakSet();
let alertedAt = 0;

// the command first in line: its name, how much was sent with it, and the
// part of its key before the first colon (never a value, nor a whole key)
function describe(command) {
  const args = Array.isArray(command?.args) ? command.args : [];
  const scripted = ['eval', 'evalsha', 'fcall'].includes(command?.name);
  return {
    command: command?.name,
    args: args.length,
    bytes: args.reduce(
      (sum, arg) =>
        sum +
        (Buffer.isBuffer(arg) ? arg.length : Buffer.byteLength(String(arg))),
      0
    ),
    key_prefix:
      scripted || args.length === 0 || Buffer.isBuffer(args[0])
        ? undefined
        : String(args[0]).split(':')[0].slice(0, 40)
  };
}

function guardRedisClient(client, logger) {
  if (guarded.has(client)) return client;
  guarded.add(client);
  let leftAt = 0;
  client.on('close', () => {
    // (ioredis keeps what a ready connection did not answer here, to send it
    //  again; a connection closed before it was ready has sent nothing of
    //  the callers')
    const sent = client.prevCommandQueue;
    if (!sent || sent !== client.commandQueue || sent.length === 0) return;
    if (sent.length <= MAX_SENT_AGAIN && Date.now() - leftAt >= AGAIN_WITHIN) {
      leftAt = Date.now();
      return;
    }

    const meta = {
      unanswered: sent.length,
      waiting: client.offlineQueue?.length || 0,
      ...describe(sent.peekFront()?.command)
    };
    client.flushQueue(new Error(CONNECTION_CLOSED_ERROR_MSG), {
      offlineQueue: false,
      commandQueue: true
    });
    if (Date.now() - alertedAt < ALERT_EVERY) return;
    alertedAt = Date.now();
    const err = new TypeError(
      `Redis connection closed with ${meta.unanswered} commands not answered, which were not sent again (first in line: ${meta.command})`
    );
    err.isCodeBug = true;
    // (required here: the logger loads the configuration, which loads this)
    (logger || require('#helpers/logger')).fatal(err, meta);
  });
  return client;
}

// (ioredis connects from its constructor, or later when `lazyConnect` is set)
const { connect } = IORedis.prototype;
IORedis.prototype.connect = function (...args) {
  guardRedisClient(this);
  return connect.apply(this, args);
};

module.exports = guardRedisClient;
module.exports.MAX_SENT_AGAIN = MAX_SENT_AGAIN;
