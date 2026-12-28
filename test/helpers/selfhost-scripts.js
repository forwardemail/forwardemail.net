/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// Runs `self-hosting/setup.sh` and the backup scripts in a temporary
// directory: every system path in the copy that runs is moved below it, and
// every command that would change the host is a stub that logs its arguments.
//

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const process = require('node:process');

const test = require('ava');

const SELF_HOSTING = path.join(__dirname, '..', '..', 'self-hosting');

const STUBS = {
  // (`ROOT_DIR` is `/$(whoami)/forwardemail.net`)
  // eslint-disable-next-line no-template-curly-in-string
  whoami: 'echo "${T#/}/root"',
  lsb_release: 'echo bookworm',
  dpkg: 'echo amd64',
  date: `if [ "$1" = '+%Y-%m-%d_%H-%M' ]; then echo 2026-01-02_00-00; else exec /bin/date "$@"; fi`,
  // clones a checkout with the files that setup needs
  git: `mkdir -p "$3/self-hosting"
printf 'HELPER_ENCRYPTION_KEY=\\nAUTH_BASIC_PASSWORD=\\n' >"$3/.env.defaults"`,
  openssl: `if [ "$1" = genrsa ]; then
  while [ "$1" != -out ]; do shift; done
  echo "key $RANDOM$RANDOM" >"$2"
else
  echo "$RANDOM$RANDOM"
fi`,
  certbot: `mkdir -p "$T/etc/letsencrypt/live/example.com"
for f in privkey fullchain chain; do echo new >"$T/etc/letsencrypt/live/example.com/$f.pem"; done`,
  docker: `case "$*" in
*'info persistence'*) echo rdb_bgsave_in_progress:0 ;;
*mongodump*) mkdir -p "$SELF/mongo-backups/$(basename "$5")" ;;
'cp redis:'*) [ "$SELF/redis-data/dump.rdb" -ef "$3" ] || /bin/cp "$SELF/redis-data/dump.rdb" "$3" ;;
esac`,
  // (reads its answer, or the pipe that has it can fail)
  ufw: '[ "$1" != enable ] || cat >/dev/null',
  // serves $T/s3/<bucket>/<key>
  aws: `case "$1 $2" in
's3api list-objects-v2')
  cd "$T/s3/$4"
  [ "$5" = --prefix ] && prefix=$6
  ls -t "$prefix"* | head -1 | sed "s|^|$prefix|;s|^$prefix$prefix|$prefix|"
  ;;
's3 cp')
  case "$*" in
  *--recursive*) cp "$T/s3/\${3#s3://}"*.sqlite "$4" ;;
  *' s3://'*' s3://'*) exit 1 ;;
  *'cp s3://'*) cp "$T/s3/\${3#s3://}" "$4" ;;
  esac
  ;;
esac`
};

for (const name of [
  'apt-get',
  'chown',
  'curl',
  'docker-compose',
  'install',
  'ln',
  'snap',
  'systemctl'
])
  STUBS[name] = 'exit 0';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'selfhost-'));
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }));
  const self = path.join(dir, 'root', 'forwardemail.net', 'self-hosting');

  const write = (file, content, mode) => {
    const p = path.resolve(dir, file);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, { mode });
  };

  const stub = (name, folder = 'bin') =>
    write(
      `${folder}/${name}`,
      `#!/bin/bash\necho "${name} $*" >>"$T/calls"\n${STUBS[name]}\n`,
      0o755
    );
  for (const name of Object.keys(STUBS)) stub(name);

  write('calls', '');
  write('etc/os-release', 'ID=debian\nVERSION_ID=12\n');
  write('etc/resolv.conf', '');
  for (const folder of ['etc/apt/keyrings', 'etc/apt/sources.list.d', 'tmp'])
    fs.mkdirSync(path.join(dir, folder), { recursive: true });
  // (the script makes it readable, and the `curl` and `install` are stubs)
  write('etc/apt/keyrings/docker.asc', '');

  // runs a script from `/`, with the choice made on the terminal and the
  // answers to its questions on stdin
  const run = (script, { choice = '', input = '\n', env = {} } = {}) => {
    write('tty-in', `${choice}\n`);
    const source = fs
      .readFileSync(path.join(SELF_HOSTING, script), 'utf8')
      .replace(/(?<![\w./}-])\/(etc|root|tmp|snap)(?=\/)/g, `${dir}/$1`)
      .replace(/<\/dev\/tty/g, `<${dir}/tty-in`)
      .replace(/>\/dev\/tty/g, `>${dir}/tty-out`)
      .replace('"$EUID"', '0');
    write('script.sh', source);
    return new Promise((resolve) => {
      const child = execFile(
        '/bin/bash',
        [path.join(dir, 'script.sh')],
        {
          cwd: '/',
          env: {
            HOME: path.join(dir, 'root'),
            PATH: `${dir}/bin:/usr/bin:/bin`,
            T: dir,
            SELF: self,
            ...env
          }
        },
        (err, stdout, stderr) =>
          resolve({ code: err ? err.code : 0, output: stdout + stderr })
      );
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    });
  };

  return {
    dir,
    self,
    write,
    stub,
    run,
    read: (file) => fs.readFileSync(path.join(self, file), 'utf8'),
    calls: () => fs.readFileSync(path.join(dir, 'calls'), 'utf8')
  };
}

// (the scripts are for Linux)
const testLinux = process.platform === 'linux' ? test : test.skip;

const RESTORE_ENV = [
  'AWS_ACCESS_KEY_ID=synthetic-id',
  'AWS_SECRET_ACCESS_KEY=synthetic-secret',
  'DOMAIN=example.com',
  ''
].join('\n');

// what a restore needs: /root/.env and the buckets
async function setupRestore(t) {
  const host = setup(t);
  // (as private as people keep it)
  host.write('root/.env', RESTORE_ENV, 0o600);
  host.write(
    's3/forwardemail-selfhosted/redis-backups/redis-2026.rdb',
    'redis'
  );
  host.write('dump/mongo-backup-2026/a.bson', 'mongo');
  const tgz = 's3/forwardemail-selfhosted/mongo-backups/mongo-backup-2026.tgz';
  host.write(tgz, '');
  await new Promise((resolve, reject) => {
    execFile(
      'tar',
      [
        '-czf',
        path.join(host.dir, tgz),
        '-C',
        path.join(host.dir, 'dump'),
        'mongo-backup-2026'
      ],
      (err) => (err ? reject(err) : resolve())
    );
  });
  host.write('s3/production-sqlite-storage/one.sqlite', 'one');
  host.write('s3/production-sqlite-storage/two.sqlite', 'two');
  return host;
}

testLinux(
  'restore works on a new host with only /root/.env and restores every mailbox',
  async (t) => {
    const host = await setupRestore(t);

    const { code, output } = await host.run('setup.sh', { choice: '5' });
    t.is(code, 0, output);
    t.is(host.read('redis-data/dump.rdb'), 'redis');
    t.is(host.read('mongo-backups/mongo-backup-2026/a.bson'), 'mongo');
    t.is(host.read('sqlite-data/one.sqlite'), 'one');
    t.is(host.read('sqlite-data/two.sqlite'), 'two');
    t.regex(output, /new DKIM key was generated/);
    const calls = host.calls();
    t.regex(calls, /certbot .*-d \*\.example\.com -d example\.com/);
    // the app's user can read the settings, and nobody else
    t.regex(calls, /^chown -R 999:999 .*\/self-hosting\/\.env /m);
    // eslint-disable-next-line no-bitwise
    t.is(fs.statSync(path.join(host.self, '.env')).mode & 0o777, 0o600);
    // the app starts after the database is restored
    t.regex(
      calls,
      /docker-compose \S+ \S+ up -d mongodb redis\n(?:.*\n)*docker exec -i mongodb mongorestore --drop --dir \/backups\/mongo-backup-2026\ndocker-compose \S+ \S+ up -d\n$/
    );
  }
);

testLinux(
  'restore does not start the app when the database is not restored',
  async (t) => {
    const host = await setupRestore(t);
    host.write(
      'bin/docker',
      '#!/bin/bash\necho "docker $*" >>"$T/calls"\n[[ "$*" != *mongorestore* ]]\n',
      0o755
    );

    const { code } = await host.run('setup.sh', { choice: '5' });
    t.is(code, 1);
    t.regex(host.calls(), /mongorestore/);
    t.notRegex(host.calls(), /^docker-compose .* up -d$/m);
  }
);

testLinux('restore waits until MongoDB answers', async (t) => {
  const host = await setupRestore(t);
  host.write(
    'bin/docker',
    `#!/bin/bash
echo "docker $*" >>"$T/calls"
if [[ "$*" == *mongosh* ]]; then [ "$(grep -c mongosh "$T/calls")" -ge 3 ]; fi
`,
    0o755
  );
  host.write('bin/sleep', '#!/bin/bash\n', 0o755);

  const { code, output } = await host.run('setup.sh', { choice: '5' });
  t.is(code, 0, output);
  t.is(host.calls().match(/mongosh/g).length, 3);
});

testLinux('restore keeps the DKIM key of an existing install', async (t) => {
  const host = await setupRestore(t);
  host.write(path.join(host.self, 'ssl/dkim.key'), 'published');

  const { code, output } = await host.run('setup.sh', { choice: '5' });
  t.is(code, 0, output);
  t.is(host.read('ssl/dkim.key'), 'published');
  t.notRegex(output, /new DKIM key/);
});

testLinux(
  'restore without a DOMAIN stops before it touches the certificates',
  async (t) => {
    const host = setup(t);
    host.write('root/.env', RESTORE_ENV.replace('DOMAIN=example.com\n', ''));
    host.write('etc/letsencrypt/live/other.example/privkey.pem', 'other');

    const { code, output } = await host.run('setup.sh', { choice: '5' });
    t.is(code, 1);
    t.regex(output, /key is missing in .*: DOMAIN/);
    t.true(
      fs.existsSync(
        path.join(host.dir, 'etc/letsencrypt/live/other.example/privkey.pem')
      )
    );
    t.notRegex(host.calls(), /certbot certonly/);
  }
);

testLinux(
  'initial setup keeps the keys of an existing install unless told to replace them',
  async (t) => {
    const host = setup(t);
    const first = await host.run('setup.sh', {
      choice: '1',
      input: '\n\n\n',
      env: { DOMAIN: 'example.com' }
    });
    t.is(first.code, 0, first.output);
    const env = host.read('.env');
    const dkim = host.read('ssl/dkim.key');
    t.regex(env, /^HELPER_ENCRYPTION_KEY=\d+$/m);

    const second = await host.run('setup.sh', {
      choice: '1',
      input: '\n\n\n',
      env: { DOMAIN: 'example.com' }
    });
    t.is(second.code, 1);
    t.is(host.read('.env'), env);
    t.is(host.read('ssl/dkim.key'), dkim);

    const third = await host.run('setup.sh', {
      choice: '1',
      input: '\nyes\n\n\n',
      env: { DOMAIN: 'example.com' }
    });
    t.is(third.code, 0, third.output);
    t.not(host.read('.env'), env);
    const copy = fs
      .readdirSync(host.self)
      .find((name) => name.startsWith('.env.backup-'));
    t.is(host.read(copy), env);
    // eslint-disable-next-line no-bitwise
    t.is(fs.statSync(path.join(host.self, copy)).mode & 0o777, 0o600);
    const dkimCopy = fs
      .readdirSync(path.join(host.self, 'ssl'))
      .find((name) => name.startsWith('dkim.key.backup-'));
    t.is(host.read(`ssl/${dkimCopy}`), dkim);
  }
);

testLinux('renewing certificates restarts the services', async (t) => {
  const host = setup(t);
  host.write(path.join(host.self, '.env'), RESTORE_ENV);
  host.write(path.join(host.self, 'ssl/fullchain.pem'), 'old');

  const { code, output } = await host.run('setup.sh', {
    choice: '4',
    env: { DOMAIN: 'example.com' }
  });
  t.is(code, 0, output);
  t.is(host.read('ssl/fullchain.pem'), 'new\n');
  t.regex(host.calls(), /docker-compose -f \S+ restart\n$/);
});

for (const name of ['mongo', 'redis']) {
  testLinux(
    `the ${name} backup is uploaded when only /snap/bin has aws, and keeps dump.rdb`,
    async (t) => {
      const host = setup(t);
      host.write(path.join(host.self, 'redis-data/dump.rdb'), 'redis');
      host.write(path.join(host.self, 'mongo-backups/.keep'), '');
      fs.rmSync(path.join(host.dir, 'bin/aws'));
      host.stub('aws', 'snap/bin');

      const { code, output } = await host.run(`scripts/backup-${name}.sh`);
      t.is(code, 0, output);
      t.regex(
        host.calls(),
        new RegExp(
          `aws s3 cp \\S+/${name}-backups/\\S+ s3://forwardemail-selfhosted/${name}-backups/`
        )
      );
      t.is(host.read('redis-data/dump.rdb'), 'redis');
    }
  );
}
