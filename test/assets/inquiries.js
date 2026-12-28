/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// Bulk replies in Admin > Inquiries: a search, sort or page change replaces
// the table and the reply dialog in it, and the dialog moves to the body as
// it opens (see `show.bs.modal` in core.js).
//

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const test = require('ava');
const { JSDOM } = require('jsdom');

const source = fs.readFileSync(
  path.join(__dirname, '../../assets/js/inquiries.js'),
  'utf8'
);

const table = (message) => `
  <input type="checkbox" value="1" data-email="a@example.com" checked>
  <input type="checkbox" value="2" data-email="b@example.com" checked>
  <button id="bulk-reply-button"></button>
  <div id="bulk-reply-modal" class="modal">
    <div id="modal-reply-to-email-list"></div>
    <textarea id="textarea-bulk-reply-message">${message}</textarea>
    <button id="submit-bulk-reply"></button>
  </div>`;

test('a bulk reply is sent once after the table was replaced', (t) => {
  const { window } = new JSDOM(
    `<main><div id="table-inquiries">${table('first')}</div></main>`,
    { url: 'https://example.com/en/admin/inquiries' }
  );
  // (of two with the same id a browser gives the first on the page, and jsdom
  // the first that was added)
  const { document } = window;
  document.getElementById = (id) => document.querySelector(`#${id}`);
  const $ = require('jquery')(window);
  $.fn.modal = function () {
    return this.appendTo('body');
  };

  const requests = [];
  class Spinner {
    show() {}
    hide() {}
  }
  vm.runInNewContext(source, {
    window,
    console,
    location: { reload() {} },
    require(id) {
      if (id === 'jquery') return $;
      if (id === 'sweetalert2/dist/sweetalert2.js') return { fire() {} };
      if (id === '@ladjs/assets') return { spinner: Spinner };
      if (id === './send-request')
        return async (body, url) => {
          requests.push({ body: JSON.parse(JSON.stringify(body)), url });
          return {};
        };

      throw new Error(`Unexpected module: ${id}`);
    }
  });

  // (opened once, so its dialog stays in the body)
  $('#bulk-reply-button').trigger('click');
  $('#table-inquiries').html(table('second'));
  $('#bulk-reply-button').trigger('click');
  $('body > .modal').last().find('#submit-bulk-reply').trigger('click');

  t.deepEqual(requests, [
    {
      body: { ids: ['1', '2'], message: 'second' },
      url: '/en/admin/inquiries/bulk'
    }
  ]);
});
