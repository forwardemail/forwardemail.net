/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// Send Emails Job with Optional Piscina Thread Pool Support
//
// This job processes the email queue and sends emails using either:
// 1. Piscina thread pool (when enabled) - True multi-threaded parallelism
// 2. PQueue (default) - Single-threaded async concurrency
//
// IMPORTANT: Piscina is disabled by default due to:
// - High memory usage (each thread loads full app context)
// - MongoDB connection pool exhaustion risk
// - "Task queue is at limit" errors under high load
//
// Only enable Piscina with proper resource tuning.
//

// eslint-disable-next-line import/no-unassigned-import
require('#helpers/polyfill-towellformed');
// eslint-disable-next-line import/no-unassigned-import
require('#config/env');

const os = require('node:os');
const path = require('node:path');
const process = require('node:process');
const { parentPort, workerData } = require('node:worker_threads');
const { setTimeout } = require('node:timers/promises');
const pTimeout = require('p-timeout');

// eslint-disable-next-line import/no-unassigned-import
require('#config/mongoose');

const Graceful = require('@ladjs/graceful');
const Redis = require('@ladjs/redis');
const dayjs = require('dayjs-with-plugins');
const ip = require('ip');
const mongoose = require('mongoose');
const ms = require('ms');
const parseErr = require('parse-err');
const safeStringify = require('fast-safe-stringify');
const { encode } = require('html-entities');
const sharedConfig = require('@ladjs/shared-config');
const { default: PQueue } = require('p-queue');

const Domains = require('#models/domains');
const Emails = require('#models/emails');
const config = require('#config');
const createTangerine = require('#helpers/create-tangerine');
const emailHelper = require('#helpers/email');

const getBlockedHashes = require('#helpers/get-blocked-hashes');
const logger = require('#helpers/logger');
const processEmail = require('#helpers/process-email');
const spamScanner = require('#helpers/spam-scanner');
const setupMongoose = require('#helpers/setup-mongoose');

// (outbound mail is scanned as it is sent, with the language model: more
//  than one worker, so one scan waiting on it lets another go on, see
//  `checkOutbound` in `helpers/spam-scanner.js`; with the Piscina thread
//  pool, mail is sent and scanned in its threads, see `helpers/smtp-worker`)
if (!workerData?.piscinaEnabled) {
  config.spamScanner.threads = Math.max(
    config.spamScanner.threads,
    config.spamScanner.sendThreads
  );
  // (its workers load the classifier now, not in the first timed scans)
  spamScanner.warm('outbound', { llm: true });
}

const IP_ADDRESS = ip.address();
const breeSharedConfig = sharedConfig('BREE');
const client = new Redis(breeSharedConfig.redis, logger);
const resolver = createTangerine(client, logger);

const graceful = new Graceful({
  mongooses: [mongoose],
  redisClients: [client],
  logger
});

//
// Piscina Thread Pool Configuration
//
// When Piscina is enabled (via workerData from smtp-bree.js), we create
// a thread pool that distributes email processing across multiple CPU cores.
//
const piscinaEnabled = workerData?.piscinaEnabled ?? false;
const maxThreads = workerData?.maxThreads ?? Math.min(os.cpus().length, 8);
const minThreads = workerData?.minThreads ?? 1;
const idleTimeout = workerData?.idleTimeout ?? ms('30s');

let piscina = null;

if (piscinaEnabled) {
  // Lazy load Piscina only when enabled to avoid unnecessary overhead
  const Piscina = require('piscina');

  //
  // Calculate appropriate maxQueue to prevent "task queue is at limit" errors
  //
  // The queue size should be large enough to buffer work but not so large
  // that it causes memory issues. We use smtpMaxQueue * 2 to provide
  // headroom for burst traffic.
  //
  const maxQueue = config.smtpMaxQueue * 2;

  piscina = new Piscina({
    filename: path.resolve(__dirname, '..', 'helpers', 'smtp-worker.js'),
    maxQueue,
    idleTimeout,
    minThreads,
    maxThreads,
    //
    // Resource limits to prevent runaway memory usage
    //
    resourceLimits: {
      maxOldGenerationSizeMb: 256,
      maxYoungGenerationSizeMb: 64
    }
  });

  //
  // Monitor Piscina queue status for debugging
  //
  piscina.on('drain', () => {
    logger.debug('Piscina queue drained', { hide_meta: true });
  });

  logger.info(
    `send-emails: Piscina thread pool created (threads: ${minThreads}-${maxThreads}, maxQueue: ${maxQueue})`,
    { hide_meta: true }
  );
}

//
// PQueue Configuration
//
// PQueue provides async concurrency control. When Piscina is enabled,
// PQueue acts as a rate limiter to prevent overwhelming the thread pool.
// When Piscina is disabled, PQueue handles all concurrency.
//
const queueConcurrency = piscinaEnabled
  ? // When using Piscina, limit PQueue concurrency to match thread count
    // This prevents queue saturation
    maxThreads * 2
  : // Without Piscina, use the original concurrency
    Math.round(config.smtpMaxQueue / 2);

const queue = new PQueue({
  concurrency: queueConcurrency
});

logger.info(
  `send-emails: initialized (Piscina: ${piscinaEnabled}, PQueue concurrency: ${queueConcurrency})`,
  { hide_meta: true }
);

// what is being sent, also past its time limit (see `processEmailTask`)
const sending = new Set();

// Store boolean if the job is cancelled
let isCancelled = false;
let cancelledAt;

//
// How long sends that are under way may take to finish once the job is
// cancelled (smtp-bree.js waits 25s for the job to end)
//
const CANCEL_TIMEOUT_MS = 20 * 1000;

//
// STALL DETECTION: Track when the queue last made progress (a task completed).
// If the queue has been full with no completions for STALL_THRESHOLD_MS,
// force-clear it to recover from leaked/hung promises that pTimeout cannot
// cancel (e.g., MongoDB driver waitQueue hangs, DKIM crypto blocking).
//
const STALL_THRESHOLD_MS = 10 * 60 * 1000; // 10 minutes
let lastQueueProgress = Date.now();

queue.on('completed', () => {
  lastQueueProgress = Date.now();
});

queue.on('error', () => {
  lastQueueProgress = Date.now();
});

// Handle cancellation (this is a very simple example)
if (parentPort)
  parentPort.once('message', (message) => {
    //
    // TODO: once we can manipulate concurrency option to p-map
    // we could make it `Number.MAX_VALUE` here to speed cancellation up
    // <https://github.com/sindresorhus/p-map/issues/28>
    //
    if (message === 'cancel') {
      isCancelled = true;
      cancelledAt = Date.now();
      // Clear the queue
      // (what is being sent is waited for, see `startRecursion`)
      queue.clear();
    }
  });

graceful.listen();

//
// Maximum time (ms) a single processEmail call is allowed to run before
// being considered hung. This prevents a single stalled SMTP connection
// or DNS lookup from permanently occupying a PQueue slot and leaving the
// email locked. The SMTP socket timeout is 60s and DNS timeout is 10s
// (4 retries), so 2 minutes (120s) is sufficient for the vast majority
// of emails. Emails that genuinely need longer (huge attachments to slow
// servers, or several slow servers) keep sending past it: `pTimeout` does
// not stop them, it only frees the slot.
//
const PROCESS_EMAIL_TIMEOUT_MS = 2 * 60 * 1000; // 2 minutes

//
// Safety-net: if processEmail times out after the lock was acquired, record
// the timeout error in rejectedErrors so there's a clear audit trail. Also
// sends an admin alert email for visibility if that fails.
//
// The email stays locked, since it may still be sending, and another attempt
// next to it would deliver it twice: processEmail unlocks it when it ends, and
// jobs/unlock-emails does if it never ends.
//
// IMPORTANT: recordTimeout MUST resolve quickly (within 30s) to ensure
// the PQueue slot is freed. If the MongoDB operation itself hangs (e.g.,
// connection pool exhausted), we use pTimeout to guarantee this function
// returns, preventing cascading PQueue starvation.
//
const SAFETY_NET_TIMEOUT_MS = 30 * 1000; // 30 seconds

async function recordTimeout(emailId, reason, recipients = []) {
  const now = new Date();
  // Push one timeout error per recipient (required by pre-validate hook)
  // If recipients is empty, use a single entry with a placeholder to avoid
  // the pre-validate hook throwing "Recipient was missing from error"
  const timeoutErrors =
    recipients.length > 0
      ? recipients.map((recipient) => ({
          name: 'TimeoutError',
          message: `processEmail timed out after ${PROCESS_EMAIL_TIMEOUT_MS}ms (reason: ${reason})`,
          responseCode: 421,
          isCodeBug: true,
          recipient,
          date: now
        }))
      : [
          {
            name: 'TimeoutError',
            message: `processEmail timed out after ${PROCESS_EMAIL_TIMEOUT_MS}ms (reason: ${reason})`,
            responseCode: 421,
            isCodeBug: true,
            recipient: 'unknown@localhost',
            date: now
          }
        ];

  const MAX_UNLOCK_RETRIES = 2;
  const RETRY_DELAY_MS = 2000; // 2 seconds between retries

  for (let attempt = 1; attempt <= MAX_UNLOCK_RETRIES; attempt++) {
    try {
      // Push the timeout error to rejectedErrors
      // so the email has a record of why it takes so long.
      // Wrapped in its own timeout to prevent this from hanging the PQueue slot.
      await pTimeout(
        Emails.findByIdAndUpdate(
          emailId,
          {
            $push: {
              rejectedErrors: { $each: timeoutErrors }
            }
          },
          { writeConcern: { w: 1 } }
        ),
        SAFETY_NET_TIMEOUT_MS
      );
      console.error(
        '[WARN:send-emails] safety-net recorded hung email',
        JSON.stringify({
          emailId,
          reason,
          timeoutMs: PROCESS_EMAIL_TIMEOUT_MS,
          attempt
        })
      );
      return; // Success — exit the retry loop
    } catch (unlockErr) {
      console.error(
        '[ERROR:send-emails] safety-net record failed',
        JSON.stringify({
          emailId,
          reason,
          attempt,
          maxRetries: MAX_UNLOCK_RETRIES,
          unlockErrName: unlockErr.name,
          unlockErrMessage: unlockErr.message?.slice(0, 200)
        })
      );

      // If we have retries left and it's a transient error, wait and retry
      if (attempt < MAX_UNLOCK_RETRIES) {
        await setTimeout(RETRY_DELAY_MS);
      }
    }
  }

  // All retries exhausted — PQueue slot will still be freed, unlock-emails job is the last resort
  console.error(
    '[ERROR:send-emails] safety-net record exhausted all retries (PQueue slot will still be freed)',
    JSON.stringify({ emailId, reason, maxRetries: MAX_UNLOCK_RETRIES })
  );

  // Send admin alert so hung emails get immediate visibility
  emailHelper({
    template: 'alert',
    message: {
      to: config.alertsEmail,
      subject: `Hung email detected: ${emailId} (${reason})`
    },
    locals: {
      message: `<pre><code>${encode(
        safeStringify(
          {
            emailId,
            reason,
            timeoutMs: PROCESS_EMAIL_TIMEOUT_MS,
            timeoutErrors
          },
          null,
          2
        )
      )}</code></pre>`
    }
  })
    .then()
    .catch((err) => logger.fatal(err));
}

//
// Process a single email using Piscina or direct processing
//
// @param {Object} email - The email document to process
// @returns {Promise} - Resolves when processing is complete
//
async function processEmailTask(email) {
  // (`pTimeout` stops waiting for a send, and it goes on)
  const track = (promise) => {
    const done = () => sending.delete(promise);
    sending.add(promise);
    promise.then(done, done);
    return promise;
  };

  if (piscinaEnabled && piscina) {
    //
    // Check if Piscina queue has capacity before submitting
    // This prevents "task queue is at limit" errors
    //
    if (piscina.queueSize >= piscina.options.maxQueue) {
      logger.warn(
        `Piscina queue full (${piscina.queueSize}/${piscina.options.maxQueue}), processing directly`,
        { email: email._id }
      );
      // Fall back to direct processing when queue is full
      try {
        await pTimeout(
          track(processEmail({ email, resolver, client })),
          PROCESS_EMAIL_TIMEOUT_MS
        );
      } catch (err) {
        if (err instanceof pTimeout.TimeoutError) {
          console.error(
            '[ERROR:send-emails] processEmail timed out (piscina fallback)',
            JSON.stringify({
              emailId: email._id,
              timeoutMs: PROCESS_EMAIL_TIMEOUT_MS
            })
          );
          await recordTimeout(
            email._id,
            'timeout_piscina_fallback',
            email?.envelope?.to
          );
        } else {
          console.error(
            '[ERROR:send-emails] processEmail threw (piscina fallback), attempting unlock',
            JSON.stringify({
              emailId: email._id,
              errName: err.name,
              errMessage: err.message?.slice(0, 200)
            })
          );
          try {
            await pTimeout(
              Emails.findByIdAndUpdate(
                email._id,
                {
                  $set: { is_locked: false },
                  $unset: { locked_by: 1, locked_at: 1 }
                },
                { writeConcern: { w: 1 } }
              ),
              SAFETY_NET_TIMEOUT_MS
            );
          } catch {}

          try {
            logger.error(err, { email: email._id });
          } catch {}
        }
      }

      return;
    }

    // Use Piscina thread pool for parallel processing
    try {
      const result = await pTimeout(
        track(piscina.run({ email })),
        PROCESS_EMAIL_TIMEOUT_MS
      );
      if (!result.success) {
        try {
          logger.error(new Error(result.error), { email: email._id });
        } catch {}
      }
    } catch (err) {
      //
      // Handle Piscina-specific errors
      //
      if (err instanceof pTimeout.TimeoutError) {
        console.error(
          '[ERROR:send-emails] piscina.run timed out',
          JSON.stringify({
            emailId: email._id,
            timeoutMs: PROCESS_EMAIL_TIMEOUT_MS
          })
        );
        await recordTimeout(email._id, 'timeout_piscina', email?.envelope?.to);
      } else if (err.message && err.message.includes('queue is at limit')) {
        logger.warn('Piscina queue at limit, processing directly', {
          email: email._id
        });
        // Fall back to direct processing
        try {
          await pTimeout(
            track(processEmail({ email, resolver, client })),
            PROCESS_EMAIL_TIMEOUT_MS
          );
        } catch (processErr) {
          if (processErr instanceof pTimeout.TimeoutError) {
            console.error(
              '[ERROR:send-emails] processEmail timed out (queue-at-limit fallback)',
              JSON.stringify({
                emailId: email._id,
                timeoutMs: PROCESS_EMAIL_TIMEOUT_MS
              })
            );
            await recordTimeout(
              email._id,
              'timeout_queue_limit_fallback',
              email?.envelope?.to
            );
          } else {
            console.error(
              '[ERROR:send-emails] processEmail threw (queue-at-limit fallback), attempting unlock',
              JSON.stringify({
                emailId: email._id,
                errName: processErr.name,
                errMessage: processErr.message?.slice(0, 200)
              })
            );
            try {
              await pTimeout(
                Emails.findByIdAndUpdate(
                  email._id,
                  {
                    $set: { is_locked: false },
                    $unset: { locked_by: 1, locked_at: 1 }
                  },
                  { writeConcern: { w: 1 } }
                ),
                SAFETY_NET_TIMEOUT_MS
              );
            } catch {}

            try {
              logger.error(processErr, { email: email._id });
            } catch {}
          }
        }
      } else {
        console.error(
          '[ERROR:send-emails] piscina error (non-timeout, non-queue-limit), attempting unlock',
          JSON.stringify({
            emailId: email._id,
            errName: err.name,
            errMessage: err.message?.slice(0, 200)
          })
        );
        try {
          await pTimeout(
            Emails.findByIdAndUpdate(
              email._id,
              {
                $set: { is_locked: false },
                $unset: { locked_by: 1, locked_at: 1 }
              },
              { writeConcern: { w: 1 } }
            ),
            SAFETY_NET_TIMEOUT_MS
          );
        } catch {}

        try {
          logger.error(err, { email: email._id });
        } catch {}
      }
    }
  } else {
    // Fall back to direct processing (single-threaded)
    try {
      await pTimeout(
        track(processEmail({ email, resolver, client })),
        PROCESS_EMAIL_TIMEOUT_MS
      );
    } catch (err) {
      if (err instanceof pTimeout.TimeoutError) {
        console.error(
          '[ERROR:send-emails] processEmail timed out (direct)',
          JSON.stringify({
            emailId: email._id,
            timeoutMs: PROCESS_EMAIL_TIMEOUT_MS
          })
        );
        await recordTimeout(email._id, 'timeout_direct', email?.envelope?.to);
      } else {
        // Non-timeout error: processEmail threw without saving/unlocking the email.
        // This can happen when bsonOverflowFallbackSave fails inside processEmail's
        // catch block (e.g. "Recipient was missing from error" validation).
        // We MUST unlock the email here to prevent it from being stuck forever.
        console.error(
          '[ERROR:send-emails] processEmail threw, attempting unlock',
          JSON.stringify({
            emailId: email._id,
            errName: err.name,
            errMessage: err.message?.slice(0, 200)
          })
        );
        try {
          await pTimeout(
            Emails.findByIdAndUpdate(
              email._id,
              {
                $set: { is_locked: false },
                $unset: { locked_by: 1, locked_at: 1 }
              },
              { writeConcern: { w: 1 } }
            ),
            SAFETY_NET_TIMEOUT_MS
          );
          console.error(
            '[WARN:send-emails] unlocked email after processEmail error',
            JSON.stringify({ emailId: email._id, errName: err.name })
          );
        } catch (unlockErr) {
          console.error(
            '[ERROR:send-emails] failed to unlock email after processEmail error',
            JSON.stringify({
              emailId: email._id,
              unlockErrName: unlockErr.name,
              unlockErrMessage: unlockErr.message?.slice(0, 200)
            })
          );
        }

        try {
          logger.error(err, { email: email._id });
        } catch {}
      }
    }
  }
}

//
// Hard timeout for the entire sendEmails() function.
// This is a belt-and-suspenders safeguard: if ANY part of sendEmails()
// hangs (pre-fetch cursors, email cursor, or anything else), this
// Promise.race guarantees we return control to startRecursion() so the
// loop never stops. Set to 3 minutes — longer than any individual
// sub-timeout but short enough to recover quickly.
//
const SEND_EMAILS_HARD_TIMEOUT_MS = 3 * 60 * 1000; // 3 minutes

//
// Helper: race a promise against a hard timeout using raw setTimeout.
// Unlike p-timeout (which relies on the same event loop scheduling),
// this creates a completely independent timer and resolves via
// Promise.race, ensuring the timeout fires even if the inner promise's
// microtask chain is misbehaving.
//
function hardTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = globalThis.setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`[HARD_TIMEOUT] ${label} exceeded ${ms}ms`));
      }
    }, ms);
    // Ensure the timer doesn't keep the process alive
    if (timer.unref) timer.unref();
    promise.then(
      (val) => {
        if (!settled) {
          settled = true;
          globalThis.clearTimeout(timer);
          resolve(val);
        }
      },
      (err) => {
        if (!settled) {
          settled = true;
          globalThis.clearTimeout(timer);
          reject(err);
        }
      }
    );
  });
}

async function sendEmails() {
  // Return early if the job was already cancelled
  if (isCancelled) return;

  //
  // Check queue capacity before fetching more emails
  //
  const currentQueueSize = queue.size + queue.pending;

  // Log queue state every cycle for debugging stuck queue issues
  // TODO: remove debug instrumentation once queue issue is resolved
  console.log(
    '[DEBUG:send-emails] cycle start',
    JSON.stringify({
      queueSize: queue.size,
      queuePending: queue.pending,
      total: currentQueueSize,
      max: config.smtpMaxQueue,
      isCancelled,
      piscinaEnabled
    })
  );

  if (currentQueueSize >= config.smtpMaxQueue) {
    const stallDuration = Date.now() - lastQueueProgress;
    console.error(
      '[WARN:send-emails] queue is full, cannot fetch new emails',
      JSON.stringify({
        queueSize: queue.size,
        queuePending: queue.pending,
        total: currentQueueSize,
        max: config.smtpMaxQueue,
        stallMs: stallDuration
      })
    );

    //
    // STALL RECOVERY: If no task has completed in STALL_THRESHOLD_MS,
    // the queue is irrecoverably stuck (leaked promises holding PQueue
    // slots that will never resolve). Clear the queue's waiting tasks
    // and log prominently. The pending (running) tasks cannot be cleared,
    // but they will eventually be garbage-collected or hit socketTimeoutMS.
    // After clearing, the next cycle will fetch fresh emails.
    //
    if (stallDuration >= STALL_THRESHOLD_MS) {
      console.error(
        '[CRITICAL:send-emails] queue stalled for too long - clearing waiting tasks and unlocking',
        JSON.stringify({
          stallMs: stallDuration,
          thresholdMs: STALL_THRESHOLD_MS,
          pendingTasks: queue.pending,
          waitingTasks: queue.size
        })
      );
      queue.clear(); // Removes waiting (not-yet-started) tasks
      // Reset progress tracker so we don't immediately re-trigger
      lastQueueProgress = Date.now();
      // Bulk-unlock all emails locked by this server to recover
      try {
        const unlockResult = await Emails.updateMany(
          {
            is_locked: true,
            locked_by: IP_ADDRESS,
            status: 'queued'
          },
          {
            $set: { is_locked: false },
            $unset: { locked_by: 1, locked_at: 1 }
          },
          { writeConcern: { w: 1 } }
        );
        if (unlockResult?.modifiedCount > 0) {
          console.error(
            '[CRITICAL:send-emails] stall recovery: bulk-unlocked emails',
            JSON.stringify({
              ip: IP_ADDRESS,
              modifiedCount: unlockResult.modifiedCount
            })
          );
        }
      } catch (unlockErr) {
        console.error(
          '[ERROR:send-emails] stall recovery: bulk-unlock failed',
          JSON.stringify({
            errName: unlockErr.name,
            errMessage: unlockErr.message?.slice(0, 200)
          })
        );
      }

      // Send admin alert
      emailHelper({
        template: 'alert',
        message: {
          to: config.alertsEmail,
          subject: `SMTP queue stall detected on ${IP_ADDRESS}`
        },
        locals: {
          message: `<p>Queue was stalled for ${Math.round(
            stallDuration / 1000
          )}s with ${
            queue.pending
          } pending tasks. Cleared waiting queue and bulk-unlocked emails.</p>`
        }
      })
        .then()
        .catch(() => {});
    }

    await setTimeout(5000);
    return;
  }

  // TODO: capacity/recipient issues should be hard 550 bounce for outbound

  const now = new Date();
  //
  // Calculate how many emails to fetch based on available queue capacity
  //
  const limit = Math.min(
    config.smtpMaxQueue - currentQueueSize,
    piscinaEnabled ? maxThreads * 4 : config.smtpMaxQueue
  );

  if (limit <= 0) {
    logger.info('no queue capacity available, waiting...');
    await setTimeout(5000);
    return;
  }

  logger.info(
    'queueing %d emails (queue: %d/%d)',
    limit,
    currentQueueSize,
    config.smtpMaxQueue
  );

  // TODO: filter out recently blocked targets by rejectedErrors[x].mx.target

  //
  // NOTE: if you change this then also update `jobs/check-smtp-frozen-queue` if necessary
  //
  // Get list of all suspended domains
  // and recently blocked emails to exclude
  //
  // Use .find().lean() with maxTimeMS instead of cursor-based iteration.
  // Cursor-based iteration with for-await-of can hang indefinitely when
  // the MongoDB connection pool is under pressure, and p-timeout cannot
  // reliably interrupt a hanging cursor.next() call. Using .find() with
  // maxTimeMS lets the MongoDB server enforce the timeout at the query
  // level, which is far more reliable than client-side promise racing.
  //
  const PRE_FETCH_TIMEOUT_MS = 30 * 1000; // 30 seconds
  let suspendedDomainIds = [];
  let recentlyBlockedIds = [];

  try {
    const [suspendedDomains, recentlyBlocked] = await hardTimeout(
      Promise.all([
        Domains.find({ is_smtp_suspended: true })
          .select('_id')
          .lean()
          .maxTimeMS(PRE_FETCH_TIMEOUT_MS)
          .exec(),
        Emails.find({
          updated_at: {
            $gte: dayjs().subtract(1, 'hour').toDate(),
            $lte: now
          },
          has_blocked_hashes: true,
          blocked_hashes: {
            $in: getBlockedHashes(IP_ADDRESS)
          }
        })
          .select('_id')
          .lean()
          .maxTimeMS(PRE_FETCH_TIMEOUT_MS)
          .exec()
      ]),
      PRE_FETCH_TIMEOUT_MS + 5000, // 5s grace on top of maxTimeMS
      'pre-fetch queries'
    );
    suspendedDomainIds = suspendedDomains.map((d) => d._id);
    recentlyBlockedIds = recentlyBlocked.map((e) => e._id);
  } catch (preFetchErr) {
    // Proceed with empty exclusion lists rather than blocking the entire queue
    console.error(
      '[ERROR:send-emails] pre-fetch queries failed — proceeding with empty exclusion lists',
      JSON.stringify({
        errName: preFetchErr.name,
        errMessage: preFetchErr.message?.slice(0, 300)
      })
    );
  }

  console.log(
    '[DEBUG:send-emails] pre-fetch complete',
    JSON.stringify({
      suspendedDomainCount: suspendedDomainIds.length,
      recentlyBlockedCount: recentlyBlockedIds.length
    })
  );

  //
  // TODO: warm up IP addresses
  // <https://serverfault.com/a/1016122>
  //

  //
  // TODO: SMTP pooling by target
  //

  // NOTE: if you change this then also update `jobs/check-smtp-frozen-queue` if necessary
  // TODO: optimize this query
  //
  // NOTE: `deferred` emails are previous attempts that soft-failed (4xx); they
  // are retryable, so we surface them here alongside `queued`, once they are
  // due to be tried again. The per-email retry backoff is also enforced
  // atomically at lock acquisition in `helpers/process-email.js` (so a
  // just-deferred email is skipped until it ages).
  //
  /*
  // NOTE: legacy single-query approach (replaced by dual-queue strategy below)
  const query = {
    _id: { $nin: recentlyBlockedIds },
    is_locked: false,
    status: { $in: ['queued', 'deferred'] },
    domain: {
      $nin: suspendedDomainIds
    },
    date: {
      $lte: now
    }
  };


  const count = await Emails.countDocuments(query);

  logger.info('%d emails pending in queue', count);

  // if count is > limit then we need to aggregate
  // and group for equal queue flow
  if (count > limit) {
    // TODO: get all those with priority > 0 first
    //       then subtract from limit and find more
    // TODO: monetize priority queue feature (paid add-on)

    const domainIds = await Emails.distinct('domain', query);
    // limit could be 60, domains 40 = 2 (1.5 -> 2)
    // limit could be 30, domains = 50 = (0.6 -> 1)
    // limit could be 2, domains = 1 = (2)
    // limit could be 1, domains = 1000 = (0.001 -> 1)
    const maxPerDomain = Math.ceil(limit / domainIds.length);

    const emailIds = [];

    // for each domain, subtract the count that it already has with "queued" + locked state
    for (const domainId of domainIds) {
      // eslint-disable-next-line no-await-in-loop
      const ids = await Emails.distinct('_id', {
        ...query,
        domain: { $in: [domainId] },
        is_locked: true
      });
      if (ids.length >= maxPerDomain) {
        // cannot queue any more
        logger.error(
          'Queue size exceeded for domain %s (%d/%d)',
          domainId.toString(),
          ids.length,
          maxPerDomain
        );
      } else {
        logger.info(
          'Adding %d to queue for domain %s (%d/%d)',
          maxPerDomain - ids.length,
          domainId.toString(),
          ids.length,
          maxPerDomain
        );
        emailIds.push(...ids.slice(0, maxPerDomain - ids.length));
      }
    }

    // modify `queue` such that it uses `_id: { $in: ids }`
    // whereas `_id` is an email ID to send out
    queue._id = { $in: emailIds };
  }
  */

  //
  // DUAL-QUEUE STRATEGY
  //
  // Both queries run concurrently:
  //   - 'queued' emails: created_at:-1 (newest first) for fast first-delivery
  //   - 'deferred' emails that are due to be tried again: the youngest
  //     first (the most likely to be accepted, e.g. after greylisting), and
  //     of the same retry interval updated_at:1 (oldest-touched first)
  //
  // Both feed into the same p-queue for processing, up to the total limit,
  // new mail first. A quarter of the limit (rounded) is kept for retries, and
  // what one stream does not use the other takes.
  //
  // (each query's emails are read in full and shared out here: read from two
  //  cursors under one counter, whichever answered first took every slot, and
  //  with enough deferred mail to fill the limit that was the deferred one in
  //  most cycles, so new mail waited behind retries)
  //
  // Wrap each query in a timeout to prevent hangs. Uses hardTimeout (raw
  // setTimeout + Promise.race) instead of p-timeout to guarantee the
  // timeout fires even if the query's microtasks are blocking.
  //
  const QUERY_TIMEOUT_MS = 2 * 60 * 1000; // 2 minutes
  let emailsFetched = 0;

  // Shared helper to enqueue an email for processing
  function enqueueEmail(email) {
    emailsFetched++;
    //
    // CRITICAL: queue.add() returns a promise that MUST have a .catch()
    // handler. Without it, if processEmailTask throws an error that
    // escapes its internal try/catch (e.g. logger.error itself throws
    // due to BSON overflow), the promise becomes an unhandled rejection.
    // @ladjs/graceful's unhandledRejection handler re-throws it as an
    // uncaughtException, which CRASHES THE ENTIRE PROCESS — orphaning
    // all in-flight locked emails.
    //
    queue
      .add(() => processEmailTask(email), {
        // TODO: if the email was admin owned domain then priority higher (see email pre-save hook)
        // priority: email.priority || 0
      })
      .catch((err) => {
        console.error(
          '[ERROR:send-emails] queue task unhandled rejection (process NOT crashing)',
          JSON.stringify({
            emailId: email._id,
            errName: err?.name,
            errMessage: err?.message?.slice(0, 300)
          })
        );
      });
  }

  // Shared helper to enqueue emails for processing, up to the total limit
  function enqueueEmails(emails) {
    for (const email of emails) {
      if (isCancelled) break;
      if (queue.size + queue.pending >= config.smtpMaxQueue) break;
      if (emailsFetched >= limit) break;
      enqueueEmail(email);
    }
  }

  // Shared helper to run a stream's query
  // (no emails when it fails or times out, so the other stream is still sent)
  // (only what is needed before the lock: `processEmail` reads the whole
  //  email again as it locks it, so each message and its errors were read
  //  here for nothing, up to `limit` of them for each query, every cycle)
  async function fetchEmails(query, label) {
    try {
      return await hardTimeout(
        query
          .select('_id user domain envelope headers')
          .lean()
          .limit(limit)
          .exec(),
        QUERY_TIMEOUT_MS,
        `${label} email query`
      );
    } catch (err) {
      console.error(
        `[ERROR:send-emails] ${label} email query failed`,
        JSON.stringify({
          errName: err?.name,
          errMessage: err?.message?.slice(0, 300),
          emailsFetched
        })
      );
      return [];
    }
  }

  // Base query fields shared by both streams
  const baseFilter = {
    _id: { $nin: recentlyBlockedIds },
    is_locked: false,
    domain: { $nin: suspendedDomainIds },
    date: { $lte: now }
  };

  // Stream 1: Fresh 'queued' emails — newest first
  const queuedEmails = fetchEmails(
    Emails.find({ ...baseFilter, status: 'queued' })
      .sort({ created_at: -1 })
      .hint({ is_locked: 1, status: 1, created_at: -1, date: 1 }),
    'queued'
  );
  // Stream 2: Deferred emails that are due — oldest-touched first for fair
  // retry (one query for each retry interval, the youngest mail's first, so
  // that each fetches the mail that is due and no other, see
  // `getRetryConditions`)
  const deferredEmails = Promise.all(
    processEmail.getRetryConditions(now).map((due) =>
      fetchEmails(
        Emails.find({ ...baseFilter, status: 'deferred', ...due })
          .sort({ updated_at: 1 })
          .hint({ is_locked: 1, status: 1, updated_at: 1, date: 1 }),
        'deferred'
      )
    )
  );

  // new mail, all but the share kept for retries
  // (as soon as its own query answers, it does not wait for the other)
  const queued = await queuedEmails;
  const queuedLimit = limit - Math.round(limit / 4);
  enqueueEmails(queued.slice(0, queuedLimit));
  // retries: their share, and what new mail did not use (the youngest mail
  // first, so that mail that was just deferred, e.g. greylisted, does not wait
  // for old mail that keeps failing)
  const deferred = await deferredEmails;
  enqueueEmails(deferred.flat());
  // the rest of the new mail: what retries did not use
  enqueueEmails(queued.slice(queuedLimit));

  // TODO: remove debug instrumentation once queue issue is resolved
  if (emailsFetched === 0) {
    console.log(
      '[DEBUG:send-emails] no emails fetched this cycle',
      JSON.stringify({
        suspendedDomainCount: suspendedDomainIds.length,
        recentlyBlockedCount: recentlyBlockedIds.length,
        limit
      })
    );
  } else {
    console.log(
      '[DEBUG:send-emails] fetched and queued',
      emailsFetched,
      'emails'
    );
  }

  await setTimeout(5000);
}

(async () => {
  await setupMongoose(logger);

  (async function startRecursion() {
    if (isCancelled) {
      //
      // Graceful shutdown: let the emails being sent finish, so that they are
      // not sent again to recipients that already have them.
      //
      await Promise.race([
        queue.onIdle().then(() => Promise.allSettled(sending)),
        setTimeout(Math.max(0, CANCEL_TIMEOUT_MS - (Date.now() - cancelledAt)))
      ]);

      //
      // Then unlock all emails locked by this server's IP
      // so they can be immediately picked up by another server or the
      // restarted process, instead of waiting for the unlock-emails job.
      //
      try {
        const unlockResult = await Emails.updateMany(
          {
            is_locked: true,
            locked_by: IP_ADDRESS,
            status: { $in: ['queued', 'deferred'] }
          },
          {
            $set: { is_locked: false, status: 'queued' },
            $unset: { locked_by: 1, locked_at: 1 }
          },
          { writeConcern: { w: 1 } }
        );
        if (unlockResult?.modifiedCount > 0) {
          console.log(
            '[INFO:send-emails] graceful shutdown: unlocked emails locked by this server',
            JSON.stringify({
              ip: IP_ADDRESS,
              modifiedCount: unlockResult.modifiedCount
            })
          );
        }
      } catch (err) {
        console.error(
          '[ERROR:send-emails] graceful shutdown unlock failed',
          err.message
        );
      }

      // Clean up Piscina before exiting
      if (piscina) {
        try {
          await piscina.destroy();
        } catch (err) {
          logger.error(err);
        }
      }

      if (parentPort) parentPort.postMessage('done');
      else process.exit(0);
      return;
    }

    //
    // Wrap the entire sendEmails() call in a hard timeout so the
    // recursion loop NEVER stops, even if sendEmails() hangs on a
    // MongoDB cursor, a logger.info() call, or anything else.
    //
    try {
      await hardTimeout(
        sendEmails(),
        SEND_EMAILS_HARD_TIMEOUT_MS,
        'sendEmails()'
      );
    } catch (err) {
      console.error(
        '[ERROR:send-emails] sendEmails() failed or timed out — restarting cycle',
        JSON.stringify({
          errName: err.name,
          errMessage: err.message?.slice(0, 300)
        })
      );

      emailHelper({
        template: 'alert',
        message: {
          to: config.alertsEmail,
          subject: 'Send emails had an error'
        },
        locals: {
          message: `<pre><code>${encode(
            safeStringify(parseErr(err), null, 2)
          )}</code></pre>`
        }
      })
        .then()
        .catch((err) => logger.fatal(err));

      await setTimeout(5000);
    }

    startRecursion();
  })();
})();
