/*
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * This file incorporates work covered by the following copyright and
 * permission notice:
 *
 *   WildDuck Mail Agent is licensed under the European Union Public License 1.2 or later.
 *   https://github.com/nodemailer/wildduck
 */

const Mailboxes = require('#models/mailboxes');
const ensureDefaultMailboxes = require('#helpers/ensure-default-mailboxes');
const refineAndLogError = require('#helpers/refine-and-log-error');

async function onList(query, session, fn) {
  this.logger.debug('LIST', { query, session });

  try {
    await this.refreshSession(session, 'LIST');

    let mailboxes = await Mailboxes.find(this, session, {});

    // A mailbox whose setup broke off (no folders yet), or that an earlier
    // setup left with INBOX alone, gets its default folders now, and not
    // when the check is next due (see helpers/ensure-default-mailboxes.js).
    if (
      mailboxes.length === 0 ||
      (mailboxes.length === 1 && mailboxes[0].path === 'INBOX')
    ) {
      await ensureDefaultMailboxes(this, session, true);
      mailboxes = await Mailboxes.find(this, session, {});
    }

    fn(
      null,
      mailboxes.map((m) => m.toObject())
    );
  } catch (err) {
    fn(refineAndLogError(err, session, true, this));
  }
}

module.exports = onList;
