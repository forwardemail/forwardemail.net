/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const $ = require('jquery');
const Clipboard = require('clipboard');
const Lazyload = require('lazyload');
const Popper = require('popper.js');
const Swal = require('sweetalert2/dist/sweetalert2.js');
const URLParse = require('url-parse');
const base64url = require('base64url');
const lazyframe = require('lazyframe');
const superagent = require('superagent');
const { generateSlug } = require('random-word-slugs');
const { spinner: Spinner } = require('@ladjs/assets');

// <https://gist.github.com/miguelmota/5b06ae5698877322d0ca?permalink_comment_id=3611597#gistcomment-3611597>
// <https://stackoverflow.com/a/31394257>
function toArrayBuffer(buffer) {
  return buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + buffer.byteLength
  );
}

//
// YouTube embeds (lazyframe)
//
// The site sends `Referrer-Policy: same-origin`, and YouTube refuses to play
// an embed requested without a Referer ("Video player configuration error,
// Error 153"). lazyframe builds the iframe with its src already set and
// inserts it before calling onAppend, so setting referrerpolicy there was too
// late: the player request had already gone out without a Referer. onAppend
// now swaps in a clone carrying the attributes, and the clone's request is
// the one that loads.
//
// lazyframe also puts `autoplay=1` in front of the query from data-src, and
// every data-src carries `?autoplay=0` (templates and the translated FAQ
// markdown), so the player got `?autoplay=1&autoplay=0` and needed a second
// click. The autoplay parameter is removed from data-src before init (and
// `rel=0` keeps related videos to the same channel).
//
const YOUTUBE_ALLOW =
  'accelerometer; autoplay; clipboard-write; encrypted-media; fullscreen; gyroscope; picture-in-picture';

function prepareLazyframes(elements) {
  for (const element of elements) {
    const { src } = element.dataset;
    if (!src) continue;
    let next = src.replace(/([?&])autoplay=[^&]*&?/, '$1').replace(/[?&]$/, '');
    // keep a query: lazyframe appends `&${query}`, which is `&null` without one
    if (!next.includes('?')) next += '?rel=0';
    element.dataset.src = next;
  }

  return elements;
}

const LAZYFRAME_OPTIONS = {
  autoplay: true,
  initinview: false,
  onAppend(iframe) {
    // lazyframe calls onAppend on every click of the container, so a frame
    // that was already swapped must not be swapped (and reloaded) again
    if (!iframe || iframe.dataset.referrerFixed) return;
    const frame = iframe.cloneNode(false);
    frame.dataset.referrerFixed = 'true';
    frame.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    frame.setAttribute('allow', YOUTUBE_ALLOW);
    frame.setAttribute('allowfullscreen', '');
    iframe.replaceWith(frame);
  }
};

// Read a design token (CSS custom property) from the TTI section, which
// defines the dark surface values, falling back to a fixed color.
function getCssToken(name, fallback) {
  const element = document.querySelector('#tti') || document.documentElement;
  const value = getComputedStyle(element).getPropertyValue(name).trim();
  return value || fallback;
}

function getRandomHexColor() {
  // Generate a random integer between 0 and 16777215 (which is 0xFFFFFF in decimal).
  // This represents all possible 24-bit RGB colors.
  const randomNum = Math.floor(Math.random() * 16777215);

  // Convert the integer to a hexadecimal string.
  // toString(16) converts a number to a hexadecimal string.
  let hexColor = randomNum.toString(16);

  // Pad the hexadecimal string with leading zeros if necessary
  // to ensure it is always 6 characters long.
  while (hexColor.length < 6) {
    hexColor = '0' + hexColor;
  }

  // Prepend '#' to form a valid CSS hex color code.
  return '#' + hexColor;
}

// load jQuery and Bootstrap
// <https://stackoverflow.com/a/34340392>
// <https://github.com/FezVrasta/popper.js/issues/287#issuecomment-321887784>
window.$ = $;
window.jQuery = $;

// required for bootstrap (we could use the bundle but this is cleaner)
window.Popper = Popper;

require('bootstrap');
require('bootstrap-dropdown-hover')(window, $);

const {
  ajaxForm,
  // changeHashOnScroll,
  clipboard,
  confirmPrompt,
  customFileInput,
  flash,
  handleFormOnPopstate,
  handleHashChange,
  handleHashOnLoad,
  modalAnchor,
  // resizeNavbarPadding,
  returnTo,
  jumpTo
} = require('@ladjs/assets');

const debounce = require('./debounce');
const { initApiTokens } = require('./api-token');
const logger = require('./logger');
const sendRequest = require('./send-request');
const {
  createAjaxFormWithTurnstile,
  isTurnstileRenderable
} = require('./turnstile');

//
// Handle explicit Cloudflare Turnstile (Advanced Example with Bootstrap/Modals/Responsive Support)
// <https://github.com/forwardemail/forwardemail.net>
// <https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/#explicitly-render-the-turnstile-widget>
//
function handleExplicitTurnstile() {
  let widgetId = $(this).data('widgetId');
  if (widgetId) return;

  const isModal = $(this).parents('.modal:first').length > 0;

  widgetId = window.turnstile.render(this, {
    sitekey: window.TURNSTILE_SITE_KEY,
    tabindex: isModal ? -1 : 0,
    action: isModal ? 'modal' : 'page',
    language:
      typeof window.LOCALE === 'string' &&
      [
        'ar',
        'de',
        'en',
        'es',
        'fa',
        'fr',
        'id',
        'it',
        'ja',
        'ko',
        'nl',
        'pl',
        'pt',
        'ru',
        'tr',
        'zh'
      ].includes(window.LOCALE)
        ? window.LOCALE
        : 'auto',
    'error-callback': (err) => console.error(err)
  });

  if (widgetId) {
    $(this).data('widgetId', widgetId);
    return;
  }

  console.error(new Error('[Cloudflare Turnstile] widgetId missing'));
  Swal.fire(window._types.error, window.TURNSTILE_RENDER_ERROR, 'error');
}

// Allow ?return_to=/some/path
returnTo();

// Handle hashes when page loads
// <http://stackoverflow.com/a/29853395>
handleHashOnLoad();

// Handle hash change when user clicks on links
$('body').on('click.handleHashChange', "a[href^='#']", handleHashChange);

// an alternative approach for performance is to use IntersectionObserver API
window.onloadTurnstileCallback = function () {
  $('.cf-explicit-turnstile')
    .filter(function () {
      // render if not inside a modal, or inside a modal that's open or opening
      return isTurnstileRenderable($, this);
    })
    .each(handleExplicitTurnstile);
  $('body').on('show.bs.modal', '.modal', function () {
    $(this).find('.cf-explicit-turnstile').each(handleExplicitTurnstile);
  });
};

//
// Sections below the fold on the homepage are rendered as they near the
// viewport (content-visibility in _fe-home.scss), with an estimated height
// until then. A jump to a #fragment is placed using those estimates, so on
// the first one render everything and jump again to the real position
// (_meta.pug does the same for a page opened at a #fragment).
//
window.addEventListener('hashchange', () => {
  const html = document.documentElement;
  if (html.classList.contains('fe-render-all')) return;
  let target;
  try {
    target = document.querySelector(
      `#${CSS.escape(decodeURIComponent(location.hash.slice(1)))}`
    );
  } catch (err) {
    // a malformed escape in the hash
    logger.debug(err);
  }

  if (!target) return;
  html.classList.add('fe-render-all');
  target.scrollIntoView();
});

// In-page links are scrolled by the jump-to handler without a hashchange, so
// render everything first (capture runs before its delegated handler)
document.addEventListener(
  'click',
  (event) => {
    const link =
      event.target && typeof event.target.closest === 'function'
        ? event.target.closest('a[href^="#"]')
        : null;
    if (link && link.getAttribute('href').length > 1)
      document.documentElement.classList.add('fe-render-all');
  },
  true
);

// The jump-to handler scrolls to a link's target without following the
// link, so the skip link (layout.pug) moves focus into the page itself
$('body').on('click.skipLink', '.fe-skip-link', () => {
  // (past the account sidebar, on the pages that have one)
  const main =
    document.querySelector('#acct-main') ||
    document.querySelector('#main-content');
  if (main) main.focus({ preventScroll: true });
});

// The account sidebar of an account with many domains lists, ahead of the
// others, the domains viewed last in this browser (_account-sidebar.pug).
// Only names of the account's own domains, which the page lists, are shown.
$(() => {
  const recent = document.querySelector('#acct-recent');
  if (!recent) return;
  const key = `fe:recent-domains:${recent.dataset.user}`;
  let visits = {};
  try {
    visits = JSON.parse(window.localStorage.getItem(key)) || {};
  } catch (err) {
    // (storage is off in this browser: nothing is remembered)
    logger.debug(err);
  }

  if (typeof visits !== 'object' || Array.isArray(visits)) visits = {};
  const byLastVisit = (a, b) => visits[b] - visits[a];

  // remember the domain of this page (and the 20 viewed last)
  const active = document.querySelector('.acct-sidebar a.acct-domain.active');
  if (active && active.dataset.name) {
    visits[active.dataset.name] = Date.now();
    const kept = {};
    for (const name of Object.keys(visits)
      .filter((name) => typeof visits[name] === 'number')
      .sort(byLastVisit)
      .slice(0, 20))
      kept[name] = visits[name];
    visits = kept;
    try {
      window.localStorage.setItem(key, JSON.stringify(visits));
    } catch (err) {
      // (storage is off in this browser: nothing is remembered)
      logger.debug(err);
    }
  }

  const statuses = new Map();
  const homes = new Map();
  for (const option of document.querySelectorAll('#acct-find-list option')) {
    statuses.set(option.value, option.dataset.status);
    // (its setup for an admin, its mailboxes for a member)
    if (option.dataset.href) homes.set(option.value, option.dataset.href);
  }

  const listed = new Set(
    [...document.querySelectorAll('.acct-sidebar a.acct-domain')].map(
      (a) => a.dataset.name
    )
  );
  const dots = {
    ready: 'acct-dot acct-dot--ready',
    setup: 'acct-dot acct-dot--setup',
    global: 'acct-dot acct-dot--global'
  };
  const names = Object.keys(visits)
    .filter(
      (name) =>
        typeof visits[name] === 'number' &&
        statuses.has(name) &&
        !listed.has(name)
    )
    .sort(byLastVisit)
    .slice(0, 5);
  if (names.length === 0) return;
  for (const name of names) {
    const link = document.createElement('a');
    link.className = 'acct-link acct-domain';
    link.href =
      homes.get(name) || `${recent.dataset.base}/${encodeURIComponent(name)}`;
    const dot = document.createElement('span');
    dot.className = dots[statuses.get(name)] || dots.ready;
    dot.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'acct-link-label notranslate';
    label.textContent = name;
    link.append(dot, label);
    recent.append(link);
  }

  recent.classList.remove('d-none');
});

// Signing out forgets the domains viewed last in this browser (their names
// would stay behind for whoever uses it next).
$('body').on('click.forgetRecentDomains', 'a[href$="/logout"]', () => {
  try {
    for (const key of Object.keys(window.localStorage))
      if (key.startsWith('fe:recent-domains:'))
        window.localStorage.removeItem(key);
  } catch (err) {
    // (storage is off in this browser: nothing was remembered)
    logger.debug(err);
  }
});

// Share dialog (see assets/js/share.js)
require('./share');

// The navbar's menus and the sign in, sign up and search dialogs, put in
// place on the first interaction (see assets/js/deferred.js). What the page
// sets up on load for the rest of the page is set up for them here: their
// tooltips, and the passkey button where the browser supports passkeys.
const stampDeferred = require('./deferred');

$(document).on('fe:deferred', (ev) => {
  const $added = $(ev.originalEvent.detail.elements);
  $added
    .find('[data-toggle="tooltip"]')
    .tooltip({ boundary: 'window', container: 'body' });
  $added.find('[data-toggle="popover"]').popover();
  if (window.PublicKeyCredential)
    $added.find('#webauthn-container').removeClass('d-none');
});

window.addEventListener(
  'load',
  () => {
    // <https://stackoverflow.com/a/52855084>
    if (!window.matchMedia('(any-pointer: coarse)').matches) {
      // if any input is a touch then don't use dropdown hover
      // (the plugin binds each menu once, here, so the menus that ship in a
      // <template> join the page first, see assets/js/deferred.js)
      stampDeferred();
      $.fn.bootstrapDropdownHover({
        clickBehavior: 'default',
        hideTimeout: 350
      });
    }

    const spinner = new Spinner($);

    const $body = $('body');

    // Resize navbar padding on load, window resize, and navbar collapse/show
    // $(window).on('load', () => {
    //  resizeNavbarPadding($);
    // });

    // highlight.js
    // const hljs = require('highlight.js');
    // hljs.initHighlightingOnLoad();

    // flash and toast messaging with sweetalert2
    flash();

    // $(window).on('resize.resizeNavbarPadding', () => {
    //   resizeNavbarPadding($);
    // });
    // $('.navbar-collapse').on('hidden.bs.collapse shown.bs.collapse', () => {
    //   resizeNavbarPadding($);
    // });

    // Add calc to min-vh-100
    const $navbarFixedTop = $('.navbar.fixed-top');
    if ($navbarFixedTop.length > 0) {
      $('.min-vh-100').css(
        'min-height',
        `calc(100vh - ${$navbarFixedTop.outerHeight()}px) !important;`
      );
    } else {
      $('.min-vh-100').css('min-height: 100vh !important;');
    }

    // Some pages have a navbar fixed to bottom (e.g. Step 1, Step 2), and the
    // page needs room for it. The floating chat button in the layout is also
    // `.fixed-bottom` but covers no content, so it is not counted (it gave
    // every page a strip of body background below the footer, and made pages
    // with a real bar count two and get no room at all). A bar hidden at this
    // width (e.g. `d-lg-none`) needs no room either.
    const $navbarFixedBottom = $('.fixed-bottom')
      .not('.btn')
      .filter(':visible');
    if ($navbarFixedBottom.length === 1)
      $('body').css('padding-bottom', $navbarFixedBottom.outerHeight());

    // <https://stackoverflow.com/questions/10636667/bootstrap-modal-appearing-under-background/15780841#comment62524384_15780841>
    $body.on('show.bs.modal', function (ev) {
      let { target } = ev;
      if (!target && ev.relatedTarget)
        target = $(ev.relatedTarget).data('target');
      if (!target) return;
      // if the target is not in `<main>` or `<body>` then move it
      const $el = $(target);
      if ($el.length === 0) return;
      if ($el.parent().is('body') || $el.parent().is('main')) return;
      $el.appendTo('body');
    });

    // Re-render dates with user's local time
    // TODO: use <time> https://github.com/github/relative-time-element
    function renderDayjs() {
      $('.dayjs').each(function () {
        const data = $(this).data();
        if (!data.time) {
          console.error(new Error('Dayjs missing time'));
          return;
        }

        // eslint-disable-next-line prefer-object-spread
        const options = Object.assign(
          { dateStyle: 'short', timeStyle: 'short' },
          data
        );

        if (data.dateStyle === false) delete options.dateStyle;

        if (data.timeStyle === false) delete options.timeStyle;

        $(this).text(
          new Intl.DateTimeFormat(window.LOCALE, options).format(
            new Date(data.time)
          )
        );
      });
    }

    renderDayjs();

    // Handle modals on anchor tags with data-target specified (preserve href)
    // (delegated: the sign in and sign up dialogs link to each other, and
    // join the page later, see assets/js/deferred.js)
    $body.on('click.modalAnchor', 'a[data-toggle="modal-anchor"]', modalAnchor);

    //
    // NOTE: we completely disabled this since it's kind of buggy and may be
    //       unwanted by the user for their URL to be changing
    //
    // Adjust the hash of the page as you scroll down
    // (e.g. if you scroll past a section "Section A" to "Section B"
    // then the URL bar will update to #section-b
    // if (!navigator || !navigator.userAgentData || !navigator.userAgentData.mobile)
    //   $(window).on('scroll.changeHashOnScroll', debounce(changeHashOnScroll, 1000));

    // Render tooltips at the document root. This keeps the positioned overlay
    // outside table cells and other hover targets, preventing show and hide
    // oscillation without changing tooltip, dropdown, or stretched-link UX.
    $('[data-toggle="tooltip"]').tooltip({
      boundary: 'window',
      container: 'body'
    });
    $('[data-toggle="popover"]').popover();

    // Handle custom file inputs
    //
    // Example usage:
    //
    // <label class="d-block">
    //   <input required="required" data-toggle="custom-file" data-target="#company-logo" type="file" name="company_logo" accept="image/*" class="custom-file-input">
    //   <span id="company-logo" class="custom-file-control custom-file-name" data-btn="{{ t('Select File') }}" data-content="{{ t('Upload company logo...') }}"></span>
    // </label>
    $body.on(
      'change.customFileInput',
      'input[type="file"][data-toggle="custom-file"]',
      customFileInput
    );

    // Handle clipboard copy event
    clipboard();

    // Show and Copy for the masked API token (fetched only when used)
    initApiTokens({
      onError(err) {
        Swal.fire(window._types.error, err.message, 'error');
      },
      onCopied(button) {
        const $button = $(button);
        $button
          .tooltip('dispose')
          .tooltip({ title: 'Copied!', placement: 'bottom' })
          .tooltip('show');
        setTimeout(() => $button.tooltip('dispose'), 1500);
      }
    });

    // Toggle generated password visibility (show/hide)
    $body.on(
      'click.revealPassword',
      '[data-toggle="reveal-password"]',
      function () {
        const $btn = $(this);
        const $container = $btn.closest('div');
        const $mask = $container.find('.generated-password-mask');
        const $text = $container.find('.generated-password-text');
        const isHidden = $text.hasClass('d-none');
        if (isHidden) {
          $text.removeClass('d-none');
          $mask.addClass('d-none');
          $btn
            .attr('title', 'Hide password')
            .find('i')
            .removeClass('fa-eye')
            .addClass('fa-eye-slash');
        } else {
          $text.addClass('d-none');
          $mask.removeClass('d-none');
          $btn
            .attr('title', 'Show password')
            .find('i')
            .removeClass('fa-eye-slash')
            .addClass('fa-eye');
        }
      }
    );

    // Bind confirm prompt event for clicks and form submissions
    $body.on(
      'submit.confirmPrompt',
      'form.confirm-prompt, form[data-toggle="confirm-prompt"]',
      confirmPrompt
    );
    $body.on(
      'click.confirmPrompt',
      'a.confirm-prompt, button.confirm-prompt, input.confirm-prompt',
      confirmPrompt
    );

    // Bind ajax form submission and handle Stripe tokens in forms
    const ajaxFormWithTurnstile = createAjaxFormWithTurnstile($, ajaxForm);
    $body.on('submit.ajaxForm', 'form.ajax-form', ajaxFormWithTurnstile);
    // Bind ajax link submission
    $body.on('click', 'a.ajax-form', ajaxFormWithTurnstile);

    // Domain Connect 1-Click Setup: open apply URL in new tab, show verify modal
    $body.on('submit', 'form.domain-connect-form', async function (ev) {
      ev.preventDefault();
      const $form = $(this);
      const $btn = $form.find('button[type="submit"]');
      $btn.prop('disabled', true).addClass('disabled');
      const spinner = new Spinner($);
      spinner.show();
      try {
        const body = {};
        for (const field of $form.serializeArray()) {
          body[field.name] = field.value;
        }

        const response = await superagent
          .post($form.attr('action'))
          .set('Accept', 'application/json')
          .set('Content-Type', 'application/json')
          .set('X-Requested-With', 'XMLHttpRequest')
          .ok(() => true)
          .send(body);
        spinner.hide();
        if (!response.ok || !response.body || !response.body.applyUrl) {
          const msg =
            (response.body && response.body.message) ||
            'An error occurred. Please try again.';
          Swal.fire(window._types.error, msg, 'error');
          return;
        }

        // Open the provider's apply page in a new tab (an https page, which
        // gets no handle on this one: it could send it somewhere else)
        if (!/^https:\/\//i.test(response.body.applyUrl))
          throw new Error('An error occurred. Please try again.');
        window.open(response.body.applyUrl, '_blank', 'noopener');
        // Show a modal telling the user to verify after applying DNS changes
        await Swal.fire({
          title: 'DNS Setup In Progress',
          html:
            'A new tab has been opened to apply your DNS records.' +
            '<br><br>' +
            'Once you have confirmed the DNS changes on that page, ' +
            'close this dialog and click the green ' +
            '<strong>Verify</strong> button on this page.',
          icon: 'info',
          confirmButtonText: 'Close',
          allowOutsideClick: false
        });
        // from the list of domains, continue on the page of the domain,
        // which has the Verify button
        const next = $form.attr('data-next-url');
        // (a path of this site only, as the browser reads it: it drops tabs
        // and newlines, so "/\t/host" would lead to another site)
        if (
          typeof next === 'string' &&
          /^\/[^/\\]/.test(next) &&
          new URL(next, window.location.origin).origin ===
            window.location.origin
        )
          window.location.href = next;
      } catch (err) {
        spinner.hide();
        Swal.fire(window._types.error, err.message, 'error');
      } finally {
        $btn.prop('disabled', false).removeClass('disabled');
      }
    });

    //
    // One-click unsubscribe (RFC 8058) from My Account > Logs: the browser
    // sends the request itself (we never do), without cookies or a referrer
    // as RFC 8058 requires, and the page may only connect to the
    // list's origin (see app/controllers/web/my-account/retrieve-log-unsubscribe.js)
    //
    $body.on('click', 'button[data-one-click-unsubscribe]', async function () {
      const $btn = $(this);
      const url = $btn.attr('data-one-click-unsubscribe');
      const $container = $btn.closest('[data-one-click-unsubscribe-container]');
      const $success = $container.find('[data-one-click-unsubscribe-success]');
      const $error = $container.find('[data-one-click-unsubscribe-error]');
      if (typeof url !== 'string' || !url.startsWith('https://')) return;
      $btn.prop('disabled', true).addClass('disabled');
      $error.addClass('d-none');
      try {
        // (an opaque response: a request that was sent resolves, and one
        // that could not be sent rejects, as does one the list redirected
        // to another origin, which it did receive)
        await window.fetch(url, {
          method: 'POST',
          mode: 'no-cors',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'List-Unsubscribe=One-Click'
        });
        $btn.addClass('d-none');
        $success.removeClass('d-none');
      } catch (err) {
        logger.error(err);
        $error.removeClass('d-none');
        $btn.prop('disabled', false).removeClass('disabled');
      }
    });

    window.addEventListener('tableAjaxFormReloaded', renderDayjs);
    window.addEventListener('tableAjaxFormReloaded', function () {
      // remove any elements that have `remove-on-table-ajax-form-reloaded`
      $('.remove-on-table-ajax-form-reloaded').remove();
      // the tooltips of the new rows (and none left open from the old ones)
      $('.tooltip').remove();
      $('[data-toggle="tooltip"]').tooltip({
        boundary: 'window',
        container: 'body'
      });
      // scroll to top of first ajax table form found
      // <https://github.com/forwardemail/forwardemail.net/issues/479>
      // const $form = $('form.table-ajax-form:first');
      // if ($form.length > 0 && $form.data('table') && $($form.data('table')))
      //   jumpTo($form.data('table'));
    });

    // handle popstate
    $(window).on('popstate', handleFormOnPopstate);

    // all <code> blocks should have a toggle tooltip and clipboard
    function errorHandler(ev) {
      ev.clearSelection();
      $(ev.trigger)
        .tooltip('dispose')
        .tooltip({
          title: 'Please manually copy to clipboard',
          html: true,
          placement: 'bottom'
        })
        .tooltip('show');
      $(ev.trigger).on('hidden.bs.tooltip', () =>
        $(ev.trigger).tooltip('dispose')
      );
    }

    function successHandler(ev) {
      ev.clearSelection();
      let $container = $(ev.trigger).parents('pre:first');
      if ($container.length === 0) $container = $(ev.trigger);
      $container
        .tooltip('dispose')
        .tooltip({
          title: 'Copied!',
          placement: 'bottom'
        })
        .tooltip('show');
      $container.on('hidden.bs.tooltip', () => {
        $container.tooltip('dispose');
      });
    }

    if (Clipboard.isSupported()) {
      // <https://github.com/zenorocha/clipboard.js/issues/860>
      // <https://github.com/zenorocha/clipboard.js/wiki/Known-Issues>
      // <https://github.com/twbs/bootstrap/issues/19850>
      $.fn.modal.Constructor.prototype._enforceFocus = function () {};
      $body.on('mouseenter', 'code', function () {
        let $container = $(this).parents('pre:first');
        if ($container.length === 0) $container = $(this);
        $container
          .css('cursor', 'copy')
          .tooltip({
            title: 'Click to copy',
            placement: 'bottom',
            trigger: 'manual'
          })
          .tooltip('show');
      });
      $body.on('mouseleave', 'code', function () {
        let $container = $(this).parents('pre:first');
        if ($container.length === 0) $container = $(this);
        $container.tooltip('dispose').css('cursor', 'copy');
      });
      const codeClipboard = new Clipboard('code', {
        text(trigger) {
          return trigger.textContent;
        },
        target(trigger) {
          return trigger.tagName === 'CODE' ? trigger : trigger.closest('code');
        }
      });
      codeClipboard.on('success', successHandler);
      codeClipboard.on('error', errorHandler);

      // Existing templates use Clipboard.js data attributes for controls such
      // as OTP recovery-key Copy. Instantiate that selector explicitly; the
      // code-block initializer above only handles <code> elements.
      const buttonClipboard = new Clipboard('[data-toggle="clipboard"]');
      buttonClipboard.on('success', successHandler);
      buttonClipboard.on('error', errorHandler);
    }

    //
    // generate random alias
    //
    // <https://en.wikipedia.org/wiki/Email_address#Local-part>
    //
    $body.on('click', '.generate-random-alias', function () {
      const target = $(this).data('target');
      if (!target) return;
      const $target = $(target);
      if ($target.lengh === 0) return;
      //
      // NOTE: previously we generated a random string
      //       however these strings were not memorable
      //
      // const string = randomstring({
      //   characters: 'abcdefghijklmnopqrstuvwxyz0123456789',
      //   length: 10
      // });
      const string = generateSlug(2, {
        format: 'kebab',
        categories: {
          noun: [
            'animals',
            'business',
            'education',
            'food',
            'health',
            'media',
            'place',
            'profession',
            'science',
            'sports',
            'technology',
            'thing',
            'time',
            'transportation'
          ]
        }
      });
      $target.val(string);
    });

    function keyup() {
      const $that = $(this);
      if ($that.val().length >= 6) {
        const $form = $that.parents('form').first();
        const $btn = $form.find('button[type="submit"]');
        if ($form.length > 0 && $btn.length > 0 && !$btn.is(':disabled'))
          $form.submit();
      }
    }

    $body.on('keyup', '.verification-form', debounce(keyup, 200));

    $body.on('shown.bs.modal', '#modal-search', function () {
      $(this).find('input[type="search"]:visible').focus();
    });

    // Handle copy invite link modal - update input with the invite-specific link
    $body.on('show.bs.modal', '#modal-copy-invite', function (ev) {
      const $button = $(ev.relatedTarget);
      const inviteLink = $button.data('invite-link');
      if (inviteLink) {
        $(this).find('#invite-link').val(inviteLink);
      }
    });

    // Change the owner of an alias: the dialog is for the alias whose button
    // opened it, with its owner selected
    $body.on('show.bs.modal', '#modal-alias-owner', function (ev) {
      const $button = $(ev.relatedTarget);
      const $modal = $(this);
      $modal.find('form').attr('action', $button.attr('data-action'));
      $modal.find('code').text($button.attr('data-alias'));
      $modal.find('select').val($button.attr('data-owner'));
    });

    //
    // any modals with embedded <iframe> we can assume need reset
    // (this also supports lazyframe lazy loaded videos)
    // <https://stackoverflow.com/a/52315492>
    //
    $body.on('shown.bs.modal', '.modal', function () {
      const $modal = $(this);
      const $lazyframe = $modal.find('.lazyframe:first');
      if ($lazyframe.length === 0) return;
      // Only this modal's frame: frames in other (closed) modals would each
      // fire a noembed.com request for a title and thumbnail nobody sees.
      lazyframe(prepareLazyframes([$lazyframe.get(0)]), LAZYFRAME_OPTIONS);
      $lazyframe.click();
    });
    $body.on('hide.bs.modal', '.modal', function () {
      const $modal = $(this);
      const $lazyframe = $modal.find('.lazyframe:first');
      if ($lazyframe.length === 0) return;
      $lazyframe.empty().removeClass('lazyframe--loaded');
      // need to completely replace element since addEventListener binded
      // (otherwise it will play multiple times)
      $lazyframe
        .get(0)
        .parentNode.replaceChild($lazyframe.clone().get(0), $lazyframe.get(0));
    });

    //
    // lazyload iframes
    // <https://github.com/vb/lazyframe>
    //
    // Frames inside modals are set up when their modal opens (see the
    // shown.bs.modal handler above). Initializing them here fired a
    // noembed.com request per hidden video on every page load (four on the
    // home page), competing with the page's own requests on mobile.
    const pageLazyframes = Array.prototype.filter.call(
      document.querySelectorAll('.lazyframe'),
      (el) => !el.closest('.modal')
    );
    if (pageLazyframes.length > 0)
      lazyframe(prepareLazyframes(pageLazyframes), LAZYFRAME_OPTIONS);

    //
    // TODO: replace this with loading lazy attribute
    // <https://web.dev/articles/efficiently-load-third-party-javascript>
    // <https://web.dev/articles/browser-level-image-lazy-loading>
    // <https://caniuse.com/loading-lazy-attr>
    //
    // lazyload
    // <https://github.com/tuupola/lazyload>
    //
    // eslint-disable-next-line no-new
    new Lazyload();
    // in case of bootstrap-table renderings
    setTimeout(() => {
      // eslint-disable-next-line no-new
      new Lazyload();
    }, 1000);

    //
    // strip protocol from input[name="domain"][type="text"]
    // inspired by `getHostname` from `spamscanner`
    // <https://github.com/spamscanner/spamscanner>
    //
    let wwwCounter = 0;
    function domainKeyup() {
      const $input = $(this);

      // trim and convert to lowercase
      let val = $input.val().trim().toLowerCase();

      // remove anything before the @ symbol in case the user entered an email
      const atSymbolIndex = val.indexOf('@');
      if (atSymbolIndex !== -1) val = val.slice(atSymbolIndex + 1);

      // parse hostname (e.g. from https:// or http:// pasted URL)
      const url = new URLParse(val, {});
      if (url.hostname) {
        val = url.hostname;
        // strip www up to 3x
        if (wwwCounter < 3 && val.startsWith('www.')) {
          val = val.replace('www.', '');
          wwwCounter++;
        }

        $input.val(val);
        return;
      }

      // strip protocol
      if (val.startsWith('http:') || val.startsWith('https:'))
        val = val
          .replace('http://', '')
          .replace('http:/', '')
          .replace('https://', '')
          .replace('https:/', '');

      // strip www up to 3x
      if (wwwCounter < 3 && val.startsWith('www.')) {
        val = val.replace('www.', '');
        wwwCounter++;
      }

      // remove everything after the slash (if there was one)
      const index = val.indexOf('/');
      if (index === -1) {
        $input.val(val);
        return;
      }

      if (index === 0) {
        $input.val(val.slice(1));
        return;
      }

      $input.val(val.slice(0, Math.max(0, index)));
    }

    $body.on(
      'keydown keydown blur change paste',
      'input[name="domain"][type="text"]',
      debounce(domainKeyup, 300)
    );

    // The account sidebar folds away in place, and the server keeps how it
    // was left for the session, so the next page is drawn that way (without
    // JavaScript the form posts and the page comes back folded)
    $body.on('submit.acctSidebarFold', 'form.acct-sidebar-fold', function (ev) {
      ev.preventDefault();
      const $form = $(this);
      const $input = $form.find('input[name="folded"]');
      const folded = $input.val() === 'true';
      $('#main-content').toggleClass('acct-shell--folded', folded);
      $input.val(folded ? 'false' : 'true');
      const $button = $form.find('button');
      const label = $button.attr(
        folded ? 'data-label-show' : 'data-label-hide'
      );
      $button
        .attr('aria-expanded', folded ? 'false' : 'true')
        .attr('aria-label', label)
        .attr('title', label);
      // (charts and tables size themselves to the room they now have)
      window.dispatchEvent(new window.Event('resize'));
      sendRequest({ folded }, $form.attr('action')).catch((err) =>
        logger.error(err)
      );
    });

    // a vanity domain only forwards mail: while one is picked in the new
    // mailbox form, its storage option is greyed out and says why
    $body.on('change.vanityStorage', '#select-alias-domain', function () {
      const $form = $(this).closest('form');
      const isVanity =
        String($(this).find('option:selected').attr('data-is-global')) ===
        'true';
      const $storage = $form.find('#input-has-imap');
      if (isVanity) $storage.prop('checked', false);
      $storage.prop('disabled', isVanity);
      $form.find('#vanity-storage-hint').toggleClass('d-none', !isVanity);
    });

    const $btnPrint = $('#btn-print');
    if ($btnPrint.length > 0)
      $body.on('keyup keydown', function (ev) {
        if (ev.keyCode === 80 && (ev.ctrlKey || ev.metaKey)) {
          $btnPrint.get(0).click();
          return false;
        }

        return true;
      });

    //
    // The bar is Ink in every state, so the scroll toggle only matters on
    // pages that open with a transparent bar over a dark fe hero. _nav.pug
    // marks those with `fe-nav--transparent`; adding `fe-nav--solid` is what
    // moves the bar to Ink glass (see _fe-nav.scss). Everywhere else the bar
    // is solid from first paint and needs no scroll handling at all.
    //
    const $nav = $('.navbar.fixed-top.fe-nav--transparent');

    function navbarScroll() {
      $nav.toggleClass(
        'fe-nav--solid',
        $(window).scrollTop() >= $nav.outerHeight() ||
          $('.navbar-collapse').hasClass('show')
      );
    }

    if ($nav.length > 0) {
      navbarScroll();
      $(window).scroll(debounce(navbarScroll, 125));
      $('#navbar-header')
        .on('shown.bs.collapse', navbarScroll)
        .on('hidden.bs.collapse', navbarScroll);
    }

    //
    // The table of contents rail (config/filters.js) scrolls on its own when
    // it is taller than the viewport. Keep the section bootstrap's scrollspy
    // marks as current inside the rail's visible part, without scrolling the
    // page (scrollIntoView would move the window as well).
    //
    $(window).on('activate.bs.scrollspy', () => {
      const rail = document.querySelector('#sidebar-scrollspy.fe-rail');
      if (!rail || rail.scrollHeight <= rail.clientHeight) return;
      const links = rail.querySelectorAll('.fe-rail__link.active');
      const link = links[links.length - 1];
      if (!link) return;
      const top =
        link.getBoundingClientRect().top -
        rail.getBoundingClientRect().top +
        rail.scrollTop;
      const bottom = top + link.offsetHeight;
      if (top < rail.scrollTop) rail.scrollTop = top;
      else if (bottom > rail.scrollTop + rail.clientHeight)
        rail.scrollTop = bottom - rail.clientHeight;
    });

    //
    // if user attempts to use CTRL+F or CMD+F then expand all collapsed sections
    // so that full text search will work on pages like the FAQ
    //
    let collapsed = false;
    $(window).keydown((ev) => {
      if ((ev.key === 'f' || ev.which === 70) && (ev.metaKey || ev.ctrlKey)) {
        const { hash } = window.location;
        $('.collapse').collapse('show');
        if (collapsed) {
          setTimeout(() => {
            jumpTo(hash);
          }, 1);
        }

        collapsed = true;
      }
    });

    //
    // if the user is logged in then update their timezone
    // (this is used for default calendar timezone creation)
    // (and way more accurate, fast, and license permissive than relying on maxmind/geoip/ip2location)
    //
    if (window.USER && window.USER.id && window.USER.email) {
      try {
        // <https://stackoverflow.com/a/34602679>
        const { timeZone } = new Intl.DateTimeFormat().resolvedOptions();
        // (once per tab for each account and time zone, not on every page)
        const timeZoneKey = `fe:timezone:${window.USER.id}`;
        let sentTimeZone;
        try {
          sentTimeZone = window.sessionStorage.getItem(timeZoneKey);
        } catch (err) {
          // (storage is off in this browser: sent on every page as before)
          logger.debug(err);
        }

        if (timeZone && sentTimeZone !== timeZone)
          superagent
            .post(`/${window.LOCALE}/my-account/timezone`)
            .set({
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest'
            })
            .timeout(1000 * 30)
            .retry(3)
            .send({ timeZone })
            .then(() => {
              try {
                window.sessionStorage.setItem(timeZoneKey, timeZone);
              } catch (err) {
                logger.debug(err);
              }
            })
            .catch((err) => console.error(err));
      } catch (err) {
        console.error(err);
      }
    }

    //
    // webauthn support
    //
    if (window.PublicKeyCredential) {
      $('#webauthn-container').removeClass('d-none');

      $body.on(
        'click.webauthnRegister',
        '.btn-webauthn-register',
        async (ev) => {
          ev.preventDefault();

          try {
            if (!window.USER || !window.USER.id || !window.USER.email)
              throw new Error(
                'You are not logged in, please refresh and try again'
              );

            // (a new passkey signs in without the password or two-factor, so
            // adding one asks for the current password first)
            const $button = $(ev.currentTarget);
            let password;
            if ($button.data('password-required')) {
              // (translated button labels, see app/views/layout.pug)
              const swalDefaults = window._swalDefaults || {};
              const result = await Swal.fire({
                confirmButtonText: swalDefaults.confirmButtonText || 'OK',
                cancelButtonText: swalDefaults.cancelButtonText || 'Cancel',
                reverseButtons: Boolean(swalDefaults.reverseButtons),
                title: $button.data('password-label'),
                input: 'password',
                inputAttributes: { autocomplete: 'current-password' },
                showCancelButton: true
              });
              if (!result.value) return;
              password = result.value;
            }

            spinner.show();

            // (checking the password also gives the challenge: one request
            // between the click and the browser prompt, as without it)
            const response = password
              ? await sendRequest(
                  { password },
                  `/${window.LOCALE}/my-account/passkeys/confirm-password`
                )
              : await sendRequest({}, '/auth/webauthn/challenge');

            // Check if any errors occurred
            if (response.err) throw response.err;

            // Prepare a message if the body is not accurate
            if (
              typeof response.body !== 'object' ||
              response.body === null ||
              typeof response.body.challenge !== 'string'
            )
              throw new Error(
                response.statusText ||
                  response.text ||
                  'Invalid response, please try again'
              );

            // https://chromium.googlesource.com/chromium/src/+/master/content/browser/webauth/uv_preferred.md
            // https://chromium.googlesource.com/chromium/src/+/main/content/browser/webauth/pub_key_cred_params.md
            const credential = await navigator.credentials.create({
              publicKey: {
                rp: {
                  name: 'Forward Email'
                },
                user: {
                  id: toArrayBuffer(base64url.toBuffer(window.USER.id)),
                  // <https://blog.millerti.me/2023/02/14/controlling-the-name-displayed-during-webauthn-registration-and-authentication/>
                  name: window.USER.email,
                  displayName: window.USER.email
                },
                // https://chromium.googlesource.com/chromium/src/+/master/content/browser/webauth/client_data_json.md
                challenge: toArrayBuffer(
                  base64url.toBuffer(response.body.challenge)
                ),
                pubKeyCredParams: [
                  {
                    type: 'public-key',
                    alg: -7 // ES256
                  },
                  {
                    type: 'public-key',
                    alg: -257 // RS256
                  }
                ],
                // attestation: 'none',
                authenticatorSelection: {
                  // authenticatorAttachment: 'platform', // "platform" | "cross-platform"
                  residentKey: 'preferred',
                  requireResidentKey: false,
                  userVerification: 'preferred' // "required" | "preferred" (default) | "discouraged"
                },
                extensions: {
                  credProps: true,
                  minPinLength: true
                }
              }
            });

            const body = {
              response: {
                clientDataJSON: base64url.encode(
                  credential.response.clientDataJSON
                ),
                attestationObject: base64url.encode(
                  credential.response.attestationObject
                )
              }
            };

            if (credential.response.getTransports)
              body.response.transports = credential.response.getTransports();

            if (password) body.password = password;

            const webauthnResponse = await sendRequest(
              body,
              `/${window.LOCALE}/my-account/passkeys`
            );

            // Check if any errors occurred
            if (webauthnResponse.err) throw webauthnResponse.err;

            if (
              typeof webauthnResponse.body !== 'object' ||
              webauthnResponse.body === null ||
              typeof webauthnResponse.body.redirectTo !== 'string'
            ) {
              console.error('invalid response', webauthnResponse);
              throw new Error(
                response.statusText ||
                  response.text ||
                  'Invalid response, please try again'
              );
            }

            window.location.href = webauthnResponse.body.redirectTo;
          } catch (err) {
            console.error(err);
            logger.fatal(err);
            spinner.hide();
            Swal.fire(window._types.error, err.message, 'error');
          }
        }
      );

      $body.on('click.webauthnLogin', '.btn-webauthn-login', async (ev) => {
        ev.preventDefault();

        try {
          spinner.show();

          const response = await sendRequest({}, '/auth/webauthn/challenge');

          // Prepare a message if the body is not accurate
          if (
            typeof response.body !== 'object' ||
            response.body === null ||
            typeof response.body.challenge !== 'string'
          )
            throw new Error(
              response.statusText ||
                response.text ||
                'Invalid response, please try again'
            );

          const credential = await navigator.credentials.get({
            publicKey: {
              challenge: toArrayBuffer(
                base64url.toBuffer(response.body.challenge)
              )
            }
          });

          const body = {
            id: credential.id,
            response: {
              clientDataJSON: base64url.encode(
                credential.response.clientDataJSON
              ),
              authenticatorData: base64url.encode(
                credential.response.authenticatorData
              ),
              signature: base64url.encode(credential.response.signature),
              userHandle: credential.response.userHandle
                ? base64url.encode(credential.response.userHandle)
                : null
            }
          };

          if (credential.authenticatorAttachment)
            body.authenticatorAttachment = credential.authenticatorAttachment;

          // send post request to /auth/webauthn
          const webauthnResponse = await sendRequest(body, '/auth/webauthn/ok');

          if (
            typeof webauthnResponse.body !== 'object' ||
            webauthnResponse.body === null ||
            typeof webauthnResponse.body.redirectTo !== 'string'
          )
            throw new Error(
              webauthnResponse.statusText ||
                webauthnResponse.text ||
                'Invalid response, please try again'
            );

          window.location.href = webauthnResponse.body.redirectTo;
        } catch (err) {
          console.error(err);
          logger.fatal(err);
          spinner.hide();
          Swal.fire(window._types.error, err.message, 'error');
        }
      });
    }

    //
    // update TTI every minute
    //
    let ttiChart;

    // <https://stackoverflow.com/a/58787671>
    // function omit(obj, ...keys) {
    //   const keysToRemove = new Set(keys.flat()); // flatten the props, and convert to a Set
    //   return Object.fromEntries(
    //     // convert the entries back to object
    //     Object.entries(obj) // convert the object to entries
    //       .filter(([k]) => !keysToRemove.has(k)) // remove entries with keys that exist in the Set
    //   );
    // }

    function getProviderColor(providerName) {
      let color;

      switch (providerName) {
        case 'Forward Email': {
          color = '#00FF00'; // green so it sticks out vs. '#0066ff';
          break;
        }

        case 'Gmail': {
          color = '#EA4335';
          break;
        }

        case 'Apple iCloud': {
          color = '#4084F4';
          break;
        }

        case 'Fastmail': {
          color = '#333E48';
          break;
        }

        case 'Yahoo/AOL': {
          color = '#410093';
          break;
        }

        case 'Outlook/Hotmail': {
          color = '#0078d4';
          break;
        }

        default: {
          color = getRandomHexColor();
        }
      }

      return color;
    }

    function createTTIChartOptions(data, labels) {
      // Create series for each provider (averaged direct + forwarding)
      const providerData = new Map();

      // Process data to create averaged series for each provider
      for (const item of data) {
        const timestamp = new Date(item.created_at).getTime();

        for (const provider of item.providers) {
          if (!providerData.has(provider.name)) {
            providerData.set(provider.name, []);
          }

          // Calculate average of direct and forwarding for this provider at this timestamp
          const directMs = provider.directMs || 0;
          const forwardingMs = provider.forwardingMs || 0;

          // Only add data point if we have at least one valid measurement
          if (directMs > 0 || forwardingMs > 0) {
            let averageMs;
            if (directMs > 0 && forwardingMs > 0) {
              // Both values available, take average
              averageMs = (directMs + forwardingMs) / 2;
            } else {
              // Only one value available, use that
              averageMs = directMs > 0 ? directMs : forwardingMs;
            }

            providerData
              .get(provider.name)
              .push([timestamp, Math.round(averageMs)]);
          }
        }
      }

      // Convert to Apex series format and assign colors
      const series = [];
      const colors = [];

      for (const [providerName, data] of providerData) {
        if (data.length > 0) {
          // Sort data by timestamp
          data.sort((a, b) => a[0] - b[0]);
          series.push({
            name: providerName,
            data
          });

          colors.push(getProviderColor(providerName));
        }
      }

      const { timeZone } = new Intl.DateTimeFormat().resolvedOptions();

      return {
        series,
        chart: {
          type: 'line',
          height: 500,
          background: 'transparent',
          foreColor: getCssToken('--fe-fg-secondary', '#a3aec2'),
          toolbar: {
            show: true,
            tools: {
              download: true,
              selection: true,
              zoom: true,
              zoomin: true,
              zoomout: true,
              pan: true,
              reset: true
            }
          },
          animations: {
            enabled: true,
            easing: 'easeinout',
            speed: 800
          }
        },
        stroke: {
          curve: 'smooth',
          width: 2.5, // Slightly thicker since we have fewer lines
          opacity: 0.9
        },
        markers: {
          size: 0,
          hover: {
            size: 5
          }
        },
        colors, // Use our custom colors
        xaxis: {
          type: 'datetime',
          labels: {
            format: 'h TT',
            datetimeUTC: false,
            timezone: timeZone,
            style: {
              fontSize: '11px'
            }
          },
          title: {
            text: labels.time,
            style: {
              fontSize: '13px',
              fontWeight: 600
            }
          },
          // we want to make it readable so only show
          // 2 tick each hour = 48
          tickAmount: 48
        },
        yaxis: {
          title: {
            text: labels.average,
            style: {
              fontSize: '13px',
              fontWeight: 600
            }
          },
          labels: {
            formatter(value) {
              if (value === 0) return labels.unavailable;
              if (value >= 1000) return (value / 1000).toFixed(1) + 's';
              return Math.round(value) + 'ms';
            },
            style: {
              fontSize: '11px'
            }
          }
        },
        tooltip: {
          x: {
            format: 'dd MMM yyyy HH:mm'
          },
          y: {
            formatter(value) {
              if (value === 0) return labels.unavailable;
              if (value >= 1000) return (value / 1000).toFixed(2) + 's';
              return Math.round(value) + 'ms';
            }
          },
          style: {
            fontSize: '12px'
          }
        },
        legend: {
          position: 'top',
          horizontalAlign: 'center',
          floating: false,
          offsetY: 10,
          itemMargin: {
            horizontal: 15,
            vertical: 6
          },
          fontSize: '12px',
          fontWeight: 500,
          markers: {
            width: 10,
            height: 10
          }
        },
        grid: {
          borderColor: getCssToken('--fe-border-subtle', '#2a3346'),
          strokeDashArray: 2,
          opacity: 0.4,
          xaxis: {
            lines: {
              show: true
            }
          },
          yaxis: {
            lines: {
              show: true
            }
          }
        },
        // The Time to Inbox section is always a dark surface
        // (.fe-surface-dark), so the chart is always dark. It used to follow
        // the OS color scheme, which drew dark axis labels on the dark card
        // for anyone in light mode.
        theme: { mode: 'dark' }
      };
    }

    //
    // ApexCharts is a separate script (about half of what build.js used to
    // be), fetched only when a chart is drawn. The chart element names the
    // file (and its integrity hash) in data attributes.
    //
    let apexChartsPromise;
    function loadApexCharts(element) {
      if (window.ApexCharts) return Promise.resolve(window.ApexCharts);
      if (!apexChartsPromise) {
        apexChartsPromise = new Promise((resolve, reject) => {
          const script = document.createElement('script');
          script.src = element.dataset.apexchartsSrc;
          if (element.dataset.apexchartsIntegrity)
            script.integrity = element.dataset.apexchartsIntegrity;
          script.crossOrigin = 'anonymous';
          script.async = true;
          script.addEventListener('load', () => {
            if (window.ApexCharts) resolve(window.ApexCharts);
            else reject(new Error('ApexCharts did not load'));
          });
          script.addEventListener('error', () => {
            reject(new Error('ApexCharts could not be loaded'));
          });
          document.head.append(script);
        }).catch((err) => {
          // allow a later chart (e.g. the next refresh) to try again
          apexChartsPromise = null;
          throw err;
        });
      }

      return apexChartsPromise;
    }

    async function initializeTTIChart($tti) {
      const $chartElement = $tti.find('[data-tti-chart]');
      const $chartData = $tti.find('.fe-tti__chart-data');

      if ($chartElement.length > 0 && $chartData.length > 0) {
        try {
          const chartData = $chartData.data('json');
          const labels = $chartData.data('labels') || {};
          if (chartData && chartData.length > 0) {
            const chartOptions = createTTIChartOptions(chartData, {
              time: labels.time || 'Time (24 Hours)',
              average: labels.average || 'Average Delivery Time',
              unavailable: labels.unavailable || 'N/A'
            });

            const Apex = await loadApexCharts($chartElement.get(0));

            // the component may have been replaced by a refresh meanwhile
            if (!document.body.contains($chartElement.get(0))) return;

            // Destroy previous chart instance to prevent memory leak
            if (ttiChart) {
              try {
                ttiChart.destroy();
              } catch (err) {
                logger.error('Error destroying previous TTI chart:', err);
              }

              ttiChart = null;
            }

            ttiChart = new Apex($chartElement.get(0), chartOptions);
            $chartElement.empty();
            ttiChart.render();
          }
        } catch (err) {
          logger.error('Error initializing TTI chart:', err);
        }
      }
    }

    // Only the full dashboard refreshes. Summary embeds are server-rendered.
    if ($('#tti[data-tti-refresh="true"]').length > 0) {
      let ttiIntervalId;

      const tti = async () => {
        const $tti = $('#tti[data-tti-refresh="true"]');
        if ($tti.length === 0) return;
        try {
          const res = await superagent
            .get(`/${window.LOCALE}/tti`)
            .set({
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest'
            })
            .timeout(1000 * 30)
            .retry(3)
            .send();

          // The endpoint returns the complete #tti component.  Replace the
          // component root rather than injecting its children, since injecting
          // an unexpected or nested response can leave two dashboards in the
          // document after a refresh.
          const $replacement = $(res.text).filter('#tti').first();
          if ($replacement.length !== 1) {
            throw new Error(
              'Time to Inbox refresh returned an invalid component'
            );
          }

          $tti.replaceWith($replacement);
          renderDayjs();

          // Initialize chart after the component root is replaced.
          initializeTTIChart($replacement);
        } catch (err) {
          logger.error(err);
        }
      };

      // Initialize TTI chart on page load
      initializeTTIChart($('#tti[data-tti-refresh="true"]'));

      // Start polling with setInterval (replaces recursive setTimeout to avoid
      // accumulating closures and to allow cleanup via clearInterval)
      ttiIntervalId = setInterval(tti, 60000);

      // Pause polling when the tab is hidden to avoid unnecessary work
      document.addEventListener('visibilitychange', function () {
        if (document.hidden) {
          if (ttiIntervalId) {
            clearInterval(ttiIntervalId);
            ttiIntervalId = null;
          }
        } else if (!ttiIntervalId) {
          tti();
          ttiIntervalId = setInterval(tti, 60000);
        }
      });
    }

    // Avoid CSP issues with inline styling for widths on progress bars
    $('[data-width]').each(function () {
      $(this).css('width', $(this).attr('data-width'));
    });

    //
    // <https://github.com/Faisal-Manzer/postcss-viewport-height-correction>
    //

    const customViewportCorrectionVariable = 'vh';

    function setViewportProperty(doc) {
      let prevClientHeight;
      const customVar = '--' + (customViewportCorrectionVariable || 'vh');
      let sat = Number.parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue('--sat')
      );
      if (Number.isNaN(sat)) sat = 0;
      let sab = Number.parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue('--sab')
      );
      if (Number.isNaN(sab)) sab = 0;
      function handleResize() {
        const { clientHeight } = doc;
        if (clientHeight === prevClientHeight) return;
        if (window.requestAnimationFrame !== undefined)
          window.requestAnimationFrame(function () {
            doc.style.setProperty(
              customVar,
              (clientHeight - sat - sab) * 0.01 + 'px'
            );
            prevClientHeight = clientHeight - sat - sab;
          });
      }

      handleResize();
      return handleResize;
    }

    window.addEventListener(
      'resize',
      setViewportProperty(document.documentElement)
    );

    function handleBulkReply() {
      const checkboxes = $('#table-inquiries input[type="checkbox"]:checked');
      const ids = checkboxes
        .map(function () {
          return $(this).val();
        })
        .get();

      if (ids.length === 0) {
        Swal.fire(window._types.error, 'No inquiries selected.', 'error');
        return;
      }

      if (ids.length === 1) {
        const { origin, pathname } = window.location;
        const redirectUrl = `${origin}${pathname}/${ids[0]}`;
        window.location.href = redirectUrl;
        return;
      }

      $('#bulk-reply-modal').modal('show');
    }

    async function handleSubmitBulkReply() {
      const checkboxes = $('#table-inquiries input[type="checkbox"]:checked');
      const ids = checkboxes
        .map(function () {
          return $(this).val();
        })
        .get();

      const message = $('#textarea-bulk-reply-message').val();

      try {
        spinner.show();

        const url = `${window.location.pathname}/bulk`;
        const response = await sendRequest({ ids, message }, url);

        if (response.err) {
          throw response.err;
        }

        spinner.hide();

        location.reload(true);
      } catch (err) {
        console.error(err);
        spinner.hide();
        Swal.fire(window._types.error, err.message, 'error');
      }
    }

    $('#table-inquiries').on('click', '#bulk-reply-button', handleBulkReply);
    $('#table-inquiries').on(
      'click',
      '#submit-bulk-reply',
      handleSubmitBulkReply
    );
  },
  false
);
