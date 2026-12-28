import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import { mock, test } from 'node:test';

import { runPreflight } from '../src/preflight.ts';
import { APP_UID, fixPermissions } from '../src/tls.ts';

// (the files that the build embeds as text)
register(
  `data:text/javascript,${encodeURIComponent(`
import fs from 'node:fs';
export async function load(url, context, nextLoad) {
  if (!/\\.(yml|example)$/.test(url)) return nextLoad(url, context);
  const source = 'export default ' + JSON.stringify(fs.readFileSync(new URL(url), 'utf8'));
  return { format: 'module', shortCircuit: true, source };
}`)}`
);

function onLinux(uid: number, dir: string): () => void {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  const getuid = mock.method(process, 'getuid', () => uid);
  return () => {
    Object.defineProperty(process, 'platform', platform);
    getuid.mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  };
}

test('on Linux the app gets the .env file, the certificate and the mailboxes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'selfhost-'));
  t.after(onLinux(0, dir));
  fs.mkdirSync(path.join(dir, 'ssl'));
  fs.writeFileSync(path.join(dir, '.env'), '');
  fs.writeFileSync(path.join(dir, 'ssl', 'dkim.key'), '');
  const owners: Record<string, number> = {};
  t.mock.method(fs, 'chownSync', (p: string, uid: number) => {
    owners[path.relative(dir, p)] = uid;
  });

  fixPermissions(dir);
  assert.deepEqual(owners, {
    '.env': APP_UID,
    ssl: APP_UID,
    [path.join('ssl', 'dkim.key')]: APP_UID,
    [path.join('data', 'mailboxes')]: APP_UID
  });
});

test('up gives the app the .env file of an install that has it as root', async (t) => {
  const { up } = await import('../src/commands.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'selfhost-'));
  t.after(onLinux(0, dir));
  fs.mkdirSync(path.join(dir, 'ssl'));
  fs.writeFileSync(path.join(dir, '.env'), '', { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'forwardemail.json'), '{}');
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'docker'), `#!/bin/sh\necho "$*" >"${dir}/docker-call"\n`, { mode: 0o755 });
  const { PATH } = process.env;
  process.env.PATH = `${path.join(dir, 'bin')}${path.delimiter}${PATH}`;
  t.after(() => {
    process.env.PATH = PATH;
  });
  // (before docker is called)
  const chowned: string[] = [];
  t.mock.method(fs, 'chownSync', (p: string, uid: number) => {
    assert.equal(uid, APP_UID);
    assert.equal(fs.existsSync(path.join(dir, 'docker-call')), false);
    chowned.push(path.relative(dir, p));
  });

  await up({ dir });
  assert.ok(chowned.includes('.env'));
  assert.match(fs.readFileSync(path.join(dir, 'docker-call'), 'utf8'), /up -d --wait/);
});

test('the checks fail on Linux without root', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'selfhost-'));
  t.after(onLinux(1000, dir));
  // (no docker and no network)
  const { PATH } = process.env;
  process.env.PATH = '';
  t.after(() => {
    process.env.PATH = PATH;
  });
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('offline');
  });
  t.mock.method(net, 'connect', () => {
    const socket = new net.Socket();
    setImmediate(() => socket.destroy(new Error('offline')));
    return socket;
  });

  const checks = await runPreflight({ dir, ports: [] });
  assert.equal(checks.find((c) => c.name === 'User')?.status, 'fail');
});
