/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// Only the backups of the alias that is removed, or of aliases that are gone,
// are deleted from our S3 storage.
//

const mongoose = require('mongoose');
const sinon = require('sinon');
const test = require('ava');

const utils = require('../utils');

const { defaultS3Client } = require('#helpers/get-s3-client');
const {
  cleanupOrphanedBackups,
  removeAliasBackup
} = require('#helpers/remove-alias-backup');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);

// a bucket of `keys`, listed a page of two at a time
function stubBucket(t, keys) {
  const deleted = [];
  const stub = sinon
    .stub(defaultS3Client, 'send')
    .callsFake(async ({ constructor, input }) => {
      if (constructor.name === 'ListObjectsV2Command') {
        const start = Number(input.ContinuationToken || 0);
        const matches = keys.filter((key) =>
          key.startsWith(input.Prefix || '')
        );
        return {
          Contents: matches.slice(start, start + 2).map((Key) => ({ Key })),
          NextContinuationToken:
            start + 2 < matches.length ? String(start + 2) : undefined
        };
      }

      if (constructor.name === 'DeleteObjectsCommand')
        deleted.push(...input.Delete.Objects.map((object) => object.Key));
      else if (constructor.name === 'DeleteObjectCommand')
        deleted.push(input.Key);
      else throw new Error(`Unexpected command ${constructor.name}`);
      return {};
    });
  t.teardown(() => stub.restore());
  return deleted;
}

test.serial('removes every backup of an alias and nothing else', async (t) => {
  const _id = new mongoose.Types.ObjectId();
  const own = [
    `${_id}.sqlite`,
    `${_id}.sqlite-wal`,
    `${_id}-backup.sqlite`,
    `${_id}.zip`
  ];
  const deleted = stubBucket(t, [
    ...own,
    `${_id}-other.sqlite`,
    `${new mongoose.Types.ObjectId()}.sqlite`
  ]);
  const alias = { _id, storage_location: 'storage_do_1' };

  t.deepEqual(await removeAliasBackup(alias, { dryRun: true }), own);
  t.deepEqual(deleted, []);
  t.deepEqual(await removeAliasBackup(alias), own);
  t.deepEqual(deleted, own);
});

test.serial('cleans up the backups of aliases that are gone', async (t) => {
  const gone = `${new mongoose.Types.ObjectId()}.sqlite`;
  const deleted = stubBucket(t, ['notes.txt', 'other/readme.sqlite', gone]);

  let result = await cleanupOrphanedBackups('storage_do_1', { dryRun: true });
  t.deepEqual(result.deletedFiles, [gone]);
  t.deepEqual(deleted, []);
  result = await cleanupOrphanedBackups('storage_do_1');
  t.is(result.orphanedFiles, 1);
  t.deepEqual(deleted, [gone]);
});
