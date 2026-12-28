/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const fs = require('node:fs');
const path = require('node:path');

const locales = require('./locales');
const phrases = require('./phrases');
const meta = require('./meta');
const metaConfig = require('./meta-config');

// concat phrases with meta
const m = meta(metaConfig);
for (const arr of Object.values(m)) {
  for (const key of arr) {
    phrases[key] = key;
  }
}

const directory = path.join(__dirname, '..', 'locales');

//
// The catalog of each locale, read from its file when the locale is first
// used, and shared by every i18n instance of the process.
//
// Without it an instance reads and parses every locale file as it is made
// (25 files, 110 MB: seconds of work and over 100 MB of heap). Every process
// did so as it started (a job worker that translates nothing too), the pug
// filters did again, and email-templates did for each template of each email
// it rendered, which blocked the event loop for seconds per email.
//
// (an instance of a class: lodash keeps one by reference where
//  email-templates merges its config, and would read and copy every locale
//  of a plain object)
//
class Catalog {}

//
// A phrase that is not in a catalog is returned as written. Left to i18n, it
// is also added to the catalog, and kept for as long as the process runs (e.g.
// a validation error, which repeats what the user submitted).
//
// (`undefined` and `null` are looked up under these names, and stay empty)
//
const view = (catalog) =>
  new Proxy(catalog, {
    get(target, key) {
      if (Object.hasOwn(target, key)) return target[key];
      if (typeof key !== 'string' || key === 'undefined' || key === 'null')
        return undefined;
      return key;
    }
  });

const staticCatalog = new Catalog();
for (const locale of locales) {
  const file = path.join(directory, `${locale}.json`);
  const define = (value) =>
    Object.defineProperty(staticCatalog, locale, {
      value,
      configurable: true,
      enumerable: true,
      writable: true
    });
  let unread;
  Object.defineProperty(staticCatalog, locale, {
    configurable: true,
    enumerable: true,
    get() {
      try {
        const catalog = view(JSON.parse(fs.readFileSync(file, 'utf8')));
        define(catalog);
        return catalog;
      } catch (err) {
        // phrases stay as written (in English) until the file can be read
        // (left to i18n, a file that exists but could not be read is renamed)
        if (!unread) {
          console.error(err);
          unread = view({});
        }

        return unread;
      }
    },
    set: define
  });
}

module.exports = {
  // see @ladjs/i18n for a list of defaults
  // <https://github.com/ladjs/i18n>
  // but for complete configuration reference please see:
  // <https://github.com/mashpie/i18n-node#list-of-all-configuration-options>
  phrases,
  defaultLocale: 'en',
  directory,
  staticCatalog,
  ignoredRedirectGlobs: [
    '/auth/*',
    '/auth/**/*',
    '/.well-known/*',
    '/.well-known/**/*'
  ],
  lastLocaleField: 'last_locale',
  // Catalog changes are source-controlled and reviewed. In particular, never
  // treat runtime values such as database identifiers as translation phrases.
  autoReload: false,
  updateFiles: false,
  syncFiles: false,
  locales
};
