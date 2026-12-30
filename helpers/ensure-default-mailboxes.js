/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const ms = require('ms');

const Mailboxes = require('#models/mailboxes');
const logger = require('#helpers/logger');
const sendNotification = require('#helpers/send-notification');

//
// RFC 6154 Compliance: Only essential mailboxes are required to persist
// Other special-use mailboxes (Spam, Archive) can be deleted by users
//
// However, on initial setup (when INBOX doesn't exist), we create all default
// mailboxes to provide a complete starting configuration for new users
//
const REQUIRED_PATHS = [
  'INBOX', // Required by IMAP specification
  'Sent Mail', // Essential for storing sent messages
  'Trash', // Essential for deleted messages
  'Drafts' // Essential for draft messages
];

// All default mailboxes created on initial setup
//
// NOTE: only "Spam" is created as the spam folder (\Junk special-use, see
//       `app/models/mailboxes.js`), since two folders for spam confused
//       users and clients (mail filed to "Junk" is stored in "Spam" when there
//       is no "Junk" folder, see `helpers/imap/on-append.js`)
//
const DEFAULT_PATHS = [
  'INBOX',
  'Sent Mail',
  'Spam',
  'Trash',
  'Drafts',
  // NOTE: we explicitly keep out "All Mail" (it's basically a virtual mailbox)
  // 'All Mail',
  'Archive'
];

//
// Ensure all required default mailboxes exist for a session
// This is called after DELETE/RENAME operations and during database initialization
//
// On initial setup (INBOX doesn't exist), creates all DEFAULT_PATHS mailboxes
// After initial setup, only ensures REQUIRED_PATHS exist (allows deletion of optional ones)
//
// INBOX is what says that the setup was done, so it is created last, and
// only once every other folder is there.  A setup that broke off part way
// (the mailbox was busy, a server restarted) is then a setup still to do,
// and is not recorded as checked.  Before, INBOX was created with the others
// and the check was recorded whatever failed, so a mailbox could be left
// with INBOX alone for good: the next check took it for one whose owner had
// deleted Spam and Archive.  A mailbox with INBOX alone is one of those (the
// required folders are created again as soon as one is deleted or renamed),
// so its setup is finished too.
//
async function ensureDefaultMailboxes(instance, session, purgeCache = false) {
  try {
    // Check if we've already verified this recently (cache for 1 day)
    const cacheKey = `folder_check:${session.user.alias_id}`;
    if (!purgeCache) {
      const cached = await instance.client.get(cacheKey);
      if (cached) return false;
    }

    // Get existing paths
    const paths = await Mailboxes.distinct(instance, session, 'path', {});

    // Check if this is initial setup (INBOX doesn't exist)
    const isInitialSetup = !paths.includes('INBOX');

    // On initial setup, create all default mailboxes
    // (and in a mailbox whose setup left it with INBOX alone)
    // Otherwise, only ensure required mailboxes exist
    const pathsToEnsure =
      isInitialSetup || paths.length === 1 ? DEFAULT_PATHS : REQUIRED_PATHS;

    const required = [];
    for (const path of pathsToEnsure) {
      if (!paths.includes(path)) {
        required.push(path);
      }
    }

    if (required.length === 0) {
      await instance.client.set(cacheKey, true, 'PX', ms('7d'));
      return isInitialSetup;
    }

    // NOTE: we don't invoke `onCreate` here or re-use it since it calls `refreshSession`
    //       (and that would lead to unnecessary recursion)
    let failed = false;
    const ensure = (list) =>
      Promise.all(
        list.map(async (path) => {
          try {
            const count = await Mailboxes.countDocuments(instance, session, {
              path
            });

            if (count > 0) return;

            // Use alias retention from session for Trash/Junk mailboxes
            const aliasRetention = session.user.alias_retention || 0;
            const isRetentionPath =
              path === 'Trash' || path === 'Junk' || path === 'Spam';
            const mailbox = await Mailboxes.create({
              // Virtual helper
              instance,
              session,

              path,
              retention:
                isRetentionPath && aliasRetention > 0 ? aliasRetention : 0
            });

            // (the API has no IMAP notifier of its own)
            if (instance.server?.notifier)
              instance.server.notifier
                .addEntries(instance, session, mailbox, {
                  command: 'CREATE',
                  mailbox: mailbox._id,
                  path
                })
                .then(() => {
                  instance.server.notifier.fire(session.user.alias_id);
                })
                .catch((err) =>
                  logger.fatal(err, { session, resolver: instance.resolver })
                );

            // a required folder created again (e.g. Trash after a DELETE or
            // RENAME of it), and not the folders of a new mailbox
            if (!isInitialSetup)
              sendNotification(
                instance.client,
                session.user.alias_id,
                'mailboxCreated',
                {
                  path,
                  mailbox: mailbox._id.toString()
                }
              );
          } catch (err) {
            failed = true;
            logger.fatal(err, { session, resolver: instance.resolver });
          }
        })
      );

    await ensure(required.filter((path) => path !== 'INBOX'));
    if (!failed && required.includes('INBOX')) await ensure(['INBOX']);

    // (checked again at the next open, which sets up what is still missing)
    if (failed) return false;

    await instance.client.set(cacheKey, true, 'PX', ms('7d'));
    return isInitialSetup;
  } catch (err) {
    logger.fatal(err, { session, resolver: instance.resolver });
    return false;
  }
}

ensureDefaultMailboxes.REQUIRED_PATHS = REQUIRED_PATHS;
ensureDefaultMailboxes.DEFAULT_PATHS = DEFAULT_PATHS;

module.exports = ensureDefaultMailboxes;
