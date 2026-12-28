/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// Runs the support AI jobs against a server that answers as our API does: a
// list has no contents, and `in_reply_to` and `references` (one string) only
// when it is asked for with `lightweight=true`.
//

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const process = require('node:process');

const { listen } = require('async-listen');
const ms = require('ms');
const test = require('ava');

const ROOT = path.join(__dirname, '..', '..');
const SUPPORT = 'support@example.com';

// the only modules the jobs use that need Ollama or the vector store
const PRELOAD = `
const path = require('node:path');
const root = ${JSON.stringify(ROOT)};
require(path.join(root, 'config', 'env'));
const config = require(path.join(root, 'config'));
config.forwardEmailApiBase = process.env.TEST_API_BASE;
config.forwardEmailAliasUsername = ${JSON.stringify(SUPPORT)};
config.forwardEmailAliasPassword = 'password';
config.inboxZero = false;
function stub(name, exports) {
  const file = path.join(root, 'helpers', 'customer-support-ai', name + '.js');
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
stub('ollama-client', { checkHealth: async () => true });
stub('vector-store', class { async initialize() {} async count() { return 1; } });
stub('message-analyzer', {
  analyze: async (m) => ({ messageId: m.id, subject: m.subject, content: '' })
});
stub('response-generator', {
  generateWithFallback: async () => ({ response: 'Hello', fallback: true })
});
stub('rag-retrieval', {
  retrieveContext: async () => ({ text: '', ranked: [] }),
  retrieveHistoricalContext: async () => ({ text: '' }),
  getSourceUrl() {}
});
`;

function message(id, folder, { inReplyTo, references, text = 'Hi', ...rest }) {
  const headers = [
    `Message-ID: <${id}@example.com>`,
    `From: ${rest.from || 'customer@example.com'}`,
    `To: ${rest.to || SUPPORT}`,
    'Subject: Question'
  ];
  if (inReplyTo) headers.push(`In-Reply-To: ${inReplyTo}`);
  if (references) headers.push(`References: ${references}`);
  return {
    id,
    folder_path: folder,
    header_message_id: `<${id}@example.com>`,
    subject: 'Question',
    labels: [],
    internal_date: rest.date || new Date().toISOString(),
    threading: { in_reply_to: inReplyTo, references },
    raw: `${headers.join('\r\n')}\r\n\r\n${text.replace(/\n/g, '\r\n')}\r\n`
  };
}

// a server with these messages, that records the drafts created on it
async function setup(t, messages, { failing = [] } = {}) {
  const drafts = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      drafts.push(JSON.parse(body));
      return json(200, { id: `created-${drafts.length}` });
    }

    if (url.pathname === '/v1/folders')
      return json(200, [
        { name: 'INBOX', path: 'INBOX' },
        { name: 'Sent Mail', path: 'Sent Mail', special_use: '\\Sent' }
      ]);

    if (url.pathname === '/v1/messages') {
      const { searchParams } = url;
      const limit = Math.min(Number(searchParams.get('limit')) || 25, 100);
      const page = Number(searchParams.get('page')) || 1;
      const since = searchParams.get('since');
      return json(
        200,
        messages
          .filter(
            (m) =>
              m.folder_path === searchParams.get('folder') &&
              (!since || m.internal_date >= since)
          )
          .slice((page - 1) * limit, page * limit)
          .map(({ raw, threading, ...m }) =>
            searchParams.get('lightweight') === 'true'
              ? { ...m, ...threading }
              : m
          )
      );
    }

    const id = url.pathname.split('/').pop();
    if (failing.includes(id)) return json(503, {});
    const found = messages.find((m) => m.id === id);
    if (!found) return json(404, {});
    const { threading, ...m } = found;
    return json(200, m);
  });
  const origin = await listen(server, { host: '127.0.0.1', port: 0 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'support-ai-'));
  t.teardown(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, 'preload.js'), PRELOAD);

  const run = (args) =>
    new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        ['--require', path.join(dir, 'preload.js'), ...args],
        {
          cwd: ROOT,
          env: {
            ...process.env,
            NODE_ENV: 'test',
            TEST_API_BASE: origin.origin,
            SUPPORT_ARCHIVE_OUTPUT_DIR: dir
          },
          timeout: ms('2m'),
          killSignal: 'SIGKILL'
        },
        (err, stdout) => {
          if (err) reject(err);
          else resolve(stdout);
        }
      );
    });

  return {
    dir,
    drafts,
    run,
    runJob: (name) =>
      run([path.join(ROOT, 'jobs', 'customer-support-ai', `${name}.js`)])
  };
}

test('a message that already has a draft is not drafted a reply again', async (t) => {
  const { drafts, runJob } = await setup(t, [
    message('new', 'INBOX', {
      inReplyTo: '<ours@example.com>',
      references: '<first@example.com> <ours@example.com>'
    }),
    message('replied', 'INBOX', {}),
    message('referenced', 'INBOX', {}),
    message('draft-1', 'Drafts', { inReplyTo: '<replied@example.com>' }),
    message('draft-2', 'Drafts', {
      inReplyTo: '<other@example.com>',
      references: '<other@example.com> <referenced@example.com>'
    })
  ]);
  await runJob('process-inbox');

  t.is(drafts.length, 1);
  // (the draft answers the message, not the one that message answered)
  t.is(drafts[0].inReplyTo, '<new@example.com>');
  t.is(
    drafts[0].references,
    '<first@example.com> <ours@example.com> <new@example.com>'
  );
});

test('what became of a draft is read from Drafts and the sent folder', async (t) => {
  const quoted = '\n\nOn Mon, someone wrote:\n> Hi';
  const sent = (id, original, text, extra = {}) =>
    message(id, 'Sent Mail', {
      from: SUPPORT,
      to: 'customer@example.com',
      inReplyTo: `<${original}@example.com>`,
      references: `<${original}@example.com>`,
      text: text + quoted,
      ...extra
    });
  const { dir, runJob } = await setup(
    t,
    [
      message('kept', 'Drafts', { from: SUPPORT }),
      // (a later reply in the thread, listed first)
      sent('later', 'follow-up', 'Something else', {
        references: '<a@example.com> <follow-up@example.com>'
      }),
      sent('sent-a', 'a', 'The answer'),
      sent('sent-b', 'b', 'Another answer')
    ],
    { failing: ['unreachable'] }
  );
  fs.writeFileSync(
    path.join(dir, 'draft-log.jsonl'),
    [
      ['kept', 'k'],
      ['as-is', 'a'],
      ['changed', 'b'],
      ['deleted', 'c'],
      ['unreachable', 'd']
    ]
      .map(([draftId, original]) =>
        JSON.stringify({
          draftId,
          originalMessageId: `<${original}@example.com>`,
          generatedText: 'The answer'
        })
      )
      .join('\n')
  );
  await runJob('track-draft-outcomes');

  const outcomes = JSON.parse(
    fs.readFileSync(path.join(dir, 'draft-outcomes.json'), 'utf8')
  );
  t.is(outcomes.kept.status, 'pending');
  t.is(outcomes['as-is'].status, 'sent_as_is');
  t.is(outcomes.changed.status, 'edited');
  t.is(outcomes.changed.sentText, 'Another answer');
  t.is(outcomes.deleted.status, 'discarded');
  // (a server error is not taken for a deleted draft)
  t.is(outcomes.unreachable, undefined);
});

test('a history scan reads past the first page, up to its limit and since its date', async (t) => {
  const messages = Array.from({ length: 250 }, (_, i) =>
    message(`m${i}`, 'INBOX', {
      date: i < 125 ? '2026-06-01T00:00:00.000Z' : '2026-01-01T00:00:00.000Z'
    })
  );
  const { run } = await setup(t, messages);
  const stdout = await run([
    '-e',
    `
const Scanner = require('./helpers/customer-support-ai/email-scanner.js');
(async () => {
  const scanner = new Scanner({});
  const since = new Date('2026-03-01');
  const recent = await scanner.scanFolder('INBOX', { limit: 1000, since });
  const limited = await scanner.scanFolder('INBOX', { limit: 110 });
  console.log('RESULT ' + JSON.stringify([recent.length, limited.length]));
  process.exit(0);
})();
`
  ]);
  t.deepEqual(JSON.parse(stdout.match(/RESULT (.*)/)[1]), [125, 110]);
});
