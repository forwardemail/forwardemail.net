/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

// eslint-disable-next-line import/no-unassigned-import
require('#helpers/polyfill-towellformed');
// eslint-disable-next-line import/no-unassigned-import
require('#config/env');
// eslint-disable-next-line import/no-unassigned-import
require('#config/mongoose');

const os = require('node:os');
const process = require('node:process');

const Bree = require('bree');
const Graceful = require('@ladjs/graceful');
const mongoose = require('mongoose');

const logger = require('#helpers/logger');
const setupMongoose = require('#helpers/setup-mongoose');
const { trackExitCodes, trackWorkerErrors } = require('#helpers/bree-job-gate');

//
// Run the job threads below the priority of the SQLite servers on the same
// host (as in bree.js; threads take the priority of the thread that creates
// them, and every job worker is created by this one, after this line).
//
try {
  os.setPriority(10);
} catch (err) {
  logger.warn('could not lower the sqlite-bree process priority', { err });
}

// SQLite Bree job configuration
const sqliteJobs = [
  {
    //
    // this job cleans up backup artifacts more than one day old for 'rekey'
    // and 'backup' sqlite-server cases
    // (e.g. the server stopped mid-backup or an error occurred, e.g. ran out of memory)
    // and in an attempt to save on disk stoarge, we will run `fs.unlink` on each of these files
    // and it also updates the storage size across all aliases found
    //
    name: 'cleanup-sqlite',
    interval: '1h',
    // (not at once on a restart, when the SQLite servers restart too)
    timeout: '10m'
  },
  {
    name: 'cleanup-r2-backups',
    timeout: '30m',
    interval: '1d'
  }
];

const bree = new Bree({
  logger,
  jobs: sqliteJobs
});

// exit code of each job's last run (bree removes the worker before
// "worker deleted", so it cannot be read from there)
const exitCodes = trackExitCodes(bree);

// why each job's last run failed (its error, and the last error it logged)
const getWorkerError = trackWorkerErrors(bree);

// Track job start times for duration calculation
const jobStartTimes = new Map();

// Get job configuration by name
function getJobConfig(name) {
  const job = sqliteJobs.find((j) => j.name === name);
  return job || { name };
}

// Log job lifecycle events with ignore_hook: false to store in Logs collection
bree.on('worker created', async (name) => {
  const startTime = Date.now();
  jobStartTimes.set(name, startTime);
  const jobConfig = getJobConfig(name);

  logger.info('job:start', {
    ignore_hook: false,
    job: {
      name,
      breeInstance: 'sqlite-bree',
      startedAt: new Date(startTime).toISOString(),
      interval: jobConfig.interval,
      cron: jobConfig.cron,
      timeout: jobConfig.timeout
    }
  });
});

bree.on('worker deleted', async (name) => {
  const startTime = jobStartTimes.get(name);
  const endTime = Date.now();
  const duration = startTime ? endTime - startTime : null;
  const jobConfig = getJobConfig(name);

  const exitCode = exitCodes.has(name) ? exitCodes.get(name) : 0;
  exitCodes.delete(name);
  const failure = getWorkerError(name);

  if (Number.isFinite(exitCode) && exitCode !== 0) {
    logger.error('job:error', {
      ignore_hook: false,
      job: {
        name,
        breeInstance: 'sqlite-bree',
        startedAt: startTime ? new Date(startTime).toISOString() : null,
        finishedAt: new Date(endTime).toISOString(),
        duration,
        exitCode,
        interval: jobConfig.interval,
        cron: jobConfig.cron,
        timeout: jobConfig.timeout
      },
      err: {
        name: failure.name,
        message: failure.message || `Job exited with code ${exitCode}`,
        code: exitCode,
        ...(failure.code ? { errorCode: failure.code } : {}),
        stack: failure.stack,
        // the last error the job logged before it exited
        output: failure.output
      }
    });
  } else {
    logger.info('job:complete', {
      ignore_hook: false,
      job: {
        name,
        breeInstance: 'sqlite-bree',
        startedAt: startTime ? new Date(startTime).toISOString() : null,
        finishedAt: new Date(endTime).toISOString(),
        duration,
        exitCode,
        interval: jobConfig.interval,
        cron: jobConfig.cron,
        timeout: jobConfig.timeout
      }
    });
  }

  jobStartTimes.delete(name);
});

const graceful = new Graceful({
  brees: [bree],
  mongooses: [mongoose],
  // time for running jobs to end after "cancel" (under pm2's kill_timeout)
  timeoutMs: 60000,
  logger
});
graceful.listen();

(async () => {
  try {
    await bree.start();
    await setupMongoose(logger);
  } catch (err) {
    logger.fatal(err);

    process.exit(1);
  }
})();

logger.info('SQLite bree started', { hide_meta: true });
