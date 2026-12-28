/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The time to inbox check sends its test messages itself, and through our
// SMTP server when that fails: they have to get there, not only be built.
//

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const process = require('node:process');

const getStream = require('get-stream');
const ms = require('ms');
const pEvent = require('p-event');
const test = require('ava');
const { SMTPServer } = require('smtp-server');

const ROOT = path.join(__dirname, '..', '..');

// everything the job uses but the way it sends a message
const PRELOAD = `
const path = require('node:path');
const Module = require('node:module');
const root = ${JSON.stringify(ROOT)};
require(path.join(root, 'config', 'env'));
require(path.join(root, 'config')).imapConfigurations = [
  {
    name: 'Example',
    forwarder: 'forward@example.com',
    config: { auth: { user: 'direct@example.com' } }
  }
];
function stub(file, exports) {
  const id = path.join(root, file);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
class Redis {
  async get() {}
  async set() {}
  async del() {}
}
const quiet = async () => {};
stub('config/mongoose.js', {});
stub('helpers/setup-mongoose.js', quiet);
stub('helpers/logger.js', { info: quiet, error: quiet, fatal: quiet });
stub('helpers/create-tangerine.js', () => ({}));
stub('helpers/create-mta-sts-cache.js', () => ({}));
stub('helpers/send-email.js', async () => {
  throw new Error('Connection refused');
});
stub('helpers/get-message.js', async () => ({ received: new Date() }));
class TTI {
  static findOne() {
    return { sort: () => ({ lean: async () => null }) };
  }

  async save() {
    process.exit(0);
  }
}
stub('app/models/tti.js', TTI);
const load = Module._load;
Module._load = function (id, ...args) {
  if (id === '@ladjs/redis') return Redis;
  if (id === 'mailauth/lib/dkim/sign')
    return { dkimSign: async () => ({ errors: [], signatures: '' }) };
  if (id === 'imapflow')
    return {
      ImapFlow: class {
        usable = true;
        async connect() {}
        async mailboxOpen() {}
        async messageDelete() {}
      }
    };
  return load.call(this, id, ...args);
};
`;

test('a message that cannot be sent directly goes through our SMTP server', async (t) => {
  t.timeout(ms('3m'));
  const received = [];
  const server = new SMTPServer({
    authOptional: true,
    hideSTARTTLS: true,
    allowInsecureAuth: true,
    onAuth(auth, session, fn) {
      fn(null, { user: auth.username });
    },
    onData(stream, session, fn) {
      getStream(stream).then((raw) => {
        received.push({ to: session.envelope.rcptTo[0].address, raw });
        fn();
      }, fn);
    }
  });
  server.listen(0, '127.0.0.1');
  await pEvent(server.server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tti-'));
  t.teardown(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const preload = path.join(dir, 'preload.js');
  fs.writeFileSync(preload, PRELOAD);

  await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['--require', preload, path.join(ROOT, 'jobs', 'tti.js')],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          NODE_ENV: 'test',
          SMTP_TRANSPORT_HOST: '127.0.0.1',
          SMTP_TRANSPORT_PORT: String(server.server.address().port),
          SMTP_TRANSPORT_SECURE: 'false',
          SMTP_TRANSPORT_USER: 'user',
          SMTP_TRANSPORT_PASS: 'password'
        },
        timeout: ms('2m'),
        killSignal: 'SIGKILL'
      },
      (err, stdout, stderr) => {
        if (err) {
          err.message += `\n${stderr}`;
          reject(err);
          return;
        }

        resolve();
      }
    );
  });

  t.deepEqual(received.map(({ to }) => to).sort(), [
    'direct@example.com',
    'forward@example.com'
  ]);
  for (const { to, raw } of received) t.true(raw.includes(`To: ${to}`));
});
