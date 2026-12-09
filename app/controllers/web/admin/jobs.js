/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const Boom = require('@hapi/boom');
const ms = require('ms');
const paginate = require('koa-ctx-paginate');

const { Logs } = require('#models');
const getAllowedSort = require('#helpers/get-allowed-sort');

// Job message types for filtering
const JOB_MESSAGE_TYPES = [
  'job:start',
  'job:complete',
  'job:error',
  'job:cancelled'
];

// Index hint for job-related queries
const JOB_INDEX_HINT = { message: 1, 'meta.job.name': 1, created_at: -1 };

// (job logs grow with every run: no query may run unbounded)
const MAX_TIME_MS = ms('30s');
const MAX_COUNT_LIMIT = 10_000;
const JOB_SORT_FIELDS = new Set([
  'created_at',
  'message',
  'meta.job.name',
  'meta.job.breeInstance'
]);

/**
 * Get all unique job names from logs
 * Uses aggregation with hint for better performance than distinct()
 * @returns {Promise<Array>} - Array of unique job names
 */
async function getUniqueJobNames() {
  // Use aggregation with hint instead of distinct() for better index utilization
  // (distinct command does not support hints)
  const results = await Logs.aggregate(
    [
      {
        $match: {
          message: { $in: JOB_MESSAGE_TYPES },
          'meta.job.name': { $exists: true }
        }
      },
      { $group: { _id: '$meta.job.name' } },
      { $sort: { _id: 1 } }
    ],
    { hint: JOB_INDEX_HINT, maxTimeMS: MAX_TIME_MS }
  );
  return results.map((doc) => doc._id).filter(Boolean);
}

/**
 * Get all unique bree instances from logs
 * Uses aggregation with hint for better performance than distinct()
 * @returns {Promise<Array>} - Array of unique bree instance names
 */
async function getUniqueBreeInstances() {
  const results = await Logs.aggregate(
    [
      {
        $match: {
          message: { $in: JOB_MESSAGE_TYPES },
          'meta.job.breeInstance': { $exists: true }
        }
      },
      { $group: { _id: '$meta.job.breeInstance' } },
      { $sort: { _id: 1 } }
    ],
    { hint: { message: 1, 'meta.job.breeInstance': 1 }, maxTimeMS: MAX_TIME_MS }
  );
  return results.map((doc) => doc._id).filter(Boolean);
}

/**
 * Get job statistics aggregated by job name
 * @returns {Promise<Array>} - Array of job statistics
 */
async function getJobStatistics() {
  const stats = await Logs.aggregate(
    [
      {
        $match: {
          message: { $in: JOB_MESSAGE_TYPES },
          'meta.job.name': { $exists: true }
        }
      },
      {
        $sort: { created_at: -1 }
      },
      {
        $group: {
          _id: '$meta.job.name',
          lastRun: { $first: '$created_at' },
          lastStatus: { $first: '$message' },
          lastDuration: { $first: '$meta.job.duration' },
          lastError: {
            $first: {
              // (bree logs a run's error in `meta.err`)
              $cond: [
                { $eq: ['$message', 'job:error'] },
                { $ifNull: ['$err', '$meta.err'] },
                null
              ]
            }
          },
          totalRuns: {
            $sum: { $cond: [{ $eq: ['$message', 'job:start'] }, 1, 0] }
          },
          totalCompleted: {
            $sum: { $cond: [{ $eq: ['$message', 'job:complete'] }, 1, 0] }
          },
          totalErrors: {
            $sum: { $cond: [{ $eq: ['$message', 'job:error'] }, 1, 0] }
          },
          avgDuration: {
            $avg: {
              $cond: [
                { $eq: ['$message', 'job:complete'] },
                '$meta.job.duration',
                null
              ]
            }
          },
          breeInstance: { $first: '$meta.job.breeInstance' },
          interval: { $first: '$meta.job.interval' },
          cron: { $first: '$meta.job.cron' },
          timeout: { $first: '$meta.job.timeout' }
        }
      },
      {
        $project: {
          name: '$_id',
          lastRun: 1,
          lastStatus: 1,
          lastDuration: 1,
          lastError: 1,
          totalRuns: 1,
          totalCompleted: 1,
          totalErrors: 1,
          avgDuration: 1,
          breeInstance: 1,
          interval: 1,
          cron: 1,
          timeout: 1,
          // of the runs that ended (a run still going, cancelled by a stop or
          // the memory guard, or lost to a restart is neither)
          successRate: {
            $let: {
              vars: { ended: { $add: ['$totalCompleted', '$totalErrors'] } },
              in: {
                $cond: [
                  { $gt: ['$$ended', 0] },
                  {
                    $multiply: [
                      { $divide: ['$totalCompleted', '$$ended'] },
                      100
                    ]
                  },
                  null
                ]
              }
            }
          }
        }
      },
      {
        $sort: { name: 1 }
      }
    ],
    // (this index serves the sort by date before the $group)
    {
      hint: { message: 1, created_at: -1, 'meta.job.name': 1 },
      maxTimeMS: MAX_TIME_MS
    }
  );

  return stats;
}

/**
 * Get recent job errors
 * @param {number} limit - Maximum number of errors to return
 * @returns {Promise<Array>} - Array of recent job errors
 */
async function getRecentErrors(limit = 10) {
  const errors = await Logs.find({
    message: 'job:error',
    'meta.job.name': { $exists: true }
  })
    .hint(JOB_INDEX_HINT)
    .sort({ created_at: -1 })
    .limit(limit)
    .lean()
    .exec();

  return errors;
}

/**
 * Get job run history for a specific job
 * @param {string} jobName - Name of the job
 * @param {number} limit - Maximum number of runs to return
 * @returns {Promise<Array>} - Array of job runs
 */
async function getJobHistory(jobName, limit = 50) {
  const history = await Logs.find({
    message: { $in: JOB_MESSAGE_TYPES },
    'meta.job.name': jobName
  })
    .hint(JOB_INDEX_HINT)
    .sort({ created_at: -1 })
    .limit(limit)
    .lean()
    .exec();

  return history;
}

function average(values) {
  return values.length > 0
    ? values.reduce((sum, value) => sum + value, 0) / values.length
    : 0;
}

/**
 * List all jobs with statistics and filtering
 */
async function list(ctx) {
  // Base query for job-related logs
  const baseQuery = {
    message: { $in: JOB_MESSAGE_TYPES },
    'meta.job.name': { $exists: true }
  };

  // Apply filters
  if (ctx.query.job_name) {
    baseQuery['meta.job.name'] = ctx.query.job_name;
  }

  if (ctx.query.status) {
    baseQuery.message = `job:${ctx.query.status}`;
  }

  if (ctx.query.bree_instance) {
    baseQuery['meta.job.breeInstance'] = ctx.query.bree_instance;
  }

  if (ctx.query.errors_only === 'true') {
    baseQuery.message = 'job:error';
  }

  const [
    logs,
    itemCount,
    jobStats,
    recentErrors,
    uniqueJobNames,
    uniqueBreeInstances
  ] = await Promise.all([
    // eslint-disable-next-line unicorn/no-array-callback-reference
    Logs.find(baseQuery)
      .hint(JOB_INDEX_HINT)
      .limit(ctx.query.limit)
      .skip(ctx.paginate.skip)
      .sort(getAllowedSort(ctx.query.sort, JOB_SORT_FIELDS, '-created_at'))
      .maxTimeMS(MAX_TIME_MS)
      .lean()
      .exec(),
    // (the pagination shows "10,000+" past the limit)
    Logs.countDocuments(baseQuery)
      .hint(JOB_INDEX_HINT)
      .limit(MAX_COUNT_LIMIT)
      .maxTimeMS(MAX_TIME_MS),
    getJobStatistics(),
    getRecentErrors(5),
    getUniqueJobNames(),
    getUniqueBreeInstances()
  ]);

  // Calculate summary statistics
  const summary = {
    totalJobs: jobStats.length,
    totalRuns: jobStats.reduce((sum, job) => sum + job.totalRuns, 0),
    totalCompleted: jobStats.reduce((sum, job) => sum + job.totalCompleted, 0),
    totalErrors: jobStats.reduce((sum, job) => sum + job.totalErrors, 0),
    jobsWithErrors: jobStats.filter((job) => job.totalErrors > 0).length,
    avgSuccessRate: average(
      jobStats
        .map((job) => job.successRate)
        .filter((rate) => typeof rate === 'number')
    )
  };

  const pageCount = Math.ceil(itemCount / ctx.query.limit);

  if (ctx.accepts('html')) {
    return ctx.render('admin/jobs', {
      logs,
      pageCount,
      itemCount,
      jobStats,
      recentErrors,
      uniqueJobNames,
      uniqueBreeInstances,
      summary,
      pages: paginate.getArrayPages(ctx)(6, pageCount, ctx.query.page)
    });
  }

  const table = await ctx.render('admin/jobs/_table', {
    logs,
    pageCount,
    itemCount,
    pages: paginate.getArrayPages(ctx)(6, pageCount, ctx.query.page)
  });

  ctx.body = { table };
}

/**
 * Retrieve a specific job log entry
 */
async function retrieve(ctx) {
  ctx.state.result = await Logs.findById(ctx.params.id);
  if (!ctx.state.result) {
    throw Boom.notFound(ctx.translateError('INVALID_LOG'));
  }

  return ctx.render('admin/jobs/retrieve');
}

/**
 * Get job details and history for a specific job name
 */
async function jobDetail(ctx) {
  const { name } = ctx.params;

  const [history, stats] = await Promise.all([
    getJobHistory(name, 100),
    Logs.aggregate(
      [
        {
          $match: {
            message: { $in: JOB_MESSAGE_TYPES },
            'meta.job.name': name
          }
        },
        {
          $group: {
            _id: null,
            totalRuns: {
              $sum: { $cond: [{ $eq: ['$message', 'job:start'] }, 1, 0] }
            },
            totalCompleted: {
              $sum: { $cond: [{ $eq: ['$message', 'job:complete'] }, 1, 0] }
            },
            totalErrors: {
              $sum: { $cond: [{ $eq: ['$message', 'job:error'] }, 1, 0] }
            },
            avgDuration: {
              $avg: {
                $cond: [
                  { $eq: ['$message', 'job:complete'] },
                  '$meta.job.duration',
                  null
                ]
              }
            },
            minDuration: {
              $min: {
                $cond: [
                  { $eq: ['$message', 'job:complete'] },
                  '$meta.job.duration',
                  null
                ]
              }
            },
            maxDuration: {
              $max: {
                $cond: [
                  { $eq: ['$message', 'job:complete'] },
                  '$meta.job.duration',
                  null
                ]
              }
            },
            lastRun: { $max: '$created_at' },
            firstRun: { $min: '$created_at' }
          }
        }
      ],
      { hint: JOB_INDEX_HINT, maxTimeMS: MAX_TIME_MS }
    )
  ]);

  const jobStats = stats[0] || {
    totalRuns: 0,
    totalCompleted: 0,
    totalErrors: 0,
    avgDuration: 0,
    minDuration: 0,
    maxDuration: 0
  };

  // Get the latest job configuration from the most recent log
  const latestLog = history[0];
  const jobConfig = latestLog?.meta?.job || {};

  return ctx.render('admin/jobs/detail', {
    jobName: name,
    history,
    jobStats,
    jobConfig
  });
}

module.exports = {
  list,
  retrieve,
  jobDetail,
  getJobStatistics,
  getRecentErrors,
  getJobHistory,
  JOB_MESSAGE_TYPES
};
