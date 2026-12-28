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

const mongoose = require('mongoose');
const ms = require('ms');
const tools = require('@zone-eu/wildduck/lib/tools');
const { boolean } = require('boolean');
const { Builder } = require('#helpers/json-sql');

const Aliases = require('#models/aliases');
const IMAPError = require('#helpers/imap-error');
const Mailboxes = require('#models/mailboxes');
const getAttachments = require('#helpers/get-attachments');
const i18n = require('#helpers/i18n');
const refineAndLogError = require('#helpers/refine-and-log-error');
const sendApn = require('#helpers/send-apn');
const sendNotification = require('#helpers/send-notification');
const updateStorageUsed = require('#helpers/update-storage-used');
const { decodeMetadata } = require('#helpers/msgpack-helpers');
const recursivelyParse = require('#helpers/recursively-parse');

const builder = new Builder({ bufferAsNative: true });

// eslint-disable-next-line max-params
async function onCopy(connection, mailboxId, update, session, fn) {
  this.logger.debug('COPY', { connection, mailboxId, update, session });

  if (this.wsp) {
    // start notifying connection of progress
    let timeout;
    try {
      (function update() {
        clearTimeout(timeout);
        timeout = setTimeout(() => {
          connection.send('* OK Copy still in progress...');
          update();
        }, ms('15s'));
      })();

      const [bool, response, entries, targetMailbox] = await this.wsp.request({
        action: 'copy',
        session: {
          id: session.id,
          user: session.user,
          remoteAddress: session.remoteAddress
        },
        // connection: null,
        mailboxId,
        update
      });
      clearTimeout(timeout);
      fn(null, bool, response);

      if (Array.isArray(entries) && entries.length > 0) {
        this.server.notifier
          .addEntries(this, session, targetMailbox._id, entries)
          //
          // (no payload: an event with a payload is an action such as LOGOUT,
          // so sessions would never read the new journal entries for EXISTS)
          //
          .then(() => this.server.notifier.fire(session.user.alias_id))
          .catch((err) =>
            this.logger.fatal(err, {
              connection,
              mailboxId,
              update,
              session,
              resolver: this.resolver
            })
          );

        // the SQLite server sends the realtime notification (WebSocket and push)
      }
    } catch (err) {
      clearTimeout(timeout);
      if (err.imapResponse) return fn(null, err.imapResponse);
      fn(err);
    }

    return;
  }

  try {
    await this.refreshSession(session, 'COPY');

    // check if over quota
    const { isOverQuota } = await Aliases.isOverQuota(
      {
        id: session.user.alias_id,
        domain: session.user.domain_id,
        locale: session.user.locale
      },
      0,
      this.client
    );

    if (isOverQuota)
      throw new IMAPError(
        i18n.translate('IMAP_MAILBOX_OVER_QUOTA', session.user.locale),
        {
          imapResponse: 'OVERQUOTA'
        }
      );

    const sourceUid = [];
    const destinationUid = [];
    const entries = [];
    let copiedMessages = 0;
    let copiedStorage = 0;

    const mailbox = await Mailboxes.findOne(this, session, {
      _id: mailboxId
    });

    if (!mailbox)
      throw new IMAPError(
        i18n.translate('IMAP_MAILBOX_DOES_NOT_EXIST', session.user.locale),
        {
          imapResponse: 'NONEXISTENT'
        }
      );

    const targetMailbox = await Mailboxes.findOne(this, session, {
      path: update.destination
    });

    if (!targetMailbox)
      throw new IMAPError(
        i18n.translate('IMAP_MAILBOX_DOES_NOT_EXIST', session.user.locale),
        {
          imapResponse: 'TRYCREATE'
        }
      );

    // check that destination and source are not the same
    if (targetMailbox._id.toString() === mailbox._id.toString())
      throw new IMAPError(
        i18n.translate('IMAP_TARGET_AND_SOURCE_SAME', session.user.locale),
        {
          imapResponse: 'CANNOT'
        }
      );

    // return early if no messages
    // (we could also do `_id: -1` as a query)
    if (update.messages.length === 0)
      return fn(
        null,
        true,
        {
          uidValidity: targetMailbox.uidValidity,
          sourceUid,
          destinationUid
        },
        entries,
        targetMailbox
      );

    const condition = {
      mailbox: mailbox._id.toString(),
      uid: tools.checkRangeQuery(update.messages)
    };

    //
    // Single-message fast path: use .get() when condition.uid.$eq is set
    // (most common COPY — user copies one message to another folder).
    // Avoids array allocation overhead for a single row.
    //
    const isSingleMessage = Boolean(condition?.uid?.$eq);
    const sql = builder.build({
      type: 'select',
      table: 'Messages',
      // (each message is read whole only when it is copied, see below)
      fields: ['_id'],
      condition,
      // sort required for IMAP UIDPLUS (skip for single message)
      sort: isSingleMessage ? undefined : 'uid'
    });

    const messages = isSingleMessage
      ? (() => {
          const row = session.db.prepare(sql.query).get(sql.values);
          return row ? [row] : [];
        })()
      : session.db.prepare(sql.query).all(sql.values);

    //
    // One message at a time: all of them at once held the headers, text and
    // body structure of every message copied in memory
    //
    const readMessage = session.db.prepare(
      'select * from Messages where _id = $id;'
    );
    const setCopied = session.db.prepare(
      'update Messages set copied = 1 where _id = $id;'
    );
    // eslint-disable-next-line no-inner-declarations
    function* readMessages() {
      for (const { _id: id } of messages) {
        const message = readMessage.get({ id });
        if (message) yield message;
      }
    }

    if (messages.length > 0)
      session.db
        .transaction((messages) => {
          // (read again here: requests that run at the same time have all
          // read the mailbox above before any of them wrote to it, and
          // would give their messages the same uids)
          const target = session.db
            .prepare(
              'select uidNext, modifyIndex from Mailboxes where _id = $id;'
            )
            .get({ id: targetMailbox._id.toString() });
          // (the mailbox was deleted meanwhile)
          if (!target)
            throw new IMAPError(
              i18n.translate(
                'IMAP_MAILBOX_DOES_NOT_EXIST',
                session.user.locale
              ),
              {
                imapResponse: 'TRYCREATE'
              }
            );

          let { uidNext } = target;
          const modifyIndex = target.modifyIndex + 1;

          for (const m of messages) {
            // don't copy in bulk so it doesn't get out of incremental uid sync
            const _id = new mongoose.Types.ObjectId();
            sourceUid.push(m.uid);
            // (one statement for all of them is refused past 32,766 ids)
            setCopied.run({ id: m._id });
            destinationUid.push(uidNext);

            // copy the message and generate new id
            m._id = _id.toString();
            m.mailbox = targetMailbox._id.toString();
            m.uid = uidNext;
            m.exp = (
              typeof targetMailbox.retention === 'number'
                ? targetMailbox.retention !== 0
                : false
            )
              ? 1
              : 0;
            m.rdate = new Date(
              Date.now() +
                (typeof targetMailbox.retention === 'number'
                  ? targetMailbox.retention
                  : 0)
            ).toISOString();
            // Use incremented modifyIndex so CONDSTORE clients detect new messages
            m.modseq = modifyIndex;
            m.junk = targetMailbox.specialUse === '\\Junk';
            m.remoteAddress = session.remoteAddress;
            m.transaction = 'COPY';

            // create new message
            {
              const sql = builder.build({
                type: 'insert',
                table: 'Messages',
                values: m
              });
              session.db.prepare(sql.query).run(sql.values);
            }

            // update attachment store magic number
            const mimeTree = decodeMetadata(m.mimeTree, recursivelyParse);
            const attachmentIds = getAttachments(mimeTree);
            if (attachmentIds.length > 0) {
              const sql = builder.build({
                type: 'update',
                table: 'Attachments',
                condition: {
                  hash: {
                    $in: attachmentIds
                  }
                },
                modifier: {
                  $inc: {
                    counter: 1,
                    magic: m.magic
                  },
                  $set: {
                    counterUpdated: new Date().toISOString()
                  }
                }
              });
              session.db.prepare(sql.query).run(sql.values);
            }

            // increase counters
            copiedMessages++;
            copiedStorage += m.size;
            uidNext++;

            // add entries
            // <https://github.com/zone-eu/wildduck/blob/76f79fd274e62da3dffe8a2aac170ba41aecaa2b/lib/handlers/on-copy.js#L342-L353>
            entries.push({
              command: 'EXISTS',
              uid: m.uid,
              mailbox: targetMailbox._id,
              message: _id,
              thread: new mongoose.Types.ObjectId(m.thread),
              unseen: boolean(m.unseen),
              idate: new Date(m.idate),
              junk: boolean(m.junk)
            });
          }

          // store on target mailbox the final value of `uidNext` and `modifyIndex`
          {
            const sql = builder.build({
              type: 'update',
              table: 'Mailboxes',
              condition: {
                _id: targetMailbox._id.toString()
              },
              modifier: {
                $set: {
                  uidNext,
                  modifyIndex
                }
              }
            });
            session.db.prepare(sql.query).run(sql.values);
          }
        })
        .immediate(readMessages());

    // update quota if copied messages
    if (copiedMessages > 0 && copiedStorage > 0) {
      //
      // NOTE: we don't error for quota during copy due to this reasoning
      //       <https://github.com/nodemailer/wildduck/issues/517#issuecomment-1748329188>
      //
      Aliases.isOverQuota(
        {
          id: session.user.alias_id,
          domain: session.user.domain_id,
          locale: session.user.locale
        },
        copiedStorage,
        this.client
      )
        .then((results) => {
          if (results.isOverQuota) {
            const err = new IMAPError(
              i18n.translate(
                'IMAP_MAILBOX_MESSAGE_EXCEEDS_QUOTA',
                session.user.locale,
                session.user.username
              ),
              {
                imapResponse: 'OVERQUOTA',
                isCodeBug: true // admins will get an email/sms alert
              }
            );
            this.logger.fatal(err, {
              mailboxId,
              update,
              session,
              resolver: this.resolver
            });
          }
        })
        .catch((err) =>
          this.logger.fatal(err, {
            copiedStorage,
            connection,
            mailboxId,
            update,
            session,
            resolver: this.resolver
          })
        );

      // NOTE: we update storage used in real-time in `getDatabase`
      // add to `alias.storageSize` the message `size`
      // Aliases.findByIdAndUpdate(alias._id, {
      //   $inc: {
      //     storageUsed: copiedStorage
      //   }
      // })
      //   .then()
      //   .catch((err) =>
      //     this.logger.fatal(err, {
      //       copiedStorage,
      //       connection,
      //       mailboxId,
      //       update,
      //       session,
      //       resolver: this.resolver
      //     })
      //   );
    }

    const response = {
      uidValidity: targetMailbox.uidValidity,
      sourceUid,
      destinationUid
    };

    fn(null, true, response, entries, targetMailbox);

    // send websocket push notification
    if (copiedMessages > 0) {
      sendNotification.inChunks(
        this.client,
        session.user.alias_id,
        'messagesCopied',
        {
          sourceMailbox: mailboxId.toString(),
          sourcePath: mailbox.path,
          destinationMailbox: targetMailbox._id.toString(),
          destinationPath: targetMailbox.path,
          sourceUid,
          destinationUid
        },
        ['sourceUid', 'destinationUid']
      );

      // send apple push notification (destination mailbox got new messages)
      sendApn(this.client, session.user.alias_id, update.destination)
        .then()
        .catch((err) =>
          this.logger.fatal(err, { session, resolver: this.resolver })
        );
    }

    // update storage in background
    updateStorageUsed(session.user.alias_id, this.client)
      .then()
      .catch((err) =>
        this.logger.fatal(err, {
          connection,
          mailboxId,
          update,
          session,
          resolver: this.resolver
        })
      );
  } catch (err) {
    fn(refineAndLogError(err, session, true, this));
  }
}

module.exports = onCopy;
