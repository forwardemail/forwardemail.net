/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The secret scan of `npm test` and of CI (scripts/secret-scan.js), run on
// repositories made for the test
//

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const process = require('node:process');
const { spawnSync } = require('node:child_process');

const test = require('ava');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'secret-scan.js');

// What the scan takes for a token of GitHub. Put together here: written out,
// it would be found in this file by the scan of this repository.
const SECRET = `ghp_${'R4nd0mT0k3nV4lu3'.repeat(3).slice(0, 36)}`;

function repository(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-scan-'));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const env = { ...process.env };
  // (as on a developer's machine, where a scan that cannot run is skipped)
  delete env.CI;
  delete env.PR_BASE;
  const git = (...args) => {
    const result = spawnSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'tag.gpgsign=false',
        ...args
      ],
      { cwd: directory, encoding: 'utf8' }
    );
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };

  const write = (name, content) =>
    fs.writeFileSync(path.join(directory, name), content);
  const commit = (message) => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };

  const scan = (extra = {}) => {
    const result = spawnSync(process.execPath, [SCRIPT], {
      cwd: directory,
      encoding: 'utf8',
      env: { ...env, ...extra }
    });
    return { status: result.status, output: result.stdout + result.stderr };
  };

  git('init', '-q');
  write('README.md', 'Nothing secret here.\n');
  commit('first');
  return { git, write, commit, scan };
}

// The scan needs gitleaks, which it downloads once. Without a network it is
// skipped (and says so), and so are these tests.
function available(t, result) {
  if (!result.output.includes('Secret scan SKIPPED')) return true;
  t.is(result.status, 0);
  t.log('gitleaks could not be had: not tested');
  return false;
}

test('passes a repository without secrets', (t) => {
  const { scan } = repository(t);
  const result = scan();
  if (!available(t, result)) return;
  t.is(result.status, 0);
});

test('finds a secret before it is committed, staged or not', (t) => {
  const { git, write, scan } = repository(t);
  if (!available(t, scan())) return;
  write('README.md', `token = "${SECRET}"\n`);
  let result = scan();
  t.is(result.status, 1);
  t.true(result.output.includes('README.md'));

  git('add', '-A');
  result = scan();
  t.is(result.status, 1);
});

test('finds a secret in a commit since the last release, also once it is removed again', (t) => {
  const { git, write, commit, scan } = repository(t);
  if (!available(t, scan())) return;
  git('tag', 'v1.0.0');
  write('config.txt', `token = "${SECRET}"\n`);
  const sha = commit('adds a token');
  write('config.txt', 'token = ""\n');
  commit('removes it');
  const result = scan();
  t.is(result.status, 1);
  t.true(result.output.includes(sha));

  // Listed by its fingerprint as not a secret, it is passed over
  const fingerprint = /Fingerprint:\s+(\S+)/.exec(result.output)[1];
  write('.gitleaksignore', `${fingerprint}\n`);
  commit('says it is not a secret');
  t.is(scan().status, 0);
});

test('leaves the commits of earlier releases alone', (t) => {
  const { git, write, commit, scan } = repository(t);
  if (!available(t, scan())) return;
  write('config.txt', `token = "${SECRET}"\n`);
  commit('adds a token');
  write('config.txt', 'token = ""\n');
  commit('removes it');
  git('tag', 'v1.0.0');
  write('README.md', 'Still nothing secret here.\n');
  commit('next');
  t.is(scan().status, 0);

  // A pull request is scanned from its base instead
  const base = git('rev-list', '--max-parents=0', 'HEAD');
  t.is(scan({ PR_BASE: base }).status, 1);
});

test('fails in CI where it cannot run, and is skipped elsewhere', (t) => {
  const { scan } = repository(t);
  // (no gitleaks at this path, which is used before any other)
  const missing = { GITLEAKS_PATH: path.join(os.tmpdir(), 'no-gitleaks-here') };
  t.is(scan({ ...missing, CI: 'true' }).status, 1);
  const skipped = scan(missing);
  t.is(skipped.status, 0);
  t.true(skipped.output.includes('Secret scan SKIPPED'));
});
