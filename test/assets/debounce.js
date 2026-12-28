/*
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const test = require('ava');
const { JSDOM } = require('jsdom');

const debounce = require('../../assets/js/debounce');

test.serial(
  'a debounced event handler gets its element as `this`',
  async (t) => {
    const dom = new JSDOM('<input name="domain" value="www.example.com">');
    global.window = dom.window;
    t.teardown(() => {
      delete global.window;
    });
    const input = dom.window.document.querySelector('input');
    const calls = [];
    const handler = debounce(function (event) {
      calls.push([this, event.type]);
    }, 20);
    input.addEventListener('change', handler);
    input.dispatchEvent(new dom.window.Event('change'));
    input.dispatchEvent(new dom.window.Event('change'));
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
    // (once, for the last of them)
    t.is(calls.length, 1);
    t.is(calls[0][0], input);
    t.is(calls[0][1], 'change');
  }
);
