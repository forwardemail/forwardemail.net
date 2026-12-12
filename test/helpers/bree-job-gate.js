/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');

const Bree = require('bree');
const test = require('ava');

const {
  capWorkerHeap,
  createJobGate,
  trackExitCodes,
  trackWorkerErrors,
  watchBusyJobs
} = require('#helpers/bree-job-gate');

// A real bree with real worker threads, running tiny jobs from a temp dir.
function makeRoot(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bree-gate-'));
  for (const [name, source] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, `${name}.js`), source);
  }

  t.teardown(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const sleeper = (ms) => `
const { parentPort } = require('node:worker_threads');
setTimeout(() => parentPort.postMessage('done'), ${ms});
`;

const quietLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {}
};

function watch(bree) {
  const state = { running: 0, peak: 0, started: [] };
  bree.on('worker created', (name) => {
    state.running++;
    state.peak = Math.max(state.peak, state.running);
    state.started.push(name);
  });
  bree.on('worker deleted', () => {
    state.running--;
  });
  return state;
}

async function waitFor(fn, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;

    await delay(25);
  }

  return false;
}

test('never runs more job workers at once than the cap, and runs every job', async (t) => {
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const root = makeRoot(
    t,
    Object.fromEntries(names.map((n) => [n, sleeper(300)]))
  );
  const bree = new Bree({
    root,
    logger: quietLogger,
    jobs: names.map((name) => ({ name, interval: '1h', timeout: 0 }))
  });
  // watch first: its listeners must see a worker leave before the gate starts
  // the next one in the same tick
  const state = watch(bree);
  createJobGate(bree, { maxConcurrent: 2, reservedForFrequent: 0 });

  await bree.start();
  t.true(await waitFor(() => state.started.length === names.length));
  t.true(await waitFor(() => state.running === 0));
  await bree.stop();

  t.is(state.peak, 2);
  t.deepEqual([...state.started].sort(), names);
});

test('keeps slots for frequent jobs so long jobs cannot hold them all', async (t) => {
  const root = makeRoot(t, {
    'slow-1': sleeper(1500),
    'slow-2': sleeper(1500),
    'slow-3': sleeper(1500),
    frequent: sleeper(50)
  });
  const bree = new Bree({
    root,
    logger: quietLogger,
    jobs: [
      { name: 'slow-1', interval: '1h', timeout: 0 },
      { name: 'slow-2', interval: '1h', timeout: 0 },
      { name: 'slow-3', interval: '1h', timeout: 0 },
      { name: 'frequent', interval: '1m', timeout: 0 }
    ]
  });
  const gate = createJobGate(bree, {
    maxConcurrent: 3,
    reservedForFrequent: 1
  });
  const state = watch(bree);

  await bree.start();
  // two slow jobs take the two general slots; the frequent job gets the
  // reserved one straight away instead of waiting behind slow-3
  t.true(await waitFor(() => state.started.includes('frequent'), 1000));
  t.false(state.started.includes('slow-3'));
  t.true(gate.queued.has('slow-3'));

  t.true(await waitFor(() => state.started.includes('slow-3')));
  await bree.stop();
});

test('queues a job once however often its schedule fires while it waits', async (t) => {
  const root = makeRoot(t, { long: sleeper(800), tick: sleeper(10) });
  const bree = new Bree({
    root,
    logger: quietLogger,
    jobs: [
      { name: 'long', interval: '1h', timeout: 0 },
      // no timeout: it only runs when asked below
      { name: 'tick', interval: '1h' }
    ]
  });
  const state = watch(bree);
  const gate = createJobGate(bree, {
    maxConcurrent: 1,
    reservedForFrequent: 0
  });

  await bree.start();
  t.true(await waitFor(() => state.started.includes('long')));
  await bree.run('tick');
  await bree.run('tick');
  t.is(gate.queued.size, 1);

  t.true(await waitFor(() => state.running === 0 && gate.queued.size === 0));
  await bree.stop();
  t.is(state.started.filter((n) => n === 'tick').length, 1);
});

test('a long-running job does not take a slot and is started again if it ends', async (t) => {
  const root = makeRoot(t, {
    // stays, as a long-running job does, until it ends on its own or is
    // cancelled
    resident: `
const { parentPort } = require('node:worker_threads');
const timer = setTimeout(() => process.exit(0), 1000);
parentPort.on('message', (message) => {
  if (message !== 'cancel') return;
  clearTimeout(timer);
  parentPort.postMessage('done');
});
`,
    other: sleeper(50)
  });
  const bree = new Bree({
    root,
    logger: quietLogger,
    jobs: [
      { name: 'resident', interval: '500ms', timeout: 0, longRunning: true },
      { name: 'other', interval: '1h', timeout: 0 }
    ]
  });
  const state = watch(bree);
  const gate = createJobGate(bree, {
    maxConcurrent: 1,
    reservedForFrequent: 0
  });

  await bree.start();
  // the other job gets the only slot while the long-running one stays
  t.true(await waitFor(() => state.started.includes('other'), 1000));
  t.true(bree.workers.has('resident'));
  t.false(gate.active.has('resident'));

  // ended, it is started again by its interval
  t.true(
    await waitFor(
      () => state.started.filter((n) => n === 'resident').length >= 2,
      5000
    )
  );
  await bree.stop();
});

test('stop drops queued jobs instead of starting them during shutdown', async (t) => {
  const root = makeRoot(t, { first: sleeper(300), second: sleeper(10) });
  const bree = new Bree({
    root,
    logger: quietLogger,
    jobs: [
      { name: 'first', interval: '1h', timeout: 0 },
      { name: 'second', interval: '1h', timeout: 0 }
    ]
  });
  const gate = createJobGate(bree, {
    maxConcurrent: 1,
    reservedForFrequent: 0
  });
  const state = watch(bree);

  await bree.start();
  t.true(await waitFor(() => gate.queued.has('second')));
  await bree.stop();
  await delay(400);

  t.deepEqual(state.started, ['first']);
});

test('runs jobs again after a stop and a new start', async (t) => {
  const root = makeRoot(t, { first: sleeper(200), second: sleeper(10) });
  const bree = new Bree({
    root,
    logger: quietLogger,
    jobs: [
      { name: 'first', interval: '1h', timeout: 0 },
      { name: 'second', interval: '1h', timeout: 0 }
    ]
  });
  createJobGate(bree, { maxConcurrent: 1, reservedForFrequent: 0 });
  const state = watch(bree);

  await bree.start();
  await bree.stop();
  state.started.length = 0;

  await bree.start();
  t.true(
    await waitFor(
      () => state.started.includes('first') && state.started.includes('second')
    )
  );
  await bree.stop();
});

test('an hourly job waiting at the head is not starved by frequent jobs', async (t) => {
  // one general slot and one reserved; three frequent jobs keep coming back
  const root = makeRoot(t, {
    'freq-1': sleeper(150),
    'freq-2': sleeper(150),
    'freq-3': sleeper(150),
    hourly: sleeper(10)
  });
  const bree = new Bree({
    root,
    logger: quietLogger,
    jobs: [
      { name: 'freq-1', interval: '1m', timeout: 0 },
      { name: 'freq-2', interval: '1m', timeout: 0 },
      { name: 'freq-3', interval: '1m', timeout: 0 },
      { name: 'hourly', interval: '1h', timeout: 0 }
    ]
  });
  createJobGate(bree, { maxConcurrent: 2, reservedForFrequent: 1 });
  const state = watch(bree);
  // re-queue frequent jobs as soon as they finish, as their schedule would
  bree.on('worker deleted', (name) => {
    if (name.startsWith('freq-') && state.started.length < 30)
      setImmediate(() => bree.run(name));
  });

  await bree.start();
  t.true(await waitFor(() => state.started.includes('hourly'), 5000));
  await bree.stop();
});

test('a slot is held until a finished worker thread has exited', async (t) => {
  const root = makeRoot(t, { a: sleeper(50), b: sleeper(50) });
  const bree = new Bree({
    root,
    logger: quietLogger,
    jobs: [
      { name: 'a', interval: '1h', timeout: 0 },
      { name: 'b', interval: '1h', timeout: 0 }
    ]
  });
  const gate = createJobGate(bree, {
    maxConcurrent: 1,
    reservedForFrequent: 0
  });
  let aThreadAlive = false;
  let overlap = false;
  bree.on('worker created', (name) => {
    const worker = bree.workers.get(name);
    if (name === 'a') {
      aThreadAlive = true;
      worker.once('exit', () => {
        aThreadAlive = false;
      });
    } else if (aThreadAlive) {
      overlap = true;
    }
  });

  await bree.start();
  t.true(await waitFor(() => gate.active.size === 0 && gate.queued.size === 0));
  await bree.stop();
  t.false(overlap);
});

test('records the exit code of a failed job', async (t) => {
  const root = makeRoot(t, {
    fails: `process.exitCode = 1; throw new Error('boom');`
  });
  const bree = new Bree({
    root,
    logger: quietLogger,
    errorHandler() {},
    jobs: [{ name: 'fails', interval: '1h', timeout: 0 }]
  });
  const exitCodes = trackExitCodes(bree);
  const deleted = [];
  bree.on('worker deleted', (name) =>
    deleted.push([name, exitCodes.get(name)])
  );

  await bree.start();
  t.true(await waitFor(() => deleted.length === 1));
  await bree.stop();

  t.is(deleted[0][0], 'fails');
  t.is(deleted[0][1], 1);
});

test('records why a failed job failed', async (t) => {
  const root = makeRoot(t, {
    // (a job that catches an error, logs it and exits)
    logs: `
console.error('[error] example connection failure\\n    at job (logs.js:1:1)');
process.exit(1);
`,
    // (an error before the job could catch anything, e.g. a broken import)
    throws: `throw new TypeError('example import failure');`
  });
  const bree = new Bree({
    root,
    logger: quietLogger,
    errorHandler() {},
    jobs: [
      { name: 'logs', interval: '1h', timeout: 0 },
      { name: 'throws', interval: '1h', timeout: 0 }
    ]
  });
  const getWorkerError = trackWorkerErrors(bree);
  const failures = {};
  bree.on('worker deleted', (name) => {
    failures[name] = getWorkerError(name);
  });

  await bree.start();
  t.true(await waitFor(() => Object.keys(failures).length === 2));
  await bree.stop();

  t.regex(failures.logs.output, /example connection failure/);
  t.is(failures.logs.message, undefined);
  t.is(failures.throws.name, 'TypeError');
  t.is(failures.throws.message, 'example import failure');
  t.regex(failures.throws.stack, /example import failure/);
  // (forgotten once read)
  t.deepEqual(getWorkerError('logs'), {});
});

test('a failed job is recorded without the credentials it printed', async (t) => {
  const root = makeRoot(t, {
    prints: `
console.error('connect failed mongodb://admin:hunter2@db.example.com:27017 Authorization: Bearer abc.def password=hunter3');
process.exit(1);
`,
    throws: `throw new Error('redis://:hunter4@redis.example.com failed');`,
    // (a credential where the 4 KB that are kept end)
    long: `throw new Error('x'.repeat(4072) + ' mongodb://admin:hunter6@db.example.com');`
  });
  const bree = new Bree({
    root,
    logger: quietLogger,
    errorHandler() {},
    jobs: [
      { name: 'prints', interval: '1h', timeout: 0 },
      { name: 'throws', interval: '1h', timeout: 0 },
      { name: 'long', interval: '1h', timeout: 0 }
    ]
  });
  const getWorkerError = trackWorkerErrors(bree);
  const failures = {};
  bree.on('worker deleted', (name) => {
    failures[name] = getWorkerError(name);
  });

  await bree.start();
  t.true(await waitFor(() => Object.keys(failures).length === 3));
  await bree.stop();

  const recorded = JSON.stringify(failures);
  for (const secret of ['hunter2', 'hunter3', 'hunter4', 'abc.def', 'hunter6'])
    t.false(recorded.includes(secret), `${secret} was recorded`);
  // (what helps find the cause stays)
  t.regex(failures.prints.output, /connect failed mongodb:\/\/REDACTED@db/);
  t.regex(failures.throws.message, /redis\.example\.com failed/);
});

//
// The heap cap changes a process-wide V8 flag, so it runs in its own process:
// a real bree with a job that allocates without end and a well-behaved job.
//
function runHeapCapProcess(t, { cap }) {
  const root = makeRoot(t, {
    hog: `
const chunks = [];
for (;;) chunks.push(Array.from({ length: 1e4 }, (_, i) => ({ i })));
`,
    ok: `
const v8 = require('node:v8');
const { parentPort } = require('node:worker_threads');
parentPort.postMessage({ heapLimit: v8.getHeapStatistics().heap_size_limit });
parentPort.postMessage('done');
`
  });
  fs.writeFileSync(
    path.join(root, 'runner.cjs'),
    `
const v8 = require('node:v8');
const Bree = require(${JSON.stringify(require.resolve('bree'))});
const {
  capWorkerHeap,
  createJobGate,
  trackExitCodes
} = require(${JSON.stringify(
      path.join(__dirname, '..', '..', 'helpers', 'bree-job-gate.js')
    )});

const report = (result) => process.stdout.write(JSON.stringify(result) + '\\n');
const mainHeapLimit = v8.getHeapStatistics().heap_size_limit;
${cap ? `capWorkerHeap(${cap});` : ''}

// without a working cap the hog grows until the host is out of memory;
// stop long before that and say so
setInterval(() => {
  if (process.memoryUsage().rss > 1024 * 1024 * 1024) {
    report({ runaway: true });
    process.exit(3);
  }
}, 50).unref();

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const messages = {};
const bree = new Bree({
  root: ${JSON.stringify(root)},
  logger: quiet,
  errorHandler() {},
  workerMessageHandler({ name, message }) {
    if (message && typeof message === 'object') messages[name] = message;
  },
  jobs: [
    { name: 'hog', interval: '1h', timeout: 0 },
    { name: 'ok', interval: '1h', timeout: 0 }
  ]
});
createJobGate(bree, { maxConcurrent: 2, reservedForFrequent: 0 });
const exitCodes = trackExitCodes(bree);
const exited = {};
bree.on('worker deleted', async (name) => {
  exited[name] = exitCodes.has(name) ? exitCodes.get(name) : 0;
  if (Object.keys(exited).length < 2) return;
  await bree.stop();
  report({
    exited,
    okHeapLimit: messages.ok && messages.ok.heapLimit,
    mainHeapLimit,
    mainHeapLimitAfter: v8.getHeapStatistics().heap_size_limit
  });
});
bree.start();
`
  );

  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [path.join(root, 'runner.cjs')],
      { timeout: 120_000 },
      (err, stdout, stderr) => {
        const line = stdout.trim().split('\n').pop();
        let result;
        try {
          result = JSON.parse(line);
        } catch {}

        resolve({ code: err ? err.code ?? err.signal : 0, result, stderr });
      }
    );
  });
}

test('a job worker over the heap cap stops alone and the process keeps running', async (t) => {
  const { code, result, stderr } = await runHeapCapProcess(t, { cap: 64 });

  if (code !== 0) t.log(stderr);
  t.is(code, 0);
  t.truthy(result);
  t.falsy(result.runaway);
  // the runaway job is reported as failed, the other one ran normally
  t.not(result.exited.hog, 0);
  t.is(result.exited.ok, 0);
  // workers get the cap (plus V8's young generation), not the default
  t.true(result.okHeapLimit < 256 * 1024 * 1024);
  // the process's own thread keeps its limit
  t.is(result.mainHeapLimitAfter, result.mainHeapLimit);
});

test('names the job that keeps the CPU busy, and not one that waits', async (t) => {
  // one job computes without a break, the other waits on a timer
  const spinner = `
const process = require('node:process');
const { parentPort } = require('node:worker_threads');
parentPort.on('message', (message) => {
  if (message === 'cancel') process.exit(0);
});
const spin = () => {
  const end = Date.now() + 100;
  while (Date.now() < end);
  setImmediate(spin);
};
spin();
`;
  const root = makeRoot(t, { spinner, waiter: sleeper(10_000) });
  const bree = new Bree({
    root,
    logger: quietLogger,
    jobs: [
      { name: 'spinner', interval: '1h' },
      { name: 'waiter', interval: '1h' }
    ]
  });
  t.teardown(() => bree.stop());

  const reports = [];
  const watcher = watchBusyJobs(bree, {
    checkMs: 60_000,
    alertAfter: 1500,
    onReport: (report) => reports.push(report)
  });
  t.teardown(() => watcher.stop());

  await bree.run('spinner');
  await bree.run('waiter');
  // (readings a second apart, as the timer would take them)
  for (let i = 0; i < 4; i++) {
    await delay(1000);
    watcher.check();
  }

  const last = reports.at(-1);
  t.truthy(last, 'a busy job is reported');
  t.deepEqual(
    last.jobs.map((job) => job.name),
    ['spinner']
  );
  t.true(last.jobs[0].utilization >= 0.9, `${last.jobs[0].utilization}`);
  t.true(last.jobs[0].busyFor >= 2000, `${last.jobs[0].busyFor}`);
  // the process's CPU time, in percent of one core
  t.true(last.cpu.user >= 50, `${last.cpu.user}`);
  // "alert" once, when the job has been busy for `alertAfter`
  const alerts = reports.flatMap((report) =>
    report.jobs.filter((job) => job.alert)
  );
  t.is(alerts.length, 1);
  t.is(alerts[0].name, 'spinner');

  // a job that stops is no longer reported
  await bree.stop('spinner');
  reports.length = 0;
  await delay(1000);
  watcher.check();
  t.deepEqual(
    reports.flatMap((report) => report.jobs.map((job) => job.name)),
    []
  );
});

test('capWorkerHeap only accepts a positive whole number of megabytes', (t) => {
  for (const value of [0, -1, 1.5, Number.NaN, '2048mb', undefined]) {
    t.throws(() => capWorkerHeap(value), { instanceOf: TypeError });
  }
});

test('holds long jobs back while the host is low on memory, then starts them', async (t) => {
  const root = makeRoot(t, { slow: sleeper(50), frequent: sleeper(50) });
  const bree = new Bree({
    root,
    logger: quietLogger,
    jobs: [
      { name: 'slow', interval: '1h' },
      { name: 'frequent', interval: '1m' }
    ]
  });
  let available = 100;
  const gate = createJobGate(bree, {
    maxConcurrent: 5,
    reservedForFrequent: 1,
    memory: {
      available: () => available,
      pauseBelow: 1000,
      stopBelow: 10,
      checkMs: 50
    },
    logger: quietLogger
  });
  const state = watch(bree);
  await bree.start();
  t.true(gate.lowMemory);

  await bree.run('slow');
  await bree.run('frequent');
  // (a frequent job still runs, the long one waits)
  t.true(await waitFor(() => state.started.includes('frequent'), 2000));
  t.false(state.started.includes('slow'));
  t.true(gate.queued.has('slow'));

  available = 5000;
  t.true(await waitFor(() => state.started.includes('slow'), 2000));
  t.false(gate.lowMemory);
  await bree.stop();
});

test('stops the longest running long job when the host is almost out of memory', async (t) => {
  const root = makeRoot(t, {
    first: sleeper(4000),
    second: sleeper(4000),
    frequent: sleeper(4000)
  });
  const bree = new Bree({
    root,
    logger: quietLogger,
    jobs: [
      { name: 'first', interval: '1h' },
      { name: 'second', interval: '1h' },
      { name: 'frequent', interval: '1m' }
    ]
  });
  let available = 10_000;
  const errors = [];
  const gate = createJobGate(bree, {
    maxConcurrent: 5,
    reservedForFrequent: 1,
    memory: {
      available: () => available,
      pauseBelow: 1000,
      stopBelow: 100,
      checkMs: 50
    },
    logger: { ...quietLogger, error: (err) => errors.push(err) }
  });
  const exitCodes = trackExitCodes(bree);
  const state = watch(bree);
  await bree.start();
  await bree.run('frequent');
  await bree.run('first');
  t.true(await waitFor(() => state.running === 2));
  await delay(100);
  await bree.run('second');
  t.true(await waitFor(() => state.running === 3));

  available = 50;
  // the oldest long job is stopped, one per check, never the frequent one
  t.true(await waitFor(() => !bree.workers.has('first'), 5000));
  t.true(errors.some((err) => /first/.test(err.message)));
  available = 10_000;
  await delay(300);
  t.true(bree.workers.has('frequent'));
  t.not(exitCodes.get('first'), 0);
  // (recorded, so it is logged as cut short and not as a failure)
  t.true(gate.stoppedForMemory.has('first'));
  t.false(gate.stoppedForMemory.has('frequent'));
  await bree.stop();
});

test('getAvailableMemory reads a number of bytes', (t) => {
  const { getAvailableMemory } = require('#helpers/bree-job-gate');
  const available = getAvailableMemory();
  t.true(Number.isFinite(available) && available > 0);
  t.true(available <= os.totalmem());
});
