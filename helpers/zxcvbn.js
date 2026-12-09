/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { zxcvbn, zxcvbnOptions } = require('@zxcvbn-ts/core');
const zxcvbnArPackage = require('@zxcvbn-ts/language-ar');
const zxcvbnCommonPackage = require('@zxcvbn-ts/language-common');
const zxcvbnCsPackage = require('@zxcvbn-ts/language-cs');
const zxcvbnDePackage = require('@zxcvbn-ts/language-de');
const zxcvbnEnPackage = require('@zxcvbn-ts/language-en');
const zxcvbnEsEsPackage = require('@zxcvbn-ts/language-es-es');
const zxcvbnFiPackage = require('@zxcvbn-ts/language-fi');
const zxcvbnFrPackage = require('@zxcvbn-ts/language-fr');
const zxcvbnIdPackage = require('@zxcvbn-ts/language-id');
const zxcvbnItPackage = require('@zxcvbn-ts/language-it');
const zxcvbnJaPackage = require('@zxcvbn-ts/language-ja');
const zxcvbnNlBePackage = require('@zxcvbn-ts/language-nl-be');
const zxcvbnPlPackage = require('@zxcvbn-ts/language-pl');
const zxcvbnPtBrPackage = require('@zxcvbn-ts/language-pt-br');

const options = {
  translations: zxcvbnEnPackage.translations,
  graphs: zxcvbnCommonPackage.adjacencyGraphs,
  dictionary: {
    ...zxcvbnArPackage.dictionary,
    ...zxcvbnCommonPackage.dictionary,
    ...zxcvbnCsPackage.dictionary,
    ...zxcvbnDePackage.dictionary,
    ...zxcvbnEnPackage.dictionary,
    ...zxcvbnEsEsPackage.dictionary,
    ...zxcvbnFiPackage.dictionary,
    ...zxcvbnFrPackage.dictionary,
    ...zxcvbnIdPackage.dictionary,
    ...zxcvbnItPackage.dictionary,
    ...zxcvbnJaPackage.dictionary,
    ...zxcvbnNlBePackage.dictionary,
    ...zxcvbnPlPackage.dictionary,
    ...zxcvbnPtBrPackage.dictionary
  }
};

zxcvbnOptions.setOptions(options);

//
// Only the first 64 characters of a password are rated.  It is rated on the
// main thread, in time that grows faster than its length (seconds for 64
// characters of l33t spellings, 22 for 128 and 42 for 256, with nothing
// else answered meanwhile), and `zxcvbn` reads all of it (the `maxLength`
// option only applies to `zxcvbnAsync`): one sign-up with a password as
// long as a request may be would keep the process busy for hours.  A
// password that is weak or strong after 64 characters stays so.
//
const MAX_LENGTH = 64;

module.exports = (password, userInputs) =>
  zxcvbn(
    typeof password === 'string' ? password.slice(0, MAX_LENGTH) : password,
    userInputs
  );
