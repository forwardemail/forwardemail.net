/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const fs = require('node:fs');
const os = require('node:os');
const process = require('node:process');
const util = require('node:util');
const v8 = require('node:v8');

const ms = require('ms');

const { intervalOf: jobIntervalOf } = require('./bree-schedule');

//
// Every bree job runs in its own worker thread, and every worker loads the app
// (config, i18n catalogs for every locale, models) before it does anything:
// roughly a quarter of a gigabyte of heap each. Most jobs are declared with
// `timeout: 0`, so on start (and after each crash) all ~50 of them started at
// once, and the frequent ones kept piling more on top. Together that exceeded
// the host's memory, V8 aborted the whole process ("JavaScript heap out of
// memory", "memory allocation of 24 bytes failed"), pm2 restarted it, and the
// same thing happened again a minute and a half later.
//
// This gate caps how many job worker threads exist at the same time. A job
// whose turn comes while the cap is reached waits in a queue (once, however
// many times its schedule fires meanwhile) and starts when a thread has
// exited. The queue is first come, first served, and some slots are kept for
// jobs that run every 15 minutes or more often, so a handful of long hourly
// jobs cannot hold up the minute-by-minute ones (scheduled sends, welcome and
// verification emails) while an hourly job still gets the next free general
// slot however busy the frequent ones are.
//
// A slot is released when the worker thread has exited, not when bree drops
// it: a job that posts "done" is removed right away while its thread (and
// heap) is still being torn down, and counting it as free there would let the
// gate exceed the cap in memory terms.
//
// A job with `longRunning: true` keeps its worker and does its work on its
// own interval (its schedule only starts it again if it ended), so it is not
// counted against the cap: it would hold its slot for good.
//

const FREQUENT_INTERVAL = ms('15m');

// a thread that has not exited this long after it was terminated is not
// counted against the cap any more (it cannot be allowed to block every job)
const EXIT_WAIT_MS = ms('1m');

/**
 * Memory the host can still give out without swapping, in bytes: the
 * kernel's MemAvailable (free memory plus what it can reclaim, such as the
 * page cache), or free memory where /proc/meminfo is not available.
 *
 * @returns {number}
 */
function getAvailableMemory() {
  try {
    const match = /^MemAvailable:\s+(\d+) kB/m.exec(
      fs.readFileSync('/proc/meminfo', 'utf8')
    );
    if (match) return Number(match[1]) * 1024;
  } catch {
    // not Linux
  }

  return os.freemem();
}

/**
 * @param {Object} bree - Bree instance
 * @param {Object} [options]
 * @param {number} [options.maxConcurrent] - Worker threads allowed at once
 * @param {number} [options.reservedForFrequent] - Of those, slots only jobs
 *   running every 15 minutes or more often may use
 * @param {Object} [options.memory] - Guard against running the host out of
 *   memory (the bree host has no swap: when memory runs out it stalls, SSH
 *   included, long before the kernel kills anything)
 * @param {number} [options.memory.pauseBelow] - While less memory than this
 *   (bytes) is available, jobs that are not frequent wait in the queue
 * @param {number} [options.memory.stopBelow] - Below this, the job that is not
 *   frequent and has run the longest is stopped (it runs again next time)
 * @param {Function} [options.memory.available] - Available memory in bytes
 *   (defaults to MemAvailable from /proc/meminfo)
 * @param {number} [options.memory.checkMs] - How often to check (10s)
 * @param {Object} [options.logger] - Logger
 * @returns {Object} Gate state (for monitoring and tests)
 */
function createJobGate(bree, options = {}) {
  const maxConcurrent = Math.max(1, Number(options.maxConcurrent) || 10);
  const reservedForFrequent = Math.min(
    maxConcurrent - 1,
    Math.max(0, Number(options.reservedForFrequent ?? 3))
  );
  const { logger } = options;
  const memory = options.memory
    ? {
        available: getAvailableMemory,
        checkMs: ms('10s'),
        pauseBelow: 0,
        stopBelow: 0,
        ...options.memory
      }
    : null;
  // when each running job's worker was created (to find the longest running)
  const startedAt = new Map();
  // jobs the memory guard stopped (their run was cut short, not failed)
  const stoppedForMemory = new Set();
  let memoryTimer;
  let lowMemory = false;

  // jobs started through the gate whose worker is running (or starting)
  const active = new Set();
  // threads bree has dropped that have not exited yet: token -> job name
  const exiting = new Map();
  // worker of each active job, captured when bree creates it
  const workers = new Map();
  const queued = new Map(); // name -> queued at
  let stopping = false;
  let exitToken = 0;
  const originalRun = bree.run.bind(bree);

  function intervalOf(name) {
    return jobIntervalOf(bree.config.jobs.find((j) => j.name === name));
  }

  function isFrequent(name) {
    return intervalOf(name) <= FREQUENT_INTERVAL;
  }

  function isLongRunning(name) {
    return bree.config.jobs.find((j) => j.name === name)?.longRunning === true;
  }

  function used() {
    return active.size + exiting.size;
  }

  function hasSlot(name) {
    if (used() >= maxConcurrent) return false;
    if (isFrequent(name)) return true;
    // (a long job is held back while the host is low on memory)
    if (lowMemory) return false;
    let slow = 0;
    for (const n of active) if (!isFrequent(n)) slow++;
    for (const n of exiting.values()) if (!isFrequent(n)) slow++;
    return slow < maxConcurrent - reservedForFrequent;
  }

  async function start(name) {
    active.add(name);
    try {
      await originalRun(name);
    } finally {
      // run() returns without a worker when the job is already running or
      // throws before creating one; either way it holds no slot
      if (!bree.workers.has(name) && !workers.has(name)) {
        active.delete(name);
        drain();
      }
    }
  }

  function drain() {
    if (stopping || queued.size === 0) return;
    // first come, first served (Map keeps insertion order); a job that does
    // not fit (a slow job while only reserved slots are free) lets the ones
    // behind it go, and stays at the head for the next free slot
    for (const name of queued.keys()) {
      if (used() >= maxConcurrent) break;
      if (!hasSlot(name)) continue;
      queued.delete(name);
      start(name).catch((err) => logger?.error?.(err, { job: name }));
    }
  }

  bree.run = async function (name) {
    // run() with no name runs every job, each through this gate
    if (!name) {
      for (const job of bree.config.jobs) {
        await bree.run(job.name);
      }

      return;
    }

    // already running or already waiting its turn: nothing to add
    if (active.has(name) || bree.workers.has(name) || queued.has(name)) return;

    if (isLongRunning(name)) {
      if (!stopping) await originalRun(name);
      return;
    }

    if (stopping || !hasSlot(name)) {
      if (!stopping) queued.set(name, Date.now());
      logger?.debug?.('job deferred until a worker slot frees', {
        job: { name },
        active: active.size,
        exiting: exiting.size,
        queued: queued.size
      });
      return;
    }

    return start(name);
  };

  bree.on('worker created', (name) => {
    const worker = bree.workers.get(name);
    if (worker) workers.set(name, worker);
    startedAt.set(name, Date.now());
  });

  bree.on('worker deleted', (name) => {
    const worker = workers.get(name);
    workers.delete(name);
    startedAt.delete(name);
    if (!active.delete(name)) return;

    // Node sets threadId to -1 once the thread has exited
    if (worker && worker.threadId !== -1) {
      const token = ++exitToken;
      exiting.set(token, name);
      const timers = [];
      const release = () => {
        for (const timer of timers) clearTimeout(timer);
        if (!exiting.delete(token)) return;
        drain();
      };

      // bree removes its own exit listeners before terminate(), so this one
      // is the only one left and still fires
      worker.once('exit', release);
      const timer = setTimeout(release, EXIT_WAIT_MS);
      if (typeof timer.unref === 'function') timer.unref();
      timers.push(timer);
      return;
    }

    drain();
  });

  //
  // Memory guard: below `pauseBelow` jobs that are not frequent stay queued
  // (and start again once memory is back); below `stopBelow` the one of them
  // that has run the longest is stopped, one per check. A stopped job keeps its
  // schedule and runs again next time; it is logged as cancelled.
  //
  function checkMemory() {
    let available;
    try {
      available = memory.available();
    } catch (err) {
      logger?.error?.(err);
      return;
    }

    if (!Number.isFinite(available)) return;

    const wasLow = lowMemory;
    lowMemory = available < memory.pauseBelow;
    if (lowMemory && !wasLow)
      logger?.warn?.('host low on memory, holding back long jobs', {
        available,
        pauseBelow: memory.pauseBelow,
        running: [...active]
      });
    else if (!lowMemory && wasLow) {
      logger?.info?.('host memory recovered, starting held back jobs', {
        available
      });
      drain();
    }

    if (available >= memory.stopBelow) return;

    let oldest;
    for (const name of active) {
      if (isFrequent(name) || !startedAt.has(name)) continue;
      if (!oldest || startedAt.get(name) < startedAt.get(oldest)) oldest = name;
    }

    const worker = oldest && workers.get(oldest);
    if (!worker) return;
    logger?.error?.(
      new Error(
        `Stopped job "${oldest}" because the host is almost out of memory`
      ),
      {
        job: { name: oldest, startedAt: new Date(startedAt.get(oldest)) },
        available,
        stopBelow: memory.stopBelow
      }
    );
    // (stopped once: it is not chosen again while its thread exits)
    startedAt.delete(oldest);
    stoppedForMemory.add(oldest);
    worker.terminate().catch((err) => logger?.error?.(err));
  }

  function startMemoryGuard() {
    if (!memory || memoryTimer) return;
    memoryTimer = setInterval(checkMemory, memory.checkMs);
    if (typeof memoryTimer.unref === 'function') memoryTimer.unref();
  }

  function stopMemoryGuard() {
    if (memoryTimer) clearInterval(memoryTimer);
    memoryTimer = undefined;
  }

  // Nothing waiting may start while bree shuts down (graceful stop on deploy
  // or restart): drop the queue and stop draining it until started again.
  const originalStop = bree.stop.bind(bree);
  bree.stop = async function (name) {
    if (name) {
      queued.delete(name);
    } else {
      stopping = true;
      queued.clear();
      stopMemoryGuard();
    }

    return originalStop(name);
  };

  const originalStart = bree.start.bind(bree);
  bree.start = async function (name) {
    if (!name) {
      stopping = false;
      if (memory) checkMemory();
      startMemoryGuard();
    }

    return originalStart(name);
  };

  return {
    active,
    exiting,
    queued,
    stoppedForMemory,
    maxConcurrent,
    reservedForFrequent,
    checkMemory: memory ? checkMemory : undefined,
    get lowMemory() {
      return lowMemory;
    }
  };
}

/**
 * Record each job worker's exit code. Bree deletes the worker before it emits
 * `worker deleted`, so reading `bree.workers.get(name).exitCode` there always
 * found nothing and failed jobs were logged as completed.
 *
 * @param {Object} bree - Bree instance
 * @returns {Map<string, number>} name -> exit code of the last run
 */
function trackExitCodes(bree) {
  const exitCodes = new Map();
  bree.on('worker created', (name) => {
    exitCodes.delete(name);
    const worker = bree.workers.get(name);
    if (worker)
      worker.once('exit', (code) => {
        exitCodes.set(name, code);
      });
  });
  return exitCodes;
}

// (the most of a failed job's stack and last output that is kept)
const MAX_FAILURE_LENGTH = 4096;

//
// Credentials a job or library can print or put in an error message (a
// connection URL, an Authorization header, `password=...`), since what is
// recorded here is kept in the logs and emailed to admins
//
const CREDENTIALS = [
  [/(\b[a-z][\w+.-]*:\/\/)[^\s/@:]*:[^\s/@]*@/gi, '$1REDACTED@'],
  [/\b(bearer|basic)\s+[\w.~+/-]+=*/gi, '$1 REDACTED'],
  [
    /\b(pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key)(["']?\s{0,3}[:=]\s{0,3}["']?)[^\s"',;&]+/gi,
    '$1$2REDACTED'
  ]
];

function truncate(value) {
  if (typeof value !== 'string') return undefined;
  // (credentials are removed before the cut, which could leave part of one
  //  unrecognized; on a bounded copy, so the patterns stay cheap)
  value = value.slice(0, MAX_FAILURE_LENGTH * 2);
  for (const [regex, replacement] of CREDENTIALS)
    value = value.replace(regex, replacement);
  return value.length > MAX_FAILURE_LENGTH
    ? `${value.slice(0, MAX_FAILURE_LENGTH)}...`
    : value;
}

/**
 * Record why each job worker failed: the error it emitted (an error thrown
 * before the job caught anything, such as a broken import, or its heap
 * running out) and the last thing it wrote to stderr, which is the last error
 * it logged (a job that catches an error logs it and exits with code 1, so
 * the exit code alone says nothing).
 *
 * @param {Object} bree - Bree instance
 * @returns {Function} Returns (and forgets) `{ name, message, code, stack,
 *   output }` for a job's last run, empty when it reported nothing
 */
function trackWorkerErrors(bree) {
  const failures = new Map();
  bree.on('worker created', (name) => {
    const failure = {};
    failures.set(name, failure);
    const worker = bree.workers.get(name);
    if (!worker) return;
    worker.once('error', (err) => {
      failure.error = err;
    });
    // (still piped to this process's stderr as well; a log line arrives in
    // one piece, so the last piece is the last error the job logged)
    if (worker.stderr)
      worker.stderr.on('data', (chunk) => {
        failure.output = chunk;
      });
  });

  return (name) => {
    const failure = failures.get(name);
    failures.delete(name);
    if (!failure) return {};
    const { error, output } = failure;
    return {
      name: error?.name,
      message: truncate(error?.message),
      code: error?.code,
      stack: truncate(error?.stack),
      output: output
        ? truncate(util.stripVTControlCharacters(String(output)).trim())
        : undefined
    };
  };
}

/**
 * Say which jobs keep the CPU busy.
 *
 * Every `checkMs` this reads how much of that time each job's thread spent
 * running (its event loop utilization, which a thread stuck in one long
 * computation or in a loop of small requests shows as close to 1) and how
 * much CPU time the whole process took. When a job is at or above
 * `busyAbove`, or the process took at least `busyAbove` of a core, `onReport`
 * gets `{ cpu: { user, system }, jobs: [{ name, utilization, busyFor,
 * runningFor, alert }] }`: `cpu` in percent of one core, `busyFor` how long the
 * job has been busy without a break, and `alert` true the one time that
 * reaches `alertAfter`.
 *
 * Without it a server at 100% CPU says nothing about which of its 70 jobs
 * is the cause.
 *
 * @param {Object} bree - Bree instance
 * @param {Object} options
 * @param {Function} options.onReport
 * @param {number} [options.checkMs] - (1m)
 * @param {number} [options.busyAbove] - (0.9)
 * @param {number} [options.alertAfter] - (10m)
 * @returns {Object} `{ check, stop }`
 */
function watchBusyJobs(bree, options = {}) {
  const {
    onReport,
    checkMs = 60_000,
    busyAbove = 0.9,
    alertAfter = 600_000
  } = options;
  const seen = new Map(); // name -> { worker, startedAt, utilization, busySince, alerted }
  let lastCpu = process.cpuUsage();
  let lastCheck = Date.now();

  function check() {
    const now = Date.now();
    const elapsed = Math.max(1, now - lastCheck);
    const cpuUsage = process.cpuUsage();
    // (microseconds of CPU time over milliseconds of clock time)
    const cpu = {
      user: Math.round((cpuUsage.user - lastCpu.user) / elapsed / 10),
      system: Math.round((cpuUsage.system - lastCpu.system) / elapsed / 10)
    };
    lastCpu = cpuUsage;
    lastCheck = now;

    const jobs = [];
    for (const [name, worker] of bree.workers) {
      let state = seen.get(name);
      if (!state || state.worker !== worker) {
        state = { worker, startedAt: now };
        seen.set(name, state);
      }

      let current;
      try {
        current = worker.performance.eventLoopUtilization();
      } catch {
        // (a thread that is exiting)
        continue;
      }

      const { utilization } = state.utilization
        ? worker.performance.eventLoopUtilization(current, state.utilization)
        : current;
      state.utilization = current;
      if (!(utilization >= busyAbove)) {
        state.busySince = undefined;
        state.alerted = false;
        continue;
      }

      state.busySince ||= now - elapsed;
      const busyFor = now - state.busySince;
      const alert = !state.alerted && busyFor >= alertAfter;
      if (alert) state.alerted = true;
      jobs.push({
        name,
        utilization: Math.round(utilization * 100) / 100,
        busyFor,
        runningFor: now - state.startedAt,
        alert
      });
    }

    for (const name of seen.keys()) {
      if (!bree.workers.has(name)) seen.delete(name);
    }

    if (jobs.length > 0 || cpu.user + cpu.system >= busyAbove * 100)
      onReport({ cpu, jobs });
  }

  const timer = setInterval(check, checkMs);
  timer.unref();

  return {
    check,
    stop() {
      clearInterval(timer);
    }
  };
}

/**
 * Cap the heap of every worker thread created after this call.
 *
 * Worker `resourceLimits.maxOldGenerationSizeMb` is ignored on Node 18: the
 * worker keeps the process default heap limit (several gigabytes), so a job
 * that runs away grows until the host is out of memory and V8 aborts the whole
 * process, every other running job with it. V8 reads --max-old-space-size when
 * it creates each isolate, so setting it here applies to every worker created
 * afterwards and leaves this (already created) thread's own limit as it is. A
 * worker that reaches it is stopped with ERR_WORKER_OUT_OF_MEMORY and exits on
 * its own with a non-zero code.
 *
 * Call it before any worker is created. Node documents changing V8 flags
 * after startup as unsupported; this is verified on Node 18 (see the test),
 * so re-check it when upgrading Node.
 *
 * @param {number} mb - Old generation limit in megabytes
 * @returns {number} The limit that was set
 */
function capWorkerHeap(mb) {
  const limit = Number(mb);
  if (!Number.isInteger(limit) || limit <= 0)
    throw new TypeError('Worker heap limit must be a positive integer (MB)');

  v8.setFlagsFromString(`--max-old-space-size=${limit}`);
  return limit;
}

module.exports = {
  createJobGate,
  trackExitCodes,
  trackWorkerErrors,
  watchBusyJobs,
  capWorkerHeap,
  getAvailableMemory,
  FREQUENT_INTERVAL
};
