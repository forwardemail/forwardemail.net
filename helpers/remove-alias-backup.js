/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const {
  ListObjectsV2Command,
  DeleteObjectCommand,
  DeleteObjectsCommand
} = require('@aws-sdk/client-s3');
const dashify = require('dashify');

const _ = require('#helpers/lodash');
const Aliases = require('#models/aliases');
const Domains = require('#models/domains');
const Users = require('#models/users');
const config = require('#config');
const logger = require('#helpers/logger');
const { defaultS3Client } = require('#helpers/get-s3-client');

/**
 * Remove alias backup files from R2 for a specific alias
 * @param {Object|String} alias - The alias object or alias ID string
 * @param {Object} options - Options object
 * @param {Boolean} options.dryRun - If true, only report what would be deleted without actually deleting
 * @returns {Promise<Array>} Array of deleted file keys (or files that would be deleted in dry run)
 */
async function removeAliasBackup(alias, options = {}) {
  const { dryRun = false } = options;
  let aliasObject = alias;

  // If alias is a string (ID), fetch the full alias object
  if (typeof alias === 'string') {
    aliasObject = await Aliases.findById(alias);
    if (!aliasObject) {
      logger.warn('Alias not found for R2 cleanup', { aliasId: alias });
      return [];
    }
  }

  if (!aliasObject || !aliasObject._id || !aliasObject.storage_location) {
    throw new Error(
      'Valid alias object with _id and storage_location is required'
    );
  }

  //
  // NOTE: We only delete backups from our default (system) S3 storage.
  // We never modify or delete files in a user's custom S3 bucket.
  // Users manage their own custom S3 bucket lifecycle (retention, deletion, etc.).
  //
  const s3 = defaultS3Client;
  const bucket = `${config.env}-${dashify(
    _.camelCase(aliasObject.storage_location)
  )}`;
  const aliasId = aliasObject._id.toString();
  const deletedFiles = [];

  try {
    //
    // List all objects in the bucket that match the alias ID.
    // Default (system) S3 uses flat keys (e.g. "alias_id.sqlite")
    // so prefix-based listing works correctly.
    //
    const matchingFiles = [];
    let continuationToken;

    do {
      const response = await s3.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: aliasId,
          ContinuationToken: continuationToken
        })
      );

      if (response.Contents && response.Contents.length > 0) {
        for (const object of response.Contents) {
          const key = object.Key;

          // Extract the alias ID by removing known extensions
          let extractedAliasId = key;

          // Remove common extensions including SQLite WAL/SHM files
          extractedAliasId = extractedAliasId.replace(
            /\.(sqlite|sqlite-shm|sqlite-wal|zip|gz)$/,
            ''
          );

          // Remove backup suffix if present
          extractedAliasId = extractedAliasId.replace(/-backup$/, '');

          // Remove temp suffix if present (handles -tmp variants)
          extractedAliasId = extractedAliasId.replace(/-tmp$/, '');

          // If the extracted alias ID matches the target alias ID, delete the file
          if (extractedAliasId === aliasId) matchingFiles.push(key);
        }
      }

      continuationToken = response.NextContinuationToken;
    } while (continuationToken);

    if (!dryRun && matchingFiles.length > 0) {
      // S3 DeleteObjects accepts at most 1,000 keys per request.
      for (let index = 0; index < matchingFiles.length; index += 1000) {
        const batch = matchingFiles.slice(index, index + 1000);
        const result = await s3.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: {
              Objects: batch.map((Key) => ({ Key })),
              Quiet: true
            }
          })
        );

        if (result.Errors && result.Errors.length > 0) {
          const err = new Error(
            `Failed to delete ${result.Errors.length} R2 backup file(s)`
          );
          err.failures = result.Errors;
          throw err;
        }
      }
    }

    for (const key of matchingFiles) {
      deletedFiles.push(key);

      logger.info(
        dryRun
          ? 'Would delete R2 backup file (dry run)'
          : 'Deleted R2 backup file',
        {
          bucket,
          key,
          aliasId,
          storageLocation: aliasObject.storage_location,
          dryRun
        }
      );
    }

    return deletedFiles;
  } catch (err) {
    logger.error('Error removing alias backup from R2', {
      error: err,
      aliasId,
      storageLocation: aliasObject.storage_location,
      bucket,
      dryRun
    });
    throw err;
  }
}

/**
 * Remove alias backup files from R2 for multiple aliases
 * @param {Array} aliases - Array of alias objects or alias ID strings
 * @param {Object} options - Options object
 * @param {Boolean} options.dryRun - If true, only report what would be deleted without actually deleting
 * @returns {Promise<Array>} Array of deleted file keys (or files that would be deleted in dry run)
 */
async function removeMultipleAliasBackups(aliases, options = {}) {
  if (!Array.isArray(aliases) || aliases.length === 0) {
    return [];
  }

  const allDeletedFiles = [];

  for (const alias of aliases) {
    try {
      const deletedFiles = await removeAliasBackup(alias, options);
      allDeletedFiles.push(...deletedFiles);
    } catch (err) {
      const aliasId = typeof alias === 'string' ? alias : alias._id?.toString();
      logger.error('Error removing backup for alias', {
        error: err,
        aliasId,
        dryRun: options.dryRun
      });
      // Continue with other aliases even if one fails
    }
  }

  return allDeletedFiles;
}

/**
 * Remove R2 backup files for all aliases belonging to a specific user
 * @param {Object|String} user - The user object or user ID string
 * @param {Object} options - Options object
 * @param {Boolean} options.dryRun - If true, only report what would be deleted without actually deleting
 * @returns {Promise<Array>} Array of deleted file keys (or files that would be deleted in dry run)
 */
async function removeUserAliasBackups(user, options = {}) {
  let userObject = user;

  // If user is a string (ID), fetch the full user object
  if (typeof user === 'string') {
    userObject = await Users.findById(user);
    if (!userObject) {
      logger.warn('User not found for R2 cleanup', { userId: user });
      return [];
    }
  }

  if (!userObject || !userObject._id) {
    throw new Error('Valid user object with _id is required');
  }

  try {
    // Find all domains where this user is a member
    const domainIds = await Domains.distinct('_id', {
      members: {
        $elemMatch: {
          user: userObject._id
        }
      }
    });

    if (domainIds.length === 0) {
      logger.info('No domains found for user R2 cleanup', {
        userId: userObject._id,
        dryRun: options.dryRun
      });
      return [];
    }

    // Find all aliases in those domains
    const aliases = await Aliases.find({
      domain: { $in: domainIds }
    });

    if (aliases.length === 0) {
      logger.info('No aliases found for user R2 cleanup', {
        userId: userObject._id,
        dryRun: options.dryRun
      });
      return [];
    }

    logger.info(
      options.dryRun
        ? 'Would remove R2 backups for user aliases (dry run)'
        : 'Removing R2 backups for user aliases',
      {
        userId: userObject._id,
        aliasCount: aliases.length,
        dryRun: options.dryRun
      }
    );

    return await removeMultipleAliasBackups(aliases, options);
  } catch (err) {
    logger.error('Error removing user alias backups from R2', {
      error: err,
      userId: userObject._id,
      dryRun: options.dryRun
    });
    throw err;
  }
}

/**
 * Find and remove orphaned backup files from R2 that don't correspond to existing aliases
 * Also removes backups for aliases without IMAP enabled
 * @param {String} storageLocation - The storage location to clean up
 * @param {Object} options - Options object
 * @param {Boolean} options.dryRun - If true, only report what would be deleted without actually deleting
 * @returns {Promise<Object>} Object containing deleted files and statistics
 */
async function cleanupOrphanedBackups(storageLocation, options = {}) {
  const { dryRun = false } = options;

  if (!storageLocation) {
    throw new Error('storageLocation is required');
  }

  // Use the same bucket construction pattern as worker.js
  const bucket = `${config.env}-${dashify(_.camelCase(storageLocation))}`;
  const deletedFiles = [];
  const aliasIds = new Set();

  try {
    // List all objects in the bucket
    let continuationToken;

    do {
      const listCommand = new ListObjectsV2Command({
        Bucket: bucket,
        ContinuationToken: continuationToken
      });

      // NOTE: cleanupOrphanedBackups operates on the default (system) S3 storage
      // since it iterates by storage_location, not by domain.
      // Domains with custom S3 manage their own bucket lifecycle.
      const response = await defaultS3Client.send(listCommand);

      if (response.Contents && response.Contents.length > 0) {
        // Extract alias IDs from all files
        for (const object of response.Contents) {
          const key = object.Key;
          const filename = key.split('/').pop() || key;

          // Extract alias ID from filename - handle all SQLite file patterns
          let extractedAliasId = filename;

          // Remove common extensions including SQLite WAL/SHM files
          extractedAliasId = extractedAliasId.replace(
            /\.(sqlite|sqlite-shm|sqlite-wal|zip|gz)$/,
            ''
          );

          // Remove backup suffix if present
          extractedAliasId = extractedAliasId.replace(/-backup$/, '');

          // Remove temp suffix if present (handles -tmp variants)
          extractedAliasId = extractedAliasId.replace(/-tmp$/, '');

          // Only add if it looks like a valid ObjectId (24 hex characters)
          if (/^[\da-fA-F]{24}$/.test(extractedAliasId)) {
            aliasIds.add(extractedAliasId);
          }
        }
      }

      continuationToken = response.NextContinuationToken;
    } while (continuationToken);

    if (aliasIds.size === 0) {
      return {
        deletedFiles: [],
        totalFiles: 0,
        orphanedFiles: 0,
        bannedUserFiles: 0,
        removedUserFiles: 0,
        nonImapFiles: 0
      };
    }

    // Use cursor-based approach to check each alias and its user status
    const validAliasIds = new Set();
    const bannedUserAliasIds = new Set();
    const removedUserAliasIds = new Set();
    const nonImapAliasIds = new Set();

    const checkAlias = async (alias) => {
      const aliasId = alias._id.toString();

      if (!alias.domain || !alias.domain.members) {
        // Orphaned alias (no domain or members)
        return;
      }

      // Check if alias has IMAP enabled - if not, mark for deletion
      if (!alias.has_imap) {
        nonImapAliasIds.add(aliasId);
        logger.info('Found alias without IMAP enabled for R2 cleanup', {
          aliasId,
          aliasName: alias.name,
          storageLocation,
          dryRun
        });
        return;
      }

      let hasValidUser = false;
      let hasBannedUser = false;
      let hasRemovedUser = false;

      // Check all users in the domain
      for (const member of alias.domain.members) {
        if (member.user) {
          const { user } = member;

          // Check if user is banned
          if (user[config.userFields.isBanned] === true) {
            hasBannedUser = true;
            continue;
          }

          // Check if user is removed
          if (user[config.userFields.isRemoved] === true) {
            hasRemovedUser = true;
            continue;
          }

          // User is valid (not banned or removed)
          hasValidUser = true;
        }
      }

      // Categorize the alias based on user status
      if (hasValidUser) {
        validAliasIds.add(aliasId);
      } else if (hasBannedUser) {
        bannedUserAliasIds.add(aliasId);
      } else if (hasRemovedUser) {
        removedUserAliasIds.add(aliasId);
      }
      // If none of the above, it's orphaned (will be handled below)
    };

    //
    // Process aliases in batches (one `$in` with every alias id of the
    // bucket passes the 16 MB limit of a query near 800K ids) and read only
    // the fields used above
    //
    for (const ids of _.chunk([...aliasIds], 1000)) {
      const cursor = Aliases.find({
        _id: { $in: ids },
        storage_location: storageLocation
      })
        .select('_id name has_imap domain')
        .populate({
          path: 'domain',
          select: 'members',
          populate: {
            path: 'members.user',
            model: 'User',
            select: `${config.userFields.isBanned} ${config.userFields.isRemoved}`
          }
        })
        .lean()
        .cursor();

      await cursor.eachAsync(checkAlias);
    }

    // Find orphaned alias IDs (not in any category)
    const orphanedAliasIds = [...aliasIds].filter(
      (id) =>
        !validAliasIds.has(id) &&
        !bannedUserAliasIds.has(id) &&
        !removedUserAliasIds.has(id) &&
        !nonImapAliasIds.has(id)
    );

    // Combine all IDs that should be deleted (orphaned + banned + removed + non-IMAP)
    const aliasIdsToDelete = [
      ...orphanedAliasIds,
      ...bannedUserAliasIds,
      ...removedUserAliasIds,
      ...nonImapAliasIds
    ];

    logger.info(
      dryRun
        ? 'Found alias IDs to delete from R2 (dry run)'
        : 'Found alias IDs to delete from R2',
      {
        bucket,
        storageLocation,
        totalAliasIds: aliasIds.size,
        validAliasIds: validAliasIds.size,
        orphanedAliasIds: orphanedAliasIds.length,
        bannedUserAliasIds: bannedUserAliasIds.size,
        removedUserAliasIds: removedUserAliasIds.size,
        nonImapAliasIds: nonImapAliasIds.size,
        totalToDelete: aliasIdsToDelete.length,
        dryRun
      }
    );

    // Delete files for all categories of aliases to be removed
    for (const aliasIdToDelete of aliasIdsToDelete) {
      try {
        // List files for this specific alias ID
        const listCommand = new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: aliasIdToDelete
        });

        const response = await defaultS3Client.send(listCommand);

        if (response.Contents && response.Contents.length > 0) {
          for (const object of response.Contents) {
            const key = object.Key;
            const filename = key.split('/').pop() || key;

            // Extract alias ID from filename - handle all SQLite file patterns
            let extractedAliasId = filename;

            // Remove common extensions including SQLite WAL/SHM files
            extractedAliasId = extractedAliasId.replace(
              /\.(sqlite|sqlite-shm|sqlite-wal|zip|gz)$/,
              ''
            );

            // Remove backup suffix if present
            extractedAliasId = extractedAliasId.replace(/-backup$/, '');

            // Remove temp suffix if present (handles -tmp variants)
            extractedAliasId = extractedAliasId.replace(/-tmp$/, '');

            // Only delete if it matches the alias ID to delete
            if (extractedAliasId === aliasIdToDelete) {
              if (!dryRun) {
                const deleteCommand = new DeleteObjectCommand({
                  Bucket: bucket,
                  Key: key
                });

                await defaultS3Client.send(deleteCommand);
              }

              deletedFiles.push(key);

              let reason = 'orphaned';
              if (bannedUserAliasIds.has(aliasIdToDelete)) {
                reason = 'banned user';
              } else if (removedUserAliasIds.has(aliasIdToDelete)) {
                reason = 'removed user';
              } else if (nonImapAliasIds.has(aliasIdToDelete)) {
                reason = 'imap not enabled';
              }

              logger.info(
                dryRun
                  ? 'Would delete R2 backup file (dry run)'
                  : 'Deleted R2 backup file',
                {
                  bucket,
                  key,
                  aliasId: aliasIdToDelete,
                  storageLocation,
                  reason,
                  dryRun
                }
              );
            }
          }
        }
      } catch (err) {
        logger.error('Error removing backup file', {
          error: err,
          aliasId: aliasIdToDelete,
          storageLocation,
          bucket,
          dryRun
        });
      }
    }

    return {
      deletedFiles,
      totalFiles: aliasIds.size,
      orphanedFiles: orphanedAliasIds.length,
      bannedUserFiles: bannedUserAliasIds.size,
      removedUserFiles: removedUserAliasIds.size,
      nonImapFiles: nonImapAliasIds.size
    };
  } catch (err) {
    logger.error('Error cleaning up orphaned backups from R2', {
      error: err,
      storageLocation,
      bucket,
      dryRun
    });
    throw err;
  }
}

module.exports = {
  removeAliasBackup,
  removeMultipleAliasBackups,
  removeUserAliasBackups,
  cleanupOrphanedBackups
};
