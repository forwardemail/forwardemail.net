/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The handlers of assets/js/core.js, run in a page of jsdom with requests
// and dialogs replaced
//

const fs = require('node:fs');
const path = require('node:path');
const { setTimeout } = require('node:timers/promises');

const test = require('ava');
const { JSDOM } = require('jsdom');
const createJquery = require('jquery');

const DIR = path.join(__dirname, '../../assets/js');

// a module the handlers here do not use: anything can be read, called or
// constructed on it
const noop = new Proxy(function () {}, {
  get: (_target, key) => (key === Symbol.toPrimitive ? () => '' : noop),
  apply: () => noop,
  construct: () => noop
});

// `respond(url, body)` gives the response to a request
async function loadPage(t, html, respond) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
    url: 'https://forwardemail.net/en/my-account',
    runScripts: 'outside-only'
  });
  const { window } = dom;
  t.teardown(() => window.close());
  const $ = createJquery(window);
  // (plugins of bootstrap)
  for (const name of ['tooltip', 'popover', 'modal', 'collapse', 'dropdown'])
    $.fn[name] = Object.assign(
      function () {
        return this;
      },
      { Constructor: class {} }
    );

  const dialogs = [];
  const opened = [];
  Object.assign(window, {
    LOCALE: 'en',
    _types: { error: 'Error' },
    PublicKeyCredential: class {},
    matchMedia: () => ({ matches: true, addEventListener() {} }),
    // (a browser that blocks the tab gives the same answer, null)
    open(url) {
      opened.push(url);
      return null;
    }
  });

  const superagent = {
    post(url) {
      const request = {
        set: () => request,
        ok: () => request,
        timeout: () => request,
        retry: () => request,
        send: async (body) => respond(url, body)
      };
      return request;
    },
    get: () => noop
  };

  function load(file) {
    const module = { exports: {} };
    window.eval(`(function (require, module, exports) {${fs.readFileSync(
      path.join(DIR, `${file}.js`),
      'utf8'
    )}
    })`)(
      (id) => {
        if (id === 'jquery') return $;
        if (id === 'superagent') return superagent;
        if (id === './send-request') return load('send-request');
        if (id === 'base64url') return require('base64url');
        if (id.startsWith('sweetalert2'))
          return {
            mixin: () => noop,
            async fire(...args) {
              dialogs.push(args);
              return {};
            }
          };
        return noop;
      },
      module,
      module.exports
    );
    return module.exports;
  }

  load('core');
  // (the page is still loading at this point)
  await new Promise((resolve) => {
    window.addEventListener('load', resolve);
  });
  return { window, $, dialogs, opened };
}

async function waitFor(fn) {
  for (let i = 0; i < 100; i++) {
    if (fn()) return;
    await setTimeout(20);
  }

  throw new Error('Timed out');
}

const TEXT = {
  title: 'Configuración',
  opened: 'Abierta',
  link: 'Continuar',
  verify: 'Pulse <strong>Verificar</strong>',
  close: 'Cerrar',
  error: 'Se produjo un error'
};

async function setupForm(t, response) {
  const page = await loadPage(
    t,
    '<form class="domain-connect-form" action="/en/domain-connect" method="POST"><input name="domain" value="example.com"><button type="submit">1-Click Setup</button></form>',
    () => response
  );
  page.$('form').attr('data-text', JSON.stringify(TEXT));
  page.$('form').trigger('submit');
  return page;
}

test('1-Click Setup links to the page of the provider in case its tab was blocked', async (t) => {
  const applyUrl = 'https://dns.example.com/apply?domain=example.com&a="b"';
  const { $, dialogs, opened } = await setupForm(t, {
    ok: true,
    body: { applyUrl }
  });
  await waitFor(() => dialogs.length > 0);
  t.deepEqual(opened, [applyUrl]);

  const [{ title, html, confirmButtonText }] = dialogs[0];
  t.is(title, TEXT.title);
  t.is(confirmButtonText, TEXT.close);
  const $html = $(html);
  t.is($html.find('a').attr('href'), applyUrl);
  t.is($html.find('a').attr('target'), '_blank');
  t.is($html.find('a').attr('rel'), 'noopener noreferrer');
  t.is($html.text(), 'AbiertaContinuarPulse Verificar');
});

test('1-Click Setup says why it failed in the language of the page', async (t) => {
  for (const response of [
    { ok: false, body: {} },
    { ok: true, body: { applyUrl: 'javascript:alert(1)' } } // eslint-disable-line no-script-url
  ]) {
    const { dialogs, opened } = await setupForm(t, response);
    await waitFor(() => dialogs.length > 0);
    t.is(dialogs[0][1], TEXT.error);
    t.is(opened.length, 0);
  }
});

test('a failed passkey sign-in shows the message of the server', async (t) => {
  const failure = {
    ok: false,
    statusText: 'Unauthorized',
    text: '{"message":"Invalid WebAuthn key."}',
    body: { message: 'Invalid WebAuthn key.' }
  };
  for (const failing of ['/auth/webauthn/challenge', '/auth/webauthn/ok']) {
    const { window, $, dialogs } = await loadPage(
      t,
      '<button class="btn-webauthn-login">Sign in</button>',
      (url) =>
        url === failing ? failure : { ok: true, body: { challenge: 'abcd' } }
    );
    Object.defineProperty(window.navigator, 'credentials', {
      value: {
        get: async () => ({
          id: 'id',
          response: {
            clientDataJSON: 'a',
            authenticatorData: 'b',
            signature: 'c'
          }
        })
      }
    });
    window.console.error = () => {};
    $('.btn-webauthn-login').trigger('click');
    await waitFor(() => dialogs.length > 0);
    t.is(dialogs[0][1], 'Invalid WebAuthn key.', `${failing}`);
  }
});
