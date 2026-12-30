/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const process = require('node:process');
const { series, concurrent } = require('nps-utils');

module.exports = {
  scripts: {
    all: series.nps('build', 'apps-and-watch'),
    appsAndWatch: concurrent.nps('apps', 'watch'),
    apps: series.nps('bree', 'api', 'web', 'smtp', 'imap', 'pop3', 'sqlite'),

    // `web` is nodemon and never exits, so it and `watch` must run side by
    // side (as appsAndWatch does) rather than in series.
    webAndWatch: series.nps('build', 'web-and-watch-only'),
    webAndWatchOnly: concurrent.nps('web', 'watch'),
    // Rule-multiset diff of two compiled bundles, and the screenshot sweep;
    // see the headers of the two scripts for usage.
    cssDiff: 'node scripts/css-diff.js',
    visualSweep: 'node test/visual/sweep.js',

    bree: 'nodemon bree.js',
    api: 'nodemon api.js',
    web: 'nodemon web.js',
    smtp: 'SMTP_ALLOW_INSECURE_AUTH=true SMTP_PORT=2432 nodemon smtp.js',
    imap: 'IMAP_PORT=2113 nodemon imap.js',
    pop3: 'POP3_PORT=2115 nodemon pop3.js',
    sqlite: 'nodemon sqlite.js',
    // caldav: 'NODE_TLS_REJECT_UNAUTHORIZED=0 nodemon caldav.js',
    caldav: 'nodemon caldav.js',
    carddav: 'nodemon carddav.js',
    mx: 'nodemon mx.js',

    watch: 'gulp watch',
    clean: 'gulp clean',
    build: series('nps buildSieve', 'gulp build'),
    buildSieve:
      'peggy --format commonjs -o helpers/sieve/parser-generated.js helpers/sieve/grammar.pegjs',
    buildTest: series('nps buildSieve', 'NODE_ENV=test gulp build'),

    //
    // TODO: once remark-preset-github is upgraded to ESM and all deps upgraded
    //       then we can change `-qo` to `-qfo` to get failure on warnings
    //       <https://github.com/remarkjs/remark-lint/blob/main/packages/remark-preset-lint-recommended/index.js>
    //
    lintMd: 'remark . -qo',
    lintPkg: 'fixpack',
    lintPug: 'prettier --write **/*.pug && pug-lint **/*.pug',
    lintJs: 'xo --fix',
    lintScss: 'stylelint --fix **/*.scss',
    lintCsp: 'node scripts/audit-pug-nonces.js app/views',

    lint: concurrent.nps(
      'lint-js',
      'lint-md',
      'lint-pug',
      'lint-pkg',
      'lint-scss',
      'lint-csp'
    ),

    // <https://github.com/kentcdodds/nps-utils/issues/24>
    pretest: series(
      'node scripts/check-node-version.js',
      // The secret scan of CI, so a finding is seen before it is pushed
      'node scripts/secret-scan.js',
      concurrent.nps('lint', 'build-test')
    ),

    test:
      process.env.CI_SHARD && process.env.CI_SHARD !== '1'
        ? 'AVA_SHARD=1 nyc ava'
        : process.env.CI_SHARD === '1' || process.env.LOCAL_TEST_SERIAL === '1'
        ? series('AVA_SHARD=1 nyc ava', 'nps test-sieve')
        : 'nps test-shards',
    testShards: 'node scripts/run-local-test-shards.js',
    // (each file on its own, as "node --test" on Node 18 at times misreads
    //  the results of a file: "Unable to deserialize cloned data")
    testSieve: series(
      'node test/sieve/parser.js',
      'node test/sieve/engine.js',
      'node test/sieve/extensions.js',
      'node test/sieve/store.js',
      'node test/sieve/filter-handler.js',
      'node test/sieve/security.js',
      'node test/sieve/managesieve-server.js',
      'node test/sieve/mx-integration.js',
      'node test/sieve/runtime-enforcement.js',
      'node test/sieve/capabilities.js',
      'node test/sieve/integration-unit.js'
    ),
    testUpdateSnapshots: series('nps pretest', 'ava --update-snapshots'),
    testCustomerSupportAi:
      'NODE_ENV=test node node_modules/.pnpm/ava@5.3.1/node_modules/ava/entrypoints/cli.mjs test/customer-support-ai'
  }
};
