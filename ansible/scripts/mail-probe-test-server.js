/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// A mailbox for test-mail-probe.sh: an SMTP server that takes a message from
// the probe's account and an IMAP server that shows it in the INBOX, both on
// localhost without TLS.  Files in the directory given switch faults on:
//   imap-down       IMAP refuses the sign-in
//   smtp-down       SMTP refuses the message
//   drop            SMTP accepts the message and it never reaches the INBOX
//   spam            the message is delivered to the spam folder
// mailbox.json there lists the subjects in each folder.
//
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const process = require('node:process');

const { SMTPServer } = require('smtp-server');

const [dir, user, pass] = process.argv.slice(2);
const has = (name) => fs.existsSync(path.join(dir, name));
// (each message: { uid, raw, deleted }; one that was there before the probe,
//  which the probe must leave alone)
let nextUid = 100;
const inbox = [
  { uid: nextUid++, raw: "Subject: a message that is not the probe's\r\n\r\n" }
];
const spam = [];

// the subjects in each folder, for the test to read
function dump() {
  const subjects = (folder) =>
    folder.map((m) => /^Subject: (.*)$/m.exec(m.raw)[1].trim());
  fs.writeFileSync(
    path.join(dir, 'mailbox.json'),
    JSON.stringify({ inbox: subjects(inbox), spam: subjects(spam) })
  );
}

function search(folder, args, byUid) {
  const text = (/SUBJECT "([^"]+)"/.exec(args) || [])[1];
  return folder
    .map((m, i) =>
      /^Subject: (.*)$/m.exec(m.raw)[1].includes(text)
        ? ` ${byUid ? m.uid : i + 1}`
        : ''
    )
    .join('');
}

const smtp = new SMTPServer({
  authOptional: false,
  disabledCommands: ['STARTTLS'],
  onAuth(auth, session, fn) {
    if (auth.username !== user || auth.password !== pass)
      return fn(new Error('Invalid login'));
    fn(null, { user });
  },
  onData(stream, session, fn) {
    let raw = '';
    stream.on('data', (chunk) => {
      raw += chunk;
    });
    stream.on('end', () => {
      if (has('smtp-down')) {
        const err = new Error('Try again later');
        err.responseCode = 421;
        return fn(err);
      }

      // (`spam`: delivered, to the spam folder)
      if (!has('drop'))
        (has('spam') ? spam : inbox).push({ uid: nextUid++, raw });
      dump();
      fn();
    });
  }
});

const imap = net.createServer((socket) => {
  let authed = false;
  let folder = inbox;
  let buffer = '';
  socket.write('* OK ready\r\n');
  socket.on('error', () => {});
  socket.on('data', (data) => {
    buffer += data;
    let index;
    while ((index = buffer.indexOf('\r\n')) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const [tag, command, ...rest] = line.split(' ');
      const args = rest.join(' ');
      switch ((command || '').toUpperCase()) {
        case 'CAPABILITY': {
          socket.write(`* CAPABILITY IMAP4rev1\r\n${tag} OK done\r\n`);
          break;
        }

        case 'LOGIN': {
          // (atoms or quoted strings, in which \" and \\ are escaped)
          const words = [];
          for (const [, quoted, atom] of args.matchAll(
            /"((?:[^"\\]|\\.)*)"|(\S+)/g
          ))
            words.push(atom ?? quoted.replace(/\\(.)/g, '$1'));
          authed = !has('imap-down') && words[0] === user && words[1] === pass;
          socket.write(
            authed
              ? `${tag} OK signed in\r\n`
              : `${tag} NO [TEMPFAIL] failed\r\n`
          );
          break;
        }

        case 'SELECT': {
          folder = /spam/i.test(args) ? spam : inbox;
          socket.write(
            authed
              ? `* ${folder.length} EXISTS\r\n${tag} OK [READ-WRITE] SELECT completed\r\n`
              : `${tag} NO [TEMPFAIL] SELECT completed\r\n`
          );
          break;
        }

        // (SEARCH answers message numbers, UID SEARCH uids)
        case 'SEARCH': {
          socket.write(
            `* SEARCH${search(folder, args, false)}\r\n${tag} OK done\r\n`
          );
          break;
        }

        case 'UID': {
          if (/^search /i.test(args)) {
            socket.write(
              `* SEARCH${search(folder, args, true)}\r\n${tag} OK done\r\n`
            );
            break;
          }

          const store = /^store ([\d,]+) \+flags\.silent \(\\deleted\)$/i.exec(
            args
          );
          if (!store) {
            socket.write(`${tag} BAD not understood\r\n`);
            break;
          }

          const uids = new Set(store[1].split(',').map(Number));
          for (const message of folder)
            if (uids.has(message.uid)) message.deleted = true;
          socket.write(`${tag} OK done\r\n`);
          break;
        }

        case 'EXPUNGE': {
          for (let i = folder.length - 1; i >= 0; i--)
            if (folder[i].deleted) folder.splice(i, 1);
          dump();
          socket.write(`${tag} OK done\r\n`);
          break;
        }

        case 'LOGOUT': {
          socket.write(`* BYE\r\n${tag} OK done\r\n`);
          socket.end();
          break;
        }

        default: {
          socket.write(`${tag} OK done\r\n`);
        }
      }
    }
  });
});

smtp.listen(0, '127.0.0.1', () => {
  imap.listen(0, '127.0.0.1', () => {
    fs.writeFileSync(
      path.join(dir, 'ports'),
      `${imap.address().port} ${smtp.server.address().port}\n`
    );
  });
});
