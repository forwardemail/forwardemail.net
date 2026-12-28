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

const { Buffer } = require('node:buffer');

const bytes = require('@forwardemail/bytes');
const dayjs = require('dayjs-with-plugins');
const mongoose = require('mongoose');
// const splitLines = require('split-lines');
const {
  IMAPConnection
} = require('@zone-eu/wildduck/imap-core/lib/imap-connection');
// const { convert } = require('html-to-text');
const { readKey } = require('openpgp');

const ms = require('ms');
const Aliases = require('#models/aliases');
const config = require('#config');
const IMAPError = require('#helpers/imap-error');
const {
  isOverBandwidth,
  recordBandwidth
} = require('#helpers/bandwidth-limiter');
const deriveLabelsFromFlags = require('#helpers/derive-labels-from-flags');
const Mailboxes = require('#models/mailboxes');
const getJunkMailbox = require('#helpers/get-junk-mailbox');
const getUnsafeAddressHeader = require('#helpers/get-unsafe-address-header');
const Messages = require('#models/messages');
const Threads = require('#models/threads');
const WKD = require('#helpers/wkd');
const email = require('#helpers/email');
const encryptMessage = require('#helpers/encrypt-message');
const encryptMessageSMIME = require('#helpers/encrypt-message-smime');
const getFingerprint = require('#helpers/get-fingerprint');
const i18n = require('#helpers/i18n');
const validateMailboxPath = require('#helpers/imap/validate-mailbox-path');
const isCodeBug = require('#helpers/is-code-bug');
const isRetryableError = require('#helpers/is-retryable-error');
const isTimeoutError = require('#helpers/is-timeout-error');
const refineAndLogError = require('#helpers/refine-and-log-error');
const updateStorageUsed = require('#helpers/update-storage-used');
const sendApn = require('#helpers/send-apn');
const sendNotification = require('#helpers/send-notification');

const { formatResponse } = IMAPConnection.prototype;

const SIXTY_FOUR_MB_IN_BYTES = bytes('64MB');

// eslint-disable-next-line max-params
async function onAppend(path, flags, date, raw, session, fn) {
  this.logger.debug('APPEND', { path, flags, date, session });

  if (this.wsp) {
    // (a client's APPEND, not a message delivered or synced by the server)
    const isUpload =
      !session.checkForExisting &&
      !session.checkForExistingInMailbox &&
      !session.createFolder;
    const rawSize = raw
      ? Buffer.isBuffer(raw)
        ? Buffer.byteLength(raw)
        : raw.length
      : 0;
    try {
      // uploads stop once the account's bandwidth limit is used up
      if (
        isUpload &&
        (await isOverBandwidth(this.client, {
          userId: session?.user?.alias_user_id,
          service: 'imap_upload'
        }))
      )
        return fn(null, 'LIMIT');

      // do not allow messages larger than 64 MB
      if (
        raw &&
        (Buffer.isBuffer(raw) ? Buffer.byteLength(raw) : raw.length) >
          SIXTY_FOUR_MB_IN_BYTES
      )
        throw new IMAPError(
          i18n.translate('IMAP_MESSAGE_SIZE_EXCEEDED', session.user.locale)
        );

      // (before the message is parsed, see helpers/get-unsafe-address-header.js;
      //  for every message added, an upload or one from the API)
      const unsafe = raw ? await getUnsafeAddressHeader(raw) : undefined;
      if (unsafe)
        throw new IMAPError(`The "${unsafe.key}" header ${unsafe.reason}`);

      const [bool, response] = await this.wsp.request({
        action: 'append',
        session: {
          id: session.id,
          user: session.user,
          remoteAddress: session.remoteAddress,
          // Pass through Sieve fileinto :create flag (RFC 5490)
          ...(session.createFolder ? { createFolder: true } : {}),
          // Pass through dedup flag from syncTemporaryMailbox
          ...(session.checkForExisting ? { checkForExisting: true } : {}),
          // (from the API: only the folder it is added to, see below)
          ...(session.checkForExistingInMailbox
            ? { checkForExistingInMailbox: true }
            : {})
        },
        path,
        flags,
        date,
        raw
      });

      if (isUpload)
        recordBandwidth(this.client, {
          userId: session?.user?.alias_user_id,
          service: 'imap_upload',
          bytes: rawSize
        });

      if (
        session.selected &&
        session.selected.mailbox &&
        session.selected.mailbox.toString() === response.mailbox.toString()
      ) {
        session.writeStream.write(
          formatResponse.call(session, 'EXISTS', response.uid)
        );
      }

      fn(null, bool, response);
    } catch (err) {
      if (err.imapResponse) return fn(null, err.imapResponse);
      fn(err);
    }

    return;
  }

  // TODO: if !this.wsp then we need an alternative
  //       anytime `'sync'` or `syncTemporaryMailbox` is called
  //       (anywhere onAppendPromise is called to, e.g. POP3)

  let thread;
  let maildata;
  let mimeTreeData;

  try {
    await this.refreshSession(session, 'APPEND');

    //
    // NOTE: without caching this could take 100ms+ to run
    //       (and if you're appending/migrating thousands of messages in)
    //       (then it'd be 100xY, e.g. 10000 messages = 16 minutes)
    //
    // check if over quota
    const { storageUsed, isOverQuota, maxQuotaPerAlias } =
      await Aliases.isOverQuota(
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

    // <https://github.com/nodemailer/wildduck/blob/b9349f6e8315873668d605e6567ced2d7b1c0c80/lib/handlers/on-append.js#L65>
    let mailbox = await Mailboxes.findOne(this, session, {
      path
    });

    //
    // mail we deliver (e.g. a Sieve `fileinto "Junk"`) to a spam folder name
    // the mailbox does not have goes to its spam folder by special-use
    // (new mailboxes only have "Spam", older ones may have "Junk" as well)
    //
    if (!mailbox && (session.checkForExisting || session.sieveCopy)) {
      mailbox = await getJunkMailbox(this, session, path);
      if (mailbox) path = mailbox.path;
    }

    //
    // <https://www.rfc-editor.org/rfc/rfc3502.html#section-6.3.11>
    //
    // > If the destination mailbox does not exist, a server MUST return an
    //   error, and MUST NOT automatically create the mailbox.  Unless it
    //   is certain that the destination mailbox can not be created, the
    //   server MUST send the response code "[TRYCREATE]" as the prefix of
    //   the text of the tagged NO response.  This gives a hint to the
    //   client that it can attempt a CREATE command and retry the APPEND
    //   if the CREATE is successful.
    //
    // However, for Sieve fileinto :create, we auto-create the folder per RFC 5490
    //
    //
    // The folder a Sieve script files into can be named by the message
    // itself (e.g. `fileinto "${1}"` with part of a header or address), so
    // it is bounded as a folder created over IMAP is (see on-create.js). A
    // message whose folder cannot be created is kept in INBOX.
    //
    if (!mailbox && session.createFolder) {
      let canCreate = true;
      try {
        validateMailboxPath(path, session.user.locale);
      } catch {
        canCreate = false;
      }

      if (
        canCreate &&
        (await Mailboxes.countDocuments(this, session, {})) >=
          config.maxMailboxes
      )
        canCreate = false;

      if (!canCreate) {
        // (a copy of a message that INBOX already has is not stored twice)
        if (session.sieveCopy) session.checkForExisting = true;
        path = 'INBOX';
        mailbox = await Mailboxes.findOne(this, session, { path });
      }
    }

    if (!mailbox) {
      // Check if this is a Sieve fileinto :create operation
      if (session.createFolder) {
        // Auto-create the mailbox for Sieve fileinto :create
        mailbox = await Mailboxes.create({
          // Virtual helper for Mongoose
          instance: this,
          session,
          path,
          // Default retention (0 = no auto-expunge)
          retention: 0
        });
        this.logger.debug('Auto-created mailbox for Sieve fileinto :create', {
          path,
          mailboxId: mailbox._id
        });

        // tell clients about the new folder, as after an IMAP CREATE
        if (this.server?.notifier)
          this.server.notifier
            .addEntries(this, session, mailbox, {
              command: 'CREATE',
              mailbox: mailbox._id,
              path
            })
            .then(() => this.server.notifier.fire(session.user.alias_id))
            .catch((err) =>
              this.logger.fatal(err, { path, session, resolver: this.resolver })
            );

        sendNotification(this.client, session.user.alias_id, 'mailboxCreated', {
          path,
          mailbox: mailbox._id.toString()
        });

        // send apple push notification (folder list changed)
        sendApn(this.client, session.user.alias_id, path)
          .then()
          .catch((err) =>
            this.logger.fatal(err, { session, resolver: this.resolver })
          );
      } else {
        throw new IMAPError(
          i18n.translate('IMAP_MAILBOX_DOES_NOT_EXIST', session.user.locale),
          {
            imapResponse: 'TRYCREATE'
          }
        );
      }
    }

    //
    // encrypt message if it is not a Draft and user has a public key (either uploaded or via WKD)
    //
    if (!flags.includes('\\Draft')) {
      let publicKey;
      let isArmored = true;

      if (session.user.alias_has_pgp && session.user.alias_public_key)
        publicKey = session.user.alias_public_key;

      // attempt to lookup public key using WKD lookup (similar to `helpers/process-email.js`)
      if (!publicKey && session.user.alias_has_pgp) {
        try {
          const wkd = new WKD(this.resolver, this.client);
          // TODO: pending PR in wkd-client package
          // <https://github.com/openpgpjs/wkd-client/issues/3>
          // <https://github.com/openpgpjs/wkd-client/pull/4>
          const binaryKey = await wkd.lookup({
            email: session.user.username
          });

          // (a page of HTML in place of a key is refused in `helpers/wkd.js`)
          publicKey = await readKey({
            binaryKey
          });

          //
          // validate that the key has encryption-capable subkeys
          // (some domains like kernel.org publish sign-only keys via WKD
          //  for git commit/tag verification, not for email encryption)
          //
          await publicKey.getEncryptionKey();

          isArmored = false;
        } catch (err) {
          if (
            isTimeoutError(err) ||
            err.message === 'fetch failed' ||
            err.message.includes('Direct WKD lookup failed')
          ) {
            this.logger.debug(err);
          } else {
            this.logger.fatal(err);
          }
        }
      }

      if (publicKey) {
        try {
          // NOTE: encryptMessage won't encrypt message if it already is
          raw = await encryptMessage(publicKey, raw, isArmored);

          // Notify user once (30d Redis cache) if their RSA key is < 2048 bits during grace period
          if (encryptMessage.isGracePeriod()) {
            try {
              const keyObj = isArmored
                ? await readKey({
                    armoredKey: publicKey,
                    config: { ignoreMalformedPackets: true }
                  })
                : publicKey;
              const algo = keyObj.getAlgorithmInfo();
              if (algo.algorithm === 'rsaEncryptSign' && algo.bits < 2048) {
                const cacheKey = `pgp_weak_key_notified:${session.user.alias_id}`;
                const cached = await this.client.get(cacheKey);
                if (!cached) {
                  await this.client.set(cacheKey, 'true', 'PX', ms('30d'));
                  email({
                    template: 'alert',
                    message: {
                      to: session.user.owner_full_email,
                      subject: i18n.translate(
                        'PGP_WEAK_KEY_WARNING',
                        session.user.locale
                      )
                    },
                    locals: {
                      message: i18n.translate(
                        'PGP_WEAK_KEY_MESSAGE',
                        session.user.locale,
                        session.user.username,
                        encryptMessage.MIN_RSA_BITS_ENFORCEMENT_DATE.format(
                          'MMMM D, YYYY'
                        )
                      ),
                      locale: session.user.locale
                    }
                  }).catch((err) => this.logger.fatal(err));
                }
              }
            } catch (err) {
              this.logger.debug(err);
            }
          }

          // unset pgp_error_sent_at if it was a date and more than 1h ago
          Aliases.findOneAndUpdate(
            {
              _id: new mongoose.Types.ObjectId(session.user.alias_id),
              domain: new mongoose.Types.ObjectId(session.user.domain_id),
              pgp_error_sent_at: {
                $exists: true,
                $lte: dayjs().subtract(1, 'hour').toDate()
              }
            },
            {
              $unset: {
                pgp_error_sent_at: 1
              }
            }
          )
            .then()
            .catch((err) =>
              this.logger.fatal(err, {
                path,
                flags,
                date,
                session,
                resolver: this.resolver
              })
            );
        } catch (err) {
          this.logger.fatal(err, {
            path,
            flags,
            date,
            session,
            resolver: this.resolver
          });
          if (!isCodeBug(err) && !isRetryableError(err)) {
            // email alias user (only once a day as a reminder) if it was not a code bug
            const now = new Date();
            Aliases.findOneAndUpdate(
              {
                $and: [
                  {
                    _id: new mongoose.Types.ObjectId(session.user.alias_id),
                    domain: new mongoose.Types.ObjectId(session.user.domain_id)
                  },
                  {
                    $or: [
                      {
                        pgp_error_sent_at: {
                          $exists: false
                        }
                      },
                      {
                        pgp_error_sent_at: {
                          $lte: dayjs().subtract(1, 'day').toDate()
                        }
                      }
                    ]
                  }
                ]
              },
              {
                $set: {
                  pgp_error_sent_at: now
                }
              }
            )
              .then((alias) => {
                if (!alias) return;
                // send email here and if error occurred then unset
                email({
                  template: 'alert',
                  message: {
                    to: session.user.owner_full_email,
                    // cc: config.alertsEmail,
                    subject: i18n.translate(
                      'PGP_ENCRYPTION_ERROR',
                      session.user.locale
                    )
                  },
                  locals: {
                    message: `<strong>${session.user.username}</strong> &ndash; ${err.message}`,
                    // message: `<pre><code>${encode(safeStringify(
                    //   parseErr(err),
                    //   null,
                    //   2
                    // ))}</code></pre>`,
                    locale: session.user.locale
                  }
                })
                  .then(() => {
                    Aliases.findOneAndUpdate(alias._id, {
                      $set: {
                        pgp_error_sent_at: new Date()
                      }
                    })
                      .then()
                      .catch((err) =>
                        this.logger.fatal(err, {
                          path,
                          flags,
                          date,
                          session,
                          resolver: this.resolver
                        })
                      );
                  })
                  .catch((err) => {
                    this.logger.fatal(err, {
                      path,
                      flags,
                      date,
                      session,
                      resolver: this.resolver
                    });
                    Aliases.findOneAndUpdate(
                      {
                        _id: new mongoose.Types.ObjectId(session.user.alias_id),
                        domain: new mongoose.Types.ObjectId(
                          session.user.domain_id
                        ),
                        pgp_error_sent_at: now
                      },
                      {
                        $unset: {
                          pgp_error_sent_at: 1
                        }
                      }
                    ).catch((err) =>
                      this.logger.fatal(err, {
                        path,
                        flags,
                        date,
                        session,
                        resolver: this.resolver
                      })
                    );
                  });
              })
              .catch((err) =>
                this.logger.fatal(err, {
                  path,
                  flags,
                  date,
                  session,
                  resolver: this.resolver
                })
              );
          }
        }
      }
    }

    //
    // S/MIME encryption support
    //
    if (
      !flags.includes('\\Draft') &&
      session.user.alias_has_smime &&
      session.user.alias_smime_certificate
    ) {
      try {
        // NOTE: encryptMessageSMIME won't encrypt message if it already is
        raw = await encryptMessageSMIME(
          session.user.alias_smime_certificate,
          raw
        );
        // unset smime_error_sent_at if it was a date and more than 1h ago
        Aliases.findOneAndUpdate(
          {
            _id: new mongoose.Types.ObjectId(session.user.alias_id),
            domain: new mongoose.Types.ObjectId(session.user.domain_id),
            smime_error_sent_at: {
              $exists: true,
              $lte: dayjs().subtract(1, 'hour').toDate()
            }
          },
          {
            $unset: {
              smime_error_sent_at: 1
            }
          }
        )
          .then()
          .catch((err) =>
            this.logger.fatal(err, {
              path,
              flags,
              date,
              session,
              resolver: this.resolver
            })
          );
      } catch (err) {
        this.logger.fatal(err, {
          path,
          flags,
          date,
          session,
          resolver: this.resolver
        });
        if (!isCodeBug(err) && !isRetryableError(err)) {
          // email alias user (only once a day as a reminder) if it was not a code bug
          const now = new Date();
          Aliases.findOneAndUpdate(
            {
              $and: [
                {
                  _id: new mongoose.Types.ObjectId(session.user.alias_id),
                  domain: new mongoose.Types.ObjectId(session.user.domain_id)
                },
                {
                  $or: [
                    {
                      smime_error_sent_at: {
                        $exists: false
                      }
                    },
                    {
                      smime_error_sent_at: {
                        $lte: dayjs().subtract(1, 'day').toDate()
                      }
                    }
                  ]
                }
              ]
            },
            {
              $set: {
                smime_error_sent_at: now
              }
            }
          )
            .then((alias) => {
              if (!alias) return;
              // send email here and if error occurred then unset
              email({
                template: 'alert',
                message: {
                  to: session.user.owner_full_email,
                  subject: i18n.translate(
                    'SMIME_ENCRYPTION_ERROR',
                    session.user.locale
                  )
                },
                locals: {
                  message: `<strong>${session.user.username}</strong> &ndash; ${err.message}`,
                  locale: session.user.locale
                }
              })
                .then(() => {
                  Aliases.findOneAndUpdate(alias._id, {
                    $set: {
                      smime_error_sent_at: new Date()
                    }
                  })
                    .then()
                    .catch((err) =>
                      this.logger.fatal(err, {
                        path,
                        flags,
                        date,
                        session,
                        resolver: this.resolver
                      })
                    );
                })
                .catch((err) => {
                  this.logger.fatal(err, {
                    path,
                    flags,
                    date,
                    session,
                    resolver: this.resolver
                  });
                  Aliases.findOneAndUpdate(
                    {
                      _id: new mongoose.Types.ObjectId(session.user.alias_id),
                      domain: new mongoose.Types.ObjectId(
                        session.user.domain_id
                      ),
                      smime_error_sent_at: now
                    },
                    {
                      $unset: {
                        smime_error_sent_at: 1
                      }
                    }
                  ).catch((err) =>
                    this.logger.fatal(err, {
                      path,
                      flags,
                      date,
                      session,
                      resolver: this.resolver
                    })
                  );
                });
            })
            .catch((err) =>
              this.logger.fatal(err, {
                path,
                flags,
                date,
                session,
                resolver: this.resolver
              })
            );
        }
      }
    }

    const {
      id,
      mimeTree,
      size,
      bodystructure,
      envelope,
      idate,
      hdate,
      msgid,
      subject,
      headers
    } = await this.prepareMessage({
      flags,
      date,
      raw
    });

    //
    // NOTE: this prevents storing duplicate messages
    //
    // (e.g. in case MX server attempts multiple delivery attempts)
    // (and in this case we simply return the already existing message)
    // <https://github.com/nodemailer/wildduck/issues/555>
    //
    //
    // NOTE: this assumes that if a message was received
    //       and it's not in the INBOX, then the user moved it
    //       and so we shouldn't store a duplicate copy
    //

    //
    // NOTE: we pass `false` as an argument here because a sender could
    //       try to send a message from multiple different SMTP providers
    //       (e.g. or in the case they need to do damage control, they would send via another provider)
    //       (and so for ones that went through, we don't want to store them twice)
    //       (note that this is unlike the MX server, which has this set to `true`)
    //
    const fingerprint = getFingerprint(session, headers, mimeTree.body);

    // this is set only via "tmp" command in parse payload
    if (session.checkForExisting || session.checkForExistingInMailbox) {
      // Check all mailboxes except Sent.  A self-sent message can have the
      // same fingerprint as its Sent copy, but it must still reach INBOX.
      // A message added with the API (an import or a retried request) is
      // checked against its own folder only, so a copy in each of several
      // folders (as Gmail's labels export them) is kept. One with no
      // Message-ID of its own is matched by its size too, so another with
      // the same header fields (two alerts in one second) is not taken
      // for it.
      let mailboxQuery;
      if (session.checkForExistingInMailbox) {
        mailboxQuery = {
          mailbox: mailbox._id,
          ...(mimeTree.parsedHeader?.['message-id'] ? {} : { size })
        };
      } else {
        const sentMailboxIds = await Mailboxes.distinct(this, session, '_id', {
          specialUse: '\\Sent'
        });
        if (sentMailboxIds.length > 0)
          mailboxQuery = { mailbox: { $nin: sentMailboxIds } };
      }

      const existingMessage = await Messages.findOne(this, session, {
        fingerprint,
        ...mailboxQuery
      });

      //
      // this typically only happens if we're sending from MX server
      // (sometimes senders will make multiple attempts even if one succeeded)
      //
      if (existingMessage) {
        const response = {
          uidValidity: mailbox.uidValidity,
          uid: existingMessage.uid,
          id: existingMessage._id,
          mailbox: existingMessage.mailbox || mailbox._id,
          mailboxPath: mailbox.path,
          size: existingMessage.size,
          status: 'new',
          // (it was already stored, see `tmp` in `helpers/parse-payload.js`)
          existing: true
        };
        fn(null, true, response);
        return;
      }
    }

    // store reference for cleanup
    mimeTreeData = mimeTree;

    // const maxQuotaPerAlias = await Domains.getMaxQuota(
    //   session.user.domain_id,
    //   session.user.alias_id
    // );

    const exceedsQuota = storageUsed + size > maxQuotaPerAlias;
    if (exceedsQuota)
      throw new IMAPError(
        i18n.translate(
          'IMAP_MAILBOX_MESSAGE_EXCEEDS_QUOTA',
          session.user.locale,
          session.user.username
        ),
        {
          imapResponse: 'OVERQUOTA'
        }
      );

    maildata = this.indexer.getMaildata(mimeTree);

    const results = await Promise.allSettled([
      // store node bodies
      this.indexer.storeNodeBodies(this, session, maildata, mimeTree),

      // get new uid and modsec and return original values
      Mailboxes.findByIdAndUpdate(
        this,
        session,
        mailbox._id,
        {
          $inc: {
            uidNext: 1,
            modifyIndex: 1
          }
        },
        {
          returnDocument: 'before'
        }
      ),

      // get thread ID
      Threads.getThreadId(this, session, subject, mimeTree)
    ]);

    // (only once all are done, so the cleanup below sees each stored body)
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
    mailbox = results[1].value;
    thread = results[2].value;

    if (!mailbox)
      throw new IMAPError(
        i18n.translate('IMAP_MAILBOX_DOES_NOT_EXIST', session.user.locale),
        {
          imapResponse: 'TRYCREATE'
        }
      );

    // TODO: we should instead tokenize this with spamscanner
    // if (maildata.text) {
    //   data.text = splitLines(maildata.text).join('\n');
    //   // if text is longer than max permitted then trim it
    //   if (data.text.length > config.maxPlaintextIndexed)
    //     data.text = data.text.slice(0, Math.max(0, config.maxPlaintextIndexed));
    // }
    // prepare text for indexing
    // parsedContentType {
    //   value: 'multipart/encrypted',
    //   type: 'multipart',
    //   subtype: 'encrypted',
    //   params: {
    //     protocol: 'application/pgp-encrypted',
    //     boundary: 'nm_8dada939f2a140915e5555f58744'
    //   },
    //   hasParams: true
    // }
    const parsedHeader = mimeTree?.parsedHeader || {};
    const parsedContentType = parsedHeader['content-type'];

    //
    // NOTE: encrypted messages should not have text searchable
    //
    const text =
      parsedContentType?.subtype === 'encrypted'
        ? ''
        : (maildata.text || '').slice(0, 1024);

    /*
    console.time(`maildata.text portion ${session.id}`);
    if (maildata.text) {
      console.log('maildata.text', maildata.text);
      //
      // NOTE: without `slice(0, 1MB)` it would output following and cause max callstack exceeded error
      //
      //       > Input length 49999999 is above allowed limit of 16777216. Truncating without ellipsis.
      //
      // replace line breaks for consistency
      text = splitLines(maildata.text.slice(0, 1024)).join(' '); // .trim().slice(0, 1048576); // 1 MB
      // convert and remove unnecessary HTML
      text = convert(text, {
        wordwrap: false,
        selectors: [
          { selector: 'img', format: 'skip' },
          { selector: 'ul', options: { itemPrefix: ' ' } },
          {
            selector: 'a',
            options: { linkBrackets: false }
          }
        ]
      });
      // slice if it's too long
      if (text.length > 1024) text = text.slice(0, 1024);
      // trim it up
      text = text.trim();
    }

    console.timeEnd(`maildata.text portion ${session.id}`);
    */

    //
    // prepare message for creation
    //
    const retention =
      typeof mailbox.retention === 'number' ? mailbox.retention : 0;

    const data = {
      fingerprint,
      mailbox: mailbox._id,
      _id: id,
      root: id,
      exp: retention !== 0,
      rdate: new Date(Date.now() + retention),
      idate,
      hdate,
      flags,
      // Keywords from APPEND (an IMAP client, or a Sieve addflag on delivery)
      // become labels the same way they do on STORE. Without this a message
      // tagged by a webmail filter had the keyword in flags but no label.
      labels: deriveLabelsFromFlags(flags),
      size,
      headers,
      mimeTree,
      envelope,
      bodystructure,
      msgid,
      unseen: !flags.includes('\\Seen'),
      flagged: flags.includes('\\Flagged'),
      undeleted: !flags.includes('\\Deleted'),
      draft: flags.includes('\\Draft'),
      magic: maildata.magic,
      subject,
      copied: false,
      remoteAddress: session.remoteAddress,
      transaction: 'APPEND',
      // raw,
      text
    };

    if (maildata.attachments && maildata.attachments.length > 0)
      data.attachments = maildata.attachments;

    //
    // TODO: explore modseq usage (for journal sorting by modseq uids in ascending order)
    //

    // update message object with mailbox values
    data.uid = mailbox.uidNext;
    data.modseq = mailbox.modifyIndex + 1;

    // store whether searchable or not
    // <https://github.com/nodemailer/wildduck/issues/514>
    data.searchable = !flags.includes('\\Deleted');

    // TODO: notify wildduck about this in GH issues
    // if appending to draft then add draft flag
    if (mailbox.specialUse === '\\Drafts') {
      if (!data.flags.includes('\\Draft')) {
        data.flags.push('\\Draft');
      }

      data.draft = true;
    }

    // store whether junk or not
    data.junk = mailbox.specialUse === '\\Junk';

    data.thread = thread._id;

    // db virtual helper
    data.instance = this;
    // (stored at once or not at all: its UID is taken already, and seconds
    //  later clients may have seen a higher one and would not look for it)
    data.session = { ...session, retries: 0 };

    // store the message
    const message = await Messages.create(data);
    this.logger.debug('message created', {
      message,
      path,
      flags,
      date,
      session
    });

    const response = {
      uidValidity: mailbox.uidValidity,
      uid: message.uid,
      id,
      mailbox: mailbox._id,
      mailboxPath: mailbox.path,
      size,
      status: 'new'
    };

    fn(null, true, response);

    // <https://github.com/zone-eu/wildduck/blob/76f79fd274e62da3dffe8a2aac170ba41aecaa2b/lib/message-handler.js#L607-L618>
    const entry = {
      ignore: session.id,
      // ignore:
      //   session?.selected?.mailbox &&
      //   session.selected.mailbox.toString() === message.mailbox.toString(),
      command: 'EXISTS',
      uid: message.uid,
      mailbox: mailbox._id,
      message: message._id,
      modseq: message.modseq,
      unseen: message.unseen,
      idate: message.idate,
      thread: message.thread
    };

    this.server.notifier
      .addEntries(this, session, response.mailbox, entry)
      .then(() => this.server.notifier.fire(session.user.alias_id))
      .catch((err) =>
        this.logger.fatal(err, { session, resolver: this.resolver })
      );

    // update storage in background
    updateStorageUsed(session.user.alias_id, this.client)
      .then()
      .catch((err) =>
        this.logger.fatal(err, {
          message,
          path,
          flags,
          date,
          session,
          resolver: this.resolver
        })
      );

    // send apple push notification
    sendApn(this.client, session.user.alias_id, path)
      .then()
      .catch((err) =>
        this.logger.fatal(err, { session, resolver: this.resolver })
      );

    // send websocket push notification (enriched payload mirrors GET /v1/messages/:id)
    sendNotification(this.client, session.user.alias_id, 'newMessage', {
      mailbox: path,
      // Set by sync-temporary-mailbox when draining tmp storage into the
      // main DB. The tmp storage delivery already sent a user-visible alert
      // for this message, so this event must stay silent on the push side
      // (websocket clients and data pushes still receive it for cache sync).
      ...(session.suppressPushAlert === true ? { suppressAlert: true } : {}),
      message: {
        id: message._id.toString(),
        root_id: message.root ? message.root.toString() : undefined,
        folder_id: mailbox._id.toString(),
        folder_path: mailbox.path,
        thread_id: message.thread ? message.thread.toString() : undefined,
        header_message_id: message.msgid,
        uid: message.uid,
        modseq: message.modseq,
        flags: message.flags,
        labels: message.labels || [],
        from: parsedHeader.from,
        to: parsedHeader.to,
        cc: parsedHeader.cc,
        bcc: parsedHeader.bcc,
        reply_to: parsedHeader['reply-to'],
        subject: message.subject || '',
        size: message.size > 0 ? message.size : size,
        is_unread: !message.flags.includes('\\Seen'),
        is_flagged: message.flags.includes('\\Flagged'),
        is_deleted: message.flags.includes('\\Deleted'),
        is_draft: message.flags.includes('\\Draft'),
        is_junk: Boolean(message.junk),
        is_encrypted: Boolean(message.is_encrypted),
        is_copied: Boolean(message.copied),
        is_searchable: Boolean(message.searchable),
        is_expired: Boolean(message.exp),
        has_attachment: Boolean(message.ha),
        retention_date: message.rdate,
        internal_date: message.idate,
        header_date: message.hdate,
        remote_address: message.remoteAddress,
        transaction: message.transaction,
        created_at: message.created_at,
        updated_at: message.updated_at,
        // Plain-text snippet for push notification preview (Gmail-style)
        snippet: typeof text === 'string' ? text.slice(0, 256) : '',
        // NOTE: eml omitted to prevent 50 MB Buffer→String copy per message;
        // clients fetch full message on demand via IMAP/API
        object: 'message'
      }
    });

    // Release raw buffer for GC now that it's been written to SQLite
    raw = null;
  } catch (err) {
    // delete attachments if we need to cleanup
    // (the map has the ones that were stored, even if storing another failed)
    const attachmentIds = Object.values(mimeTreeData?.attachmentMap || {});

    if (attachmentIds.length > 0) {
      try {
        await this.attachmentStorage.deleteMany(
          this,
          session,
          attachmentIds,
          maildata.magic
        );
      } catch (err) {
        this.logger.fatal(err, {
          attachmentIds,
          session,
          resolver: this.resolver
        });
      }
    }

    fn(refineAndLogError(err, session, true, this));
  }
}

module.exports = onAppend;
