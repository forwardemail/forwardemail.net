/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

/*
 * The secret scan of CI (the `secret-scan` job of .github/workflows/ci.yml,
 * which runs this file), run by `npm test` too, so a finding is seen before
 * it is pushed.
 *
 * It scans what CI scans, the commits since the release before HEAD, and
 * also what is not committed yet. Known false positives are listed in
 * .gitleaksignore by fingerprint.
 *
 * gitleaks is used from the PATH when it is there (CI installs it), and is
 * otherwise downloaded once, in the version CI uses, checked against the
 * checksum of its release, and kept in node_modules/.cache. Where it cannot
 * be had (no network, or a platform without a build listed here) the scan is
 * skipped with a warning, except in CI, where that is a failure.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const process = require('node:process');
const { spawnSync } = require('node:child_process');

const VERSION = '8.24.3';
// https://github.com/gitleaks/gitleaks/releases/download/v8.24.3/gitleaks_8.24.3_checksums.txt
const BUILDS = {
  'linux-x64': [
    'linux_x64',
    '9991e0b2903da4c8f6122b5c3186448b927a5da4deef1fe45271c3793f4ee29c'
  ],
  'linux-arm64': [
    'linux_arm64',
    '5f2edbe1f49f7b920f9e06e90759947d3c5dfc16f752fb93aaafc17e9d14cf07'
  ],
  'darwin-x64': [
    'darwin_x64',
    '41c44ae8ad1d6eef57d4526ad0fd67d8129eee9a856f55c2b3b9395fd3d9ec0f'
  ],
  'darwin-arm64': [
    'darwin_arm64',
    'b90f13bb8c90ab72083d9b0c842e39dafb82c0e5c3f872f407366b7a58909013'
  ]
};

const root = path.join(__dirname, '..');
const run = (command, args, options = {}) =>
  spawnSync(command, args, {
    cwd: process.cwd(),
    encoding: 'utf8',
    ...options
  });
const works = (binary) => run(binary, ['version']).status === 0;

// Resolves with the gitleaks to run, or throws with why there is none
function findGitleaks() {
  if (process.env.GITLEAKS_PATH) {
    if (works(process.env.GITLEAKS_PATH)) return process.env.GITLEAKS_PATH;
    throw new Error(
      `GITLEAKS_PATH (${process.env.GITLEAKS_PATH}) does not run`
    );
  }

  if (works('gitleaks')) return 'gitleaks';

  const directory = path.join(
    root,
    'node_modules',
    '.cache',
    `gitleaks-${VERSION}`
  );
  const binary = path.join(directory, 'gitleaks');
  if (works(binary)) return binary;

  const build = BUILDS[`${process.platform}-${process.arch}`];
  if (!build)
    throw new Error(
      `no gitleaks build is listed for ${process.platform} ${process.arch}; install gitleaks ${VERSION} yourself`
    );
  const [name, sha256] = build;
  const archive = path.join(
    os.tmpdir(),
    `gitleaks-${VERSION}-${process.pid}.tar.gz`
  );
  try {
    const download = run('curl', [
      '-sSfL',
      '--retry',
      '3',
      '-o',
      archive,
      `https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}/gitleaks_${VERSION}_${name}.tar.gz`
    ]);
    if (download.status !== 0)
      throw new Error(
        `gitleaks ${VERSION} could not be downloaded: ${
          (download.stderr || '').trim() ||
          download.error?.message ||
          'curl failed'
        }`
      );
    const actual = crypto
      .createHash('sha256')
      .update(fs.readFileSync(archive))
      .digest('hex');
    if (actual !== sha256)
      throw new Error(
        `the gitleaks ${VERSION} download has checksum ${actual}, not ${sha256}`
      );
    fs.mkdirSync(directory, { recursive: true });
    const unpack = run('tar', ['-xzf', archive, '-C', directory, 'gitleaks']);
    if (unpack.status !== 0 || !works(binary))
      throw new Error(
        `the gitleaks ${VERSION} download could not be unpacked: ${(
          unpack.stderr || ''
        ).trim()}`
      );
    return binary;
  } finally {
    fs.rmSync(archive, { force: true });
  }
}

function main() {
  // (a copy of the code without its history, as in a container build)
  if (run('git', ['rev-parse', '--git-dir']).status !== 0) {
    console.warn('Secret scan skipped: this is not a git repository.');
    return 0;
  }

  let gitleaks;
  try {
    gitleaks = findGitleaks();
  } catch (err) {
    if (process.env.CI) {
      console.error(`Secret scan failed: ${err.message}`);
      return 1;
    }

    console.warn(`Secret scan SKIPPED, CI will still run it: ${err.message}`);
    return 0;
  }

  // What was pushed, and nothing else: with no --log-opts gitleaks reads
  // `git log --all`, every branch of the repository, so a release's tag
  // failed for a test fixture on a branch that was never merged.
  //
  // A pull request: its own commits. Otherwise every commit since the
  // release before it (from HEAD^, as a release's own tag is on HEAD). Not
  // since the commit before a push: that commit is gone after a force-push,
  // and a run cancelled by the next push left its commits unscanned.
  // (no release before it: all of its history)
  const since =
    process.env.PR_BASE ||
    run('git', [
      'describe',
      '--tags',
      '--abbrev=0',
      '--match',
      'v*',
      'HEAD^'
    ]).stdout.trim();
  // A checkout without its history (the test jobs of CI fetch one commit)
  // has no release to start from, and git shows its one commit as adding
  // every file: each example value that is passed over by its fingerprint
  // would be reported again. The `secret-scan` job of CI has the history
  // and scans it.
  const shallow =
    !since &&
    run('git', ['rev-parse', '--is-shallow-repository']).stdout.trim() ===
      'true';
  if (shallow)
    console.warn(
      'Secret scan: this checkout has no history, so only what is not committed is scanned.'
    );
  const scans = [
    ...(shallow
      ? []
      : [
          [
            'detect',
            '--log-opts',
            `--full-history ${since ? `${since}..` : ''}HEAD`
          ]
        ]),
    // What is not committed yet: changed and not staged, and staged
    ['protect'],
    ['protect', '--staged']
  ];
  let status = 0;
  for (const scan of scans) {
    const result = run(
      gitleaks,
      [...scan, '--source', '.', '--verbose', '--no-banner'],
      { stdio: 'inherit' }
    );
    if (result.status !== 0) status = 1;
  }

  if (status !== 0)
    console.error(
      'Secret scan failed. Remove the secret (and change it, if it was real). A value that is not a secret is written so that it does not look like one, or listed in .gitleaksignore by its fingerprint.'
    );
  return status;
}

process.exitCode = main();
