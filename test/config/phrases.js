/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const test = require('ava');
const { JSDOM } = require('jsdom');

const phrases = require('#config/phrases');

// (elements that need no closing tag)
const VOID = new Set(['br', 'hr', 'img', 'input']);

test('phrases with HTML close the tags they open', (t) => {
  for (const [key, phrase] of Object.entries(phrases)) {
    if (typeof phrase !== 'string' || !/<[!/a-z]/i.test(phrase)) continue;

    const open = [];
    for (const [, slash, name] of phrase.matchAll(
      /<(\/?)([a-z][a-z\d]*)\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi
    )) {
      if (VOID.has(name)) continue;
      if (slash) t.is(open.pop(), name, `${key}: </${name}>`);
      else open.push(name);
    }

    t.deepEqual(open, [], `${key}`);

    // ("<!" starts a comment, which hides the text after it)
    const { document, NodeFilter } = new JSDOM(phrase).window;
    t.is(
      document.createTreeWalker(document, NodeFilter.SHOW_COMMENT).nextNode(),
      null,
      `${key}: comment`
    );
  }
});
