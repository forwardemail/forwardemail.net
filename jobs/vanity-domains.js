/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

// eslint-disable-next-line import/no-unassigned-import
require('#helpers/polyfill-towellformed');
// eslint-disable-next-line import/no-unassigned-import
require('#config/env');

const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const { parentPort } = require('node:worker_threads');

// eslint-disable-next-line import/no-unassigned-import
require('#config/mongoose');

const Graceful = require('@ladjs/graceful');
const Redis = require('@ladjs/redis');
const sharedConfig = require('@ladjs/shared-config');

const mongoose = require('mongoose');
const logger = require('#helpers/logger');
const setupMongoose = require('#helpers/setup-mongoose');
const config = require('#config');

const Users = require('#models/users');
const Domains = require('#models/domains');

const breeSharedConfig = sharedConfig('BREE');
const client = new Redis(breeSharedConfig.redis, logger);

const graceful = new Graceful({
  mongooses: [mongoose],
  redisClients: [client],
  logger
});

graceful.listen();

(async () => {
  await setupMongoose(logger);

  try {
    // get all admins
    const admins = await Users.find({
      group: 'admin'
    })
      .select('_id')
      .lean()
      .exec();

    // go through all config.vanityDomains and create them assigned to admin
    //
    // NOTE: with no admins the job still posts "done" below (returning here
    //       left the worker running, holding one of bree's job slots)
    //
    if (admins.length === 0) logger.info('No admins exist yet');
    else
      await Promise.all(
        config.vanityDomains.map(async (vanityDomain) => {
          // (ours: the global one, or one an admin added; anyone can add
          //  a domain of this name to their account, and theirs must not
          //  be the one made global, on the team plan and unverified)
          const domain = await Domains.findOne({
            name: vanityDomain,
            $or: [
              { is_global: true },
              { 'members.user': { $in: admins.map((admin) => admin._id) } }
            ]
          });
          if (domain) {
            if (!domain.is_global) {
              domain.is_global = true;
              domain.skip_verification = true;
              // Set audit metadata for system-initiated background job
              domain.__audit_metadata = {
                isSystem: true
              };
              await domain.save();
            }

            if (domain.plan !== 'team') {
              domain.plan = 'team';
              domain.skip_verification = true;
              // Set audit metadata for system-initiated background job
              domain.__audit_metadata = {
                isSystem: true
              };
              await domain.save();
            }

            return;
          }

          await Domains.create({
            name: vanityDomain,
            plan: 'team',
            members: admins.map((admin) => ({
              user: admin._id,
              group: 'admin'
            })),
            is_global: true,
            client
          });
        })
      );
  } catch (err) {
    await logger.error(err);
  }

  if (parentPort) parentPort.postMessage('done');
  else process.exit(0);
})().catch(async (err) => {
  // (otherwise the worker keeps running, holding its job slot, until bree
  // restarts)
  await Promise.race([logger.error(err), delay(10_000)]);
  process.exit(1);
});
