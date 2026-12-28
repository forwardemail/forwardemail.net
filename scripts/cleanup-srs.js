/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const process = require('node:process');
const { parentPort } = require('node:worker_threads');

// eslint-disable-next-line import/no-unassigned-import
require('#config/env');
// eslint-disable-next-line import/no-unassigned-import
require('#config/mongoose');

const Graceful = require('@ladjs/graceful');
const Mongoose = require('@ladjs/mongoose');
const dayjs = require('dayjs-with-plugins');
const sharedConfig = require('@ladjs/shared-config');

const Emails = require('#models/emails');
const logger = require('#helpers/logger');
const setupMongoose = require('#helpers/setup-mongoose');

const breeSharedConfig = sharedConfig('BREE');
const mongoose = new Mongoose({ ...breeSharedConfig.mongoose, logger });
const graceful = new Graceful({
  mongooses: [mongoose],
  logger
});

graceful.listen();

(async () => {
  await setupMongoose(logger);

  for await (const email of Emails.find({
    'envelope.to': /^srs/i,
    // (the message itself is no longer stored)
    is_redacted: { $ne: true },
    status: { $in: ['deferred', 'queued', 'rejected', 'bounced'] },
    date: {
      $gte: dayjs().subtract(5, 'day').toDate().getTime()
    }
  })
    .select('id subject')
    .lean()
    .cursor()
    .addCursorFlag('noCursorTimeout', true)) {
    // (not with `save`, which sets the status from the errors stored so far)
    await Emails.updateOne(
      { _id: email._id },
      {
        $set: { is_locked: false, status: 'queued' },
        $unset: { locked_by: 1, locked_at: 1 }
      }
    );
    console.log(`queued ${email.id} ${email.subject}`);
  }

  if (parentPort) parentPort.postMessage('done');
  else process.exit(0);
})();
