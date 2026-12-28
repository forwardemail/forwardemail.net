/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const mongoose = require('mongoose');

const Aliases = require('#models/aliases');
const Domains = require('#models/domains');

//
// Whether a domain has room for a copy of the mailbox of one of its aliases
// (see #575): the copy counts toward the domain's storage like the original
// (as `Aliases.isOverQuota` counts it), so every mailbox of the domain would
// be over quota once it is copied otherwise.
//
// The copy must also fit the clone's own quota, or it could not get any mail.
//
// Resolves with the mailbox's storage used (`size`), the storage left for the
// copy (`left`) and whether it fits (`hasRoom`).
//
async function getCloneQuota(aliasId, cloneId, domainId, locale) {
  // (an ObjectId: the domain's storage is summed with an aggregation)
  const _id = new mongoose.Types.ObjectId(domainId);
  const [alias, storageUsed, maxQuota, maxQuotaPerAlias] = await Promise.all([
    Aliases.findById(aliasId).select('storage_used').lean().exec(),
    Domains.getStorageUsed(_id, locale, true),
    Domains.getMaxQuota(_id, undefined, locale, { pooled: true }),
    Domains.getMaxQuota(_id, String(cloneId), locale)
  ]);
  const size = typeof alias?.storage_used === 'number' ? alias.storage_used : 0;
  return {
    size,
    left: Math.max(0, Math.min(maxQuota - storageUsed, maxQuotaPerAlias)),
    hasRoom: storageUsed + size <= maxQuota && size <= maxQuotaPerAlias
  };
}

module.exports = getCloneQuota;
