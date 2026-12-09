/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const Users = require('#models/users');
const { rotateOtpRememberMeEpoch } = require('#helpers/otp-remember-me');

async function invalidateOtherSessions(ctx) {
  if (!ctx?.state?.user?.id || !ctx?.sessionId)
    throw new TypeError('Invalidate sessions called incorrectly');

  // using latest stored in user model, purge those sessions
  const user = await Users.findOne({ id: ctx.state.user.id });
  if (!Array.isArray(user.sessions)) user.sessions = [];
  // remove all sessions where it does not match
  if (user.sessions.length > 0) {
    for (const id of user.sessions) {
      try {
        if (id !== ctx.sessionId) await ctx.client.del(`koa:sess:${id}`);
      } catch (err) {
        ctx.logger.fatal(err);
      }
    }
  }

  // ensure only session set in user model is the current (so UI is reflected)
  await Users.findByIdAndUpdate(user._id, {
    $set: {
      sessions: [ctx.sessionId]
    }
  });

  // other devices must not skip OTP with a remember-me cookie issued before
  // (the current session receives a fresh cookie on its next request)
  try {
    await rotateOtpRememberMeEpoch(ctx.client, user.id);
    if (ctx.session) ctx.session.otp_remember_me_issued = false;
  } catch (err) {
    ctx.logger.fatal(err);
  }

  // Fire-and-forget: scan Redis in the background to catch any orphaned
  // sessions not tracked in the user model.  This is NOT awaited so the
  // HTTP response returns immediately (avoids the 30s request timeout on
  // large deployments).  Errors are logged and swallowed.
  scanAndPurgeOrphanedSessions(ctx).catch((err) => ctx.logger.fatal(err));
}

/**
 * Full Redis SCAN of koa:sess:* keys to delete any session belonging to
 * ctx.state.user that is not the current session.  Runs in the background.
 */
async function scanAndPurgeOrphanedSessions(ctx) {
  for await (const keys of ctx.client.scanStream({
    match: 'koa:sess:*',
    type: 'string',
    // (a SCAN reads about this many keys: without it Redis reads 10 at a
    // time, a round trip for every 10 keys of the whole keyspace)
    count: 1000,
    // hold one page at a time
    highWaterMark: 1
  })) {
    if (!keys || keys.length === 0) continue;
    try {
      // the page's sessions in one round trip (instead of a GET for each)
      const values = await ctx.client.mget(keys);
      const toDelete = [];
      for (const [i, key] of keys.entries()) {
        if (!values[i]) continue;
        try {
          const json = JSON.parse(values[i]);
          const id = key.replace('koa:sess:', '');
          if (
            id !== ctx.sessionId &&
            json?.passport?.user === ctx.state.user.id
          )
            toDelete.push(key);
        } catch (err) {
          ctx.logger.fatal(err);
        }
      }

      if (toDelete.length > 0) await ctx.client.del(...toDelete);
    } catch (err) {
      ctx.logger.fatal(err);
    }
  }
}

module.exports = invalidateOtherSessions;
