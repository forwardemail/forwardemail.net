/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const splitLines = require('split-lines');

const asctime = require('#helpers/asctime');

const WHITESPACE = new Set([' ', '\t', '\n', '\v', '\f', '\r']);

//
// One message of an mbox file, in the "mboxrd" form most mail programs read
// <https://www.loc.gov/preservation/digital/formats/fdd/fdd000385.shtml>.
//
// A message starts at a line beginning with "From ", so such a line inside a
// message gets a ">" in front (and one more for each it already has, so that
// reading it back gives the original). Without it a line in the body of a
// received email started a message of its own, with headers the sender
// wrote, in the mailbox the backup was imported into.
//
const FROM_LINE = /^>*From /;

//
// (`trim()` would also remove a 0xA0 at either end, which is part of a
// character in the bytes of a message, e.g. the last one of "à" in UTF-8)
//
function trimWhitespace(content) {
  let start = 0;
  let end = content.length;
  while (start < end && WHITESPACE.has(content[start])) start++;
  while (end > start && WHITESPACE.has(content[end - 1])) end--;
  return content.slice(start, end);
}

// (`content` holds one character per byte, see 'binary' in helpers/worker.js)
function formatMboxMessage(sender, date, content) {
  const lines = splitLines(trimWhitespace(content)).map((line) =>
    FROM_LINE.test(line) ? `>${line}` : line
  );
  return `From ${sender} ${asctime(date)}\n${lines.join('\n')}\n\n`;
}

module.exports = formatMboxMessage;
