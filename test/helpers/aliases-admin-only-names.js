/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The names only an admin of a domain may have (see `isAdminOnlyName` in
// `app/models/aliases.js`), which an admin set back to a user has
// reassigned (see `app/controllers/web/my-account/update-member.js`).
//

const test = require('ava');

const utils = require('../utils');

const Aliases = require('#models/aliases');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);

const domain = {
  name: 'team-domain.example.net',
  plan: 'team',
  restricted_alias_names: ['ceo', 'billing-team', 'josé']
};

test('the catch-all, regular expressions, reserved and restricted names are admin-only', (t) => {
  for (const name of [
    '*',
    '/.*/',
    '/^sales/i',
    'admin',
    'postmaster',
    'webmaster',
    // (look-alikes: fullwidth letters)
    'ａｄｍｉｎ',
    // (the domain's restricted names, also written another way)
    'ceo',
    'billing.team',
    'billingteam',
    'josé'
  ])
    t.true(Aliases.isAdminOnlyName(name, domain), `${name}`);
});

test('other names are not', (t) => {
  for (const name of ['alice', 'jane.doe', 'jos', ''])
    t.false(Aliases.isAdminOnlyName(name, domain), `${name}`);

  // (restricted names are a team plan setting)
  t.false(
    Aliases.isAdminOnlyName('ceo', { ...domain, plan: 'enhanced_protection' })
  );
});
