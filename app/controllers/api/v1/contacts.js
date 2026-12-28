/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const Boom = require('@hapi/boom');
const ObjectID = require('bson-objectid');
const { boolean } = require('boolean');
const isSANB = require('is-string-and-not-blank');
const isEmail = require('#helpers/is-email');

const AddressBooks = require('#models/address-books');
const Aliases = require('#models/aliases');
const Contacts = require('#models/contacts');
const _ = require('#helpers/lodash');
const config = require('#config');
const ensureDefaultAddressBook = require('#helpers/ensure-default-address-book');
const i18n = require('#helpers/i18n');
const { sendApnContacts } = require('#helpers/send-apn');
const sendNotification = require('#helpers/send-notification');
const setPaginationHeaders = require('#helpers/set-pagination-headers');
const updateStorageUsed = require('#helpers/update-storage-used');
const xmlHelpers = require('#helpers/carddav-xml');

function json(contact) {
  // Transform contact data for API response
  const object = {
    //
    // NOTE: we use `contact_id` as the `id` instead of `_id` from our database
    //       (since CardDAV can have arbitrary ID's from clients)
    //
    id: contact.contact_id,
    uid: contact.uid,
    full_name: contact.fullName,
    content: contact.content,
    etag: contact.etag,
    is_group: contact.isGroup,
    emails: contact.emails,
    phone_numbers: contact.phoneNumbers,
    created_at: contact.created_at,
    updated_at: contact.updated_at,
    object: 'contact'
  };

  return object;
}

//
// Set the name, emails, phone numbers and addresses of a vCard to those given,
// and keep every other line of it (photo, notes, birthday, ...) as it is.
// What did not change from the stored `contact` keeps its line too, with the
// labels and name parts that these fields do not have.
//
function setVCardFields(content, fields, contact = {}) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  // (a line that starts with a space or tab continues the one before it)
  let lines = content.replace(/\r\n?/g, '\n').split(/\n(?![ \t])/);
  const added = [];

  const replace = (name, values, isKept = () => false) => {
    const kept = new Set();
    lines = lines.filter((line) => {
      const [, property, value] =
        line
          .replace(/\n[ \t]/g, '')
          .match(/^(?:[^.:;]+\.)?([^:;]+)(?:;[^:]*)?:(.*)$/) || [];
      if (property?.toUpperCase() !== name) return true;
      if (kept.has(value) || !isKept(value)) return false;
      kept.add(value);
      return true;
    });
    for (const [params, value] of values) {
      if (!kept.has(value)) added.push(`${name}${params}:${value}`);
    }
  };

  // N (structured name) is REQUIRED in vCard 3.0; without it
  // strict clients such as macOS Contacts may silently reject
  // the contact or fail to display it during sync.
  if (fields.full_name !== undefined && fields.full_name !== contact.fullName) {
    const nameParts = fields.full_name.trim().split(/\s+/);
    const lastName = nameParts.length > 1 ? nameParts.pop() : '';
    replace('FN', [['', fields.full_name]]);
    replace('N', [['', `${lastName};${nameParts.join(' ')};;;`]]);
  }

  const rev = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  replace('REV', [['', rev]]);

  const replaceList = (name, defaultType, list, previous = []) =>
    replace(
      name,
      list.map(({ value, type }) => [`;TYPE=${type || defaultType}`, value]),
      (value) =>
        list.some(
          (item) =>
            item.value === value &&
            previous.some(
              (old) =>
                old.value === value && (!item.type || item.type === old.type)
            )
        )
    );
  if (fields.emails)
    replaceList('EMAIL', 'INTERNET', fields.emails, contact.emails);
  if (fields.phone_numbers)
    replaceList('TEL', 'CELL', fields.phone_numbers, contact.phoneNumbers);

  if (fields.addresses) {
    const escape = (string = '') =>
      string.replace(/[\\,;]/g, '\\$&').replace(/\r?\n/g, '\\n');
    replace(
      'ADR',
      fields.addresses.map((address) => [
        `;TYPE=${address.type || 'HOME'}`,
        `;;${[
          address.street,
          address.city,
          address.state,
          address.postalCode,
          address.country
        ]
          .map((part) => escape(part))
          .join(';')}`
      ])
    );
  }

  const end = lines.findLastIndex((line) => /^end:vcard/i.test(line));
  lines.splice(end === -1 ? lines.length : end, 0, ...added);
  return lines.join('\n').replace(/\n/g, eol);
}

//
// The fields to index for a contact saved with a vCard: its emails and phone
// numbers, with the type given for them in the body if any (a client may send
// only some of them next to it), and those that are only in the body.
//
function getIndexedFields(body) {
  const fields = xmlHelpers.getContactFields(
    xmlHelpers.parseVCard(body.content)
  );
  const merge = (list, given = []) => [
    ...list.map(
      (item) => given.find(({ value }) => value === item.value) || item
    ),
    ...given.filter(({ value }) => !list.some((item) => item.value === value))
  ];
  return {
    fullName: body.full_name || fields.fullName,
    emails: merge(fields.emails, body.emails),
    phoneNumbers: merge(fields.phoneNumbers, body.phone_numbers)
  };
}

async function getDefaultAddressBook(ctx) {
  // Find the default address book
  let addressBook = await AddressBooks.findOne(
    ctx.instance,
    ctx.state.session,
    { address_book_id: 'default' }
  );

  //
  // TODO: we need to make it so users can set a "default"
  //       which would make it so ensureDefaultAddressBook
  //       and this function (and anywhere else) uses this
  //       (e.g. `is_default_address_book = true`)
  //       which would strictly be for API and programmatic acccess
  //

  // Lookup earliest created address book if user deleted "default"
  if (!addressBook) {
    const addressBooks = await AddressBooks.find(
      ctx.instance,
      ctx.state.session,
      {},
      {},
      {
        sort: 'created_at'
      }
    );
    if (addressBooks.length > 0) addressBook = addressBooks[0];
  }

  return addressBook;
}

async function list(ctx) {
  await ensureDefaultAddressBook.call(ctx.instance, ctx);

  // Find the default address book
  const addressBook = await getDefaultAddressBook(ctx);
  if (!addressBook)
    throw Boom.notFound(ctx.translateError('ADDRESS_BOOK_DOES_NOT_EXIST'));

  const query = {
    address_book: addressBook._id
  };

  //
  // Fetch all contacts for the address book and filter soft-deleted ones
  // in memory BEFORE applying pagination. This ensures:
  // 1. Accurate total count (not skewed by deleted contacts on other pages)
  // 2. Consistent page sizes (no pages with fewer items due to post-filter removal)
  // 3. All active contacts are discoverable regardless of pagination settings
  //
  // NOTE: we filter deleted_at in JS because SQLite does not support $or/$exists
  //       and json-sql-enhanced generates `= null` instead of `IS NULL`
  //
  const allContacts = await Contacts.find(
    ctx.instance,
    ctx.state.session,
    query,
    {},
    {
      sort: { created_at: -1 }
    }
  );

  // Filter out soft-deleted contacts and deduplicate by UID.
  // Duplicates (same UID, different contact_id) can exist from
  // historical sync issues; only show the earliest-created one.
  const seenUids = new Set();
  const activeContacts = Array.isArray(allContacts)
    ? allContacts
        .filter((contact) => !contact.deleted_at)
        .filter((contact) => {
          if (!contact.uid) return true;
          if (seenUids.has(contact.uid)) return false;
          seenUids.add(contact.uid);
          return true;
        })
    : [];

  // Apply pagination in memory after filtering
  const itemCount = activeContacts.length;
  const { limit } = ctx.query;
  const offset = ctx.paginate.skip;
  const paginatedContacts = activeContacts.slice(offset, offset + limit);
  const pageCount = Math.ceil(itemCount / limit);

  // Set pagination headers
  setPaginationHeaders(
    ctx,
    pageCount,
    ctx.query.page,
    paginatedContacts.length,
    itemCount
  );

  ctx.body = paginatedContacts.map((contact) => json(contact));
}

async function create(ctx) {
  const { body } = ctx.request;

  // Validate request body exists and is an object
  if (!_.isObject(body)) {
    throw Boom.badRequest(ctx.translateError('INVALID_REQUEST_BODY'));
  }

  // (`phones` is an alias of `phone_numbers`)
  body.phone_numbers ??= body.phones;

  // Validate required fields
  if (!body.content && !body.full_name) {
    throw Boom.badRequest(
      ctx.translateError('CONTACT_FULLNAME_OR_CONTENT_REQUIRED')
    );
  }

  // Validate fullName if provided
  if (body.full_name !== undefined && !isSANB(body.full_name)) {
    throw Boom.badRequest(ctx.translateError('CONTACT_FULLNAME_INVALID'));
  }

  // Validate content if provided
  if (body.content !== undefined && !isSANB(body.content)) {
    throw Boom.badRequest(ctx.translateError('CONTACT_CONTENT_INVALID'));
  }

  // Validate contact_id if provided
  if (body.contact_id !== undefined && !isSANB(body.contact_id)) {
    throw Boom.badRequest(ctx.translateError('CONTACT_ID_INVALID'));
  }

  // Validate uid if provided
  if (body.uid !== undefined && !isSANB(body.uid)) {
    throw Boom.badRequest(ctx.translateError('CONTACT_UID_INVALID'));
  }

  // Validate emails array if provided
  if (body.emails !== undefined) {
    if (!Array.isArray(body.emails)) {
      throw Boom.badRequest(ctx.translateError('CONTACT_EMAILS_MUST_BE_ARRAY'));
    }

    for (const email of body.emails) {
      if (!_.isObject(email)) {
        throw Boom.badRequest(
          ctx.translateError('CONTACT_EMAIL_MUST_BE_OBJECT')
        );
      }

      if (!isSANB(email.value) || !isEmail(email.value)) {
        throw Boom.badRequest(ctx.translateError('CONTACT_EMAIL_INVALID'));
      }

      if (email.type !== undefined && !isSANB(email.type)) {
        throw Boom.badRequest(ctx.translateError('CONTACT_EMAIL_TYPE_INVALID'));
      }
    }
  }

  // Validate phone numbers array if provided
  if (body.phone_numbers !== undefined) {
    if (!Array.isArray(body.phone_numbers)) {
      throw Boom.badRequest(ctx.translateError('CONTACT_PHONES_MUST_BE_ARRAY'));
    }

    for (const phone of body.phone_numbers) {
      if (!_.isObject(phone)) {
        throw Boom.badRequest(
          ctx.translateError('CONTACT_PHONE_MUST_BE_OBJECT')
        );
      }

      if (!isSANB(phone.value)) {
        throw Boom.badRequest(ctx.translateError('CONTACT_PHONE_INVALID'));
      }

      if (phone.type !== undefined && !isSANB(phone.type)) {
        throw Boom.badRequest(ctx.translateError('CONTACT_PHONE_TYPE_INVALID'));
      }
    }
  }

  // Validate addresses array if provided
  if (body.addresses !== undefined) {
    if (!Array.isArray(body.addresses)) {
      throw Boom.badRequest(
        ctx.translateError('CONTACT_ADDRESSES_MUST_BE_ARRAY')
      );
    }

    for (const address of body.addresses) {
      if (!_.isObject(address)) {
        throw Boom.badRequest(
          ctx.translateError('CONTACT_ADDRESS_MUST_BE_OBJECT')
        );
      }

      if (address.street !== undefined && !isSANB(address.street)) {
        throw Boom.badRequest(
          ctx.translateError('CONTACT_ADDRESS_STREET_INVALID')
        );
      }

      if (address.city !== undefined && !isSANB(address.city)) {
        throw Boom.badRequest(
          ctx.translateError('CONTACT_ADDRESS_CITY_INVALID')
        );
      }

      if (address.state !== undefined && !isSANB(address.state)) {
        throw Boom.badRequest(
          ctx.translateError('CONTACT_ADDRESS_STATE_INVALID')
        );
      }

      if (address.postalCode !== undefined && !isSANB(address.postalCode)) {
        throw Boom.badRequest(
          ctx.translateError('CONTACT_ADDRESS_POSTAL_CODE_INVALID')
        );
      }

      if (address.country !== undefined && !isSANB(address.country)) {
        throw Boom.badRequest(
          ctx.translateError('CONTACT_ADDRESS_COUNTRY_INVALID')
        );
      }

      if (address.type !== undefined && !isSANB(address.type)) {
        throw Boom.badRequest(
          ctx.translateError('CONTACT_ADDRESS_TYPE_INVALID')
        );
      }
    }
  }

  // check if over quota
  const { isOverQuota } = await Aliases.isOverQuota(
    {
      id: ctx.state.session.user.alias_id,
      domain: ctx.state.session.user.domain_id,
      locale: ctx.locale
    },
    0,
    ctx.client
  );
  if (isOverQuota)
    throw Boom.forbidden(i18n.translate('IMAP_MAILBOX_OVER_QUOTA', ctx.locale));

  await ensureDefaultAddressBook.call(ctx.instance, ctx);

  // Find the default address book
  const addressBook = await getDefaultAddressBook(ctx);
  if (!addressBook)
    throw Boom.notFound(ctx.translateError('ADDRESS_BOOK_DOES_NOT_EXIST'));

  const contactId = body.contact_id || new ObjectID().toString();
  const uid = body.uid || new ObjectID().toString();

  // Generate vCard content if not provided
  let vCardContent = body.content;
  if (vCardContent) {
    // Parse vCard to extract fullName for indexing
    // This also derives FN from N if FN is missing
    const fields = getIndexedFields(body);
    body.full_name = fields.fullName;
    body.emails = fields.emails;
    body.phone_numbers = fields.phoneNumbers;
  } else {
    vCardContent = setVCardFields(
      `BEGIN:VCARD
VERSION:3.0
PRODID:-//Forward Email//EN
UID:${uid}
END:VCARD`,
      body
    );
  }

  // Generate ETag
  const etag = xmlHelpers.generateETag(vCardContent);

  // Find-before-write: check if a contact with this contact_id already exists
  // (including soft-deleted). The UNIQUE compound index on (address_book, contact_id)
  // means a create would fail if a soft-deleted row exists. Resurrect instead.
  const existingContact = await Contacts.findOne(
    ctx.instance,
    ctx.state.session,
    {
      address_book: addressBook._id,
      contact_id: contactId
    }
  );

  let contact;
  let wsEvent;

  if (existingContact) {
    if (!existingContact.deleted_at) {
      // Active contact with same contact_id already exists
      throw Boom.conflict(ctx.translateError('CONTACT_ALREADY_EXISTS'));
    }

    // Resurrect soft-deleted contact
    existingContact.deleted_at = null;
    existingContact.uid = uid;
    existingContact.content = vCardContent;
    existingContact.etag = etag;
    existingContact.fullName = body.full_name || '';
    existingContact.isGroup = boolean(body.is_group);
    existingContact.emails = body.emails || [];
    existingContact.phoneNumbers = body.phone_numbers || [];

    // db virtual helper
    existingContact.instance = ctx.instance;
    existingContact.session = ctx.state.session;
    existingContact.isNew = false;

    await existingContact.save();
    contact = existingContact;
    wsEvent = 'contactUpdated';
  } else {
    contact = await Contacts.create({
      // db virtual helper
      instance: ctx.instance,
      session: ctx.state.session,

      // contact data
      address_book: addressBook._id,
      contact_id: contactId,
      uid,
      content: vCardContent,
      etag,
      fullName: body.full_name || '',
      isGroup: boolean(body.is_group),
      emails: body.emails || [],
      phoneNumbers: body.phone_numbers || []
    });
    wsEvent = 'contactCreated';
  }

  // Update address book sync token so CardDAV clients detect the change
  addressBook.instance = ctx.instance;
  addressBook.session = ctx.state.session;
  addressBook.isNew = false;
  // Add 1ms to ensure the token timestamp is strictly after the
  // contact's updated_at so that the next sync-collection with
  // $gte does not re-report this contact as a change.
  addressBook.synctoken = `${config.urls.web}/ns/sync-token/${Date.now() + 1}`;
  await addressBook.save();

  // Set ETag header
  ctx.set('ETag', etag);

  ctx.body = json(contact);

  // Send apple push notification for contacts sync
  sendApnContacts(ctx.client, ctx.state.session.user.alias_id)
    .then()
    .catch((err) => ctx.logger.fatal(err));

  // Send websocket push notification
  sendNotification(ctx.client, ctx.state.session.user.alias_id, wsEvent, {
    contact: {
      contactId,
      addressBookId: addressBook._id.toString(),
      fullName: body.full_name || '',
      content: vCardContent,
      etag,
      object: 'contact'
    }
  });

  // Update storage in background (contacts contribute to storage usage)
  updateStorageUsed(ctx.state.session.user.alias_id, ctx.client)
    .then()
    .catch((err) =>
      ctx.logger.fatal(err, { contact, session: ctx.state.session })
    );
}

async function retrieve(ctx) {
  // Validate params object exists
  if (!_.isObject(ctx.params)) {
    throw Boom.badRequest(ctx.translateError('INVALID_PARAMS'));
  }

  // Validate contact ID parameter
  if (!isSANB(ctx.params.id)) {
    throw Boom.badRequest(ctx.translateError('CONTACT_ID_REQUIRED'));
  }

  // Validate contact ID format
  // if (!ObjectID.isValid(ctx.params.id)) {
  //   throw Boom.badRequest(ctx.translateError('CONTACT_INVALID_ID'));
  // }

  await ensureDefaultAddressBook.call(ctx.instance, ctx);

  // Find the default address book
  const addressBook = await getDefaultAddressBook(ctx);
  if (!addressBook)
    throw Boom.notFound(ctx.translateError('ADDRESS_BOOK_DOES_NOT_EXIST'));

  const contact = await Contacts.findOne(ctx.instance, ctx.state.session, {
    contact_id: ctx.params.id,
    address_book: addressBook._id
  });

  // Return 404 for non-existent or soft-deleted contacts
  if (!contact || contact.deleted_at) {
    throw Boom.notFound(ctx.translateError('CONTACT_DOES_NOT_EXIST'));
  }

  // Set ETag header
  if (contact.etag) {
    ctx.set('ETag', contact.etag);
  }

  ctx.body = json(contact);
}

async function update(ctx) {
  const { body } = ctx.request;

  // Validate params object exists
  if (!_.isObject(ctx.params)) {
    throw Boom.badRequest(ctx.translateError('INVALID_PARAMS'));
  }

  // Validate contact ID parameter
  if (!isSANB(ctx.params.id)) {
    throw Boom.badRequest(ctx.translateError('CONTACT_ID_REQUIRED'));
  }

  // Validate contact ID format
  // if (!ObjectID.isValid(ctx.params.id)) {
  //   throw Boom.badRequest(ctx.translateError('CONTACT_INVALID_ID'));
  // }

  // Validate request body exists and is an object
  if (!_.isObject(body)) {
    throw Boom.badRequest(ctx.translateError('INVALID_REQUEST_BODY'));
  }

  // (`phones` is an alias of `phone_numbers`)
  body.phone_numbers ??= body.phones;

  // Validate at least one field is provided for update
  if (
    !body.content &&
    !body.full_name &&
    !body.emails &&
    !body.phone_numbers &&
    !body.addresses &&
    body.is_group === undefined
  ) {
    throw Boom.badRequest(ctx.translateError('CONTACT_UPDATE_FIELDS_REQUIRED'));
  }

  // Validate fullName if provided
  if (body.full_name !== undefined && !isSANB(body.full_name)) {
    throw Boom.badRequest(ctx.translateError('CONTACT_FULLNAME_INVALID'));
  }

  // Validate content if provided
  if (body.content !== undefined && !isSANB(body.content)) {
    throw Boom.badRequest(ctx.translateError('CONTACT_CONTENT_INVALID'));
  }

  // Validate emails array if provided
  if (body.emails !== undefined) {
    if (!Array.isArray(body.emails)) {
      throw Boom.badRequest(ctx.translateError('CONTACT_EMAILS_MUST_BE_ARRAY'));
    }

    for (const email of body.emails) {
      if (!_.isObject(email)) {
        throw Boom.badRequest(
          ctx.translateError('CONTACT_EMAIL_MUST_BE_OBJECT')
        );
      }

      if (!isSANB(email.value) || !isEmail(email.value)) {
        throw Boom.badRequest(ctx.translateError('CONTACT_EMAIL_INVALID'));
      }

      if (email.type !== undefined && !isSANB(email.type)) {
        throw Boom.badRequest(ctx.translateError('CONTACT_EMAIL_TYPE_INVALID'));
      }
    }
  }

  // Validate phone numbers array if provided
  if (body.phone_numbers !== undefined) {
    if (!Array.isArray(body.phone_numbers)) {
      throw Boom.badRequest(ctx.translateError('CONTACT_PHONES_MUST_BE_ARRAY'));
    }

    for (const phone of body.phone_numbers) {
      if (!_.isObject(phone)) {
        throw Boom.badRequest(
          ctx.translateError('CONTACT_PHONE_MUST_BE_OBJECT')
        );
      }

      if (!isSANB(phone.value)) {
        throw Boom.badRequest(ctx.translateError('CONTACT_PHONE_INVALID'));
      }

      if (phone.type !== undefined && !isSANB(phone.type)) {
        throw Boom.badRequest(ctx.translateError('CONTACT_PHONE_TYPE_INVALID'));
      }
    }
  }

  // Validate addresses array if provided
  if (body.addresses !== undefined) {
    if (!Array.isArray(body.addresses)) {
      throw Boom.badRequest(
        ctx.translateError('CONTACT_ADDRESSES_MUST_BE_ARRAY')
      );
    }

    for (const address of body.addresses) {
      if (!_.isObject(address)) {
        throw Boom.badRequest(
          ctx.translateError('CONTACT_ADDRESS_MUST_BE_OBJECT')
        );
      }

      if (address.street !== undefined && !isSANB(address.street)) {
        throw Boom.badRequest(
          ctx.translateError('CONTACT_ADDRESS_STREET_INVALID')
        );
      }

      if (address.city !== undefined && !isSANB(address.city)) {
        throw Boom.badRequest(
          ctx.translateError('CONTACT_ADDRESS_CITY_INVALID')
        );
      }

      if (address.state !== undefined && !isSANB(address.state)) {
        throw Boom.badRequest(
          ctx.translateError('CONTACT_ADDRESS_STATE_INVALID')
        );
      }

      if (address.postalCode !== undefined && !isSANB(address.postalCode)) {
        throw Boom.badRequest(
          ctx.translateError('CONTACT_ADDRESS_POSTAL_CODE_INVALID')
        );
      }

      if (address.country !== undefined && !isSANB(address.country)) {
        throw Boom.badRequest(
          ctx.translateError('CONTACT_ADDRESS_COUNTRY_INVALID')
        );
      }

      if (address.type !== undefined && !isSANB(address.type)) {
        throw Boom.badRequest(
          ctx.translateError('CONTACT_ADDRESS_TYPE_INVALID')
        );
      }
    }
  }

  // check if over quota
  const { isOverQuota } = await Aliases.isOverQuota(
    {
      id: ctx.state.session.user.alias_id,
      domain: ctx.state.session.user.domain_id,
      locale: ctx.locale
    },
    0,
    ctx.client
  );
  if (isOverQuota)
    throw Boom.forbidden(i18n.translate('IMAP_MAILBOX_OVER_QUOTA', ctx.locale));

  await ensureDefaultAddressBook.call(ctx.instance, ctx);

  // Find the default address book
  const addressBook = await getDefaultAddressBook(ctx);
  if (!addressBook)
    throw Boom.notFound(ctx.translateError('ADDRESS_BOOK_DOES_NOT_EXIST'));

  const contact = await Contacts.findOne(ctx.instance, ctx.state.session, {
    contact_id: ctx.params.id,
    address_book: addressBook._id
  });

  // Return 404 for non-existent or soft-deleted contacts
  if (!contact || contact.deleted_at) {
    throw Boom.notFound(ctx.translateError('CONTACT_DOES_NOT_EXIST'));
  }

  // Check If-Match header if present
  const ifMatch = ctx.request.headers['if-match'];
  if (ifMatch && ifMatch !== contact.etag) {
    throw Boom.preconditionFailed(ctx.translateError('ETAG_DOES_NOT_MATCH'));
  }

  // Capture old content for no-op detection
  const oldContent = contact.content;

  // Update contact fields
  if (body.content !== undefined) {
    // Extract the fields to index from the vCard (as in `create`)
    const fields = getIndexedFields(body);
    contact.content = body.content;
    contact.fullName = fields.fullName;
    contact.emails = fields.emails;
    contact.phoneNumbers = fields.phoneNumbers;
  } else if (
    body.full_name !== undefined ||
    body.emails !== undefined ||
    body.phone_numbers !== undefined ||
    body.addresses !== undefined
  ) {
    contact.content = setVCardFields(contact.content, body, contact);
    if (body.full_name !== undefined) contact.fullName = body.full_name;
    if (body.emails !== undefined) contact.emails = body.emails;
    if (body.phone_numbers !== undefined)
      contact.phoneNumbers = body.phone_numbers;
  }

  if (body.is_group !== undefined) contact.isGroup = boolean(body.is_group);

  contact.etag = xmlHelpers.generateETag(contact.content);

  // Set db virtual helpers
  contact.instance = ctx.instance;
  contact.session = ctx.state.session;
  contact.isNew = false;

  await contact.save();

  // Update address book sync token so CardDAV clients detect the change
  addressBook.instance = ctx.instance;
  addressBook.session = ctx.state.session;
  addressBook.isNew = false;
  // Add 1ms to ensure the token timestamp is strictly after the
  // contact's updated_at so that the next sync-collection with
  // $gte does not re-report this contact as a change.
  addressBook.synctoken = `${config.urls.web}/ns/sync-token/${Date.now() + 1}`;
  await addressBook.save();

  // Set ETag header
  if (contact.etag) {
    ctx.set('ETag', contact.etag);
  }

  ctx.body = json(contact);

  // Suppress notifications when content has not actually changed (no-op update)
  const contentChanged =
    String(oldContent || '') !== String(contact.content || '');
  if (contentChanged) {
    // Send apple push notification for contacts sync
    sendApnContacts(ctx.client, ctx.state.session.user.alias_id)
      .then()
      .catch((err) => ctx.logger.fatal(err));

    // Send websocket push notification
    sendNotification(
      ctx.client,
      ctx.state.session.user.alias_id,
      'contactUpdated',
      {
        contact: {
          id: contact._id.toString(),
          contactId: contact.contact_id,
          addressBookId: addressBook._id.toString(),
          fullName: contact.fullName || '',
          content: contact.content,
          etag: contact.etag,
          object: 'contact'
        }
      }
    );
  }

  // Update storage in background (contact size may have changed)
  updateStorageUsed(ctx.state.session.user.alias_id, ctx.client)
    .then()
    .catch((err) =>
      ctx.logger.fatal(err, { contact, session: ctx.state.session })
    );
}

async function remove(ctx) {
  // Validate params object exists
  if (!_.isObject(ctx.params)) {
    throw Boom.badRequest(ctx.translateError('INVALID_PARAMS'));
  }

  // Validate contact ID parameter
  if (!isSANB(ctx.params.id)) {
    throw Boom.badRequest(ctx.translateError('CONTACT_ID_REQUIRED'));
  }

  // Validate contact ID format
  // if (!ObjectID.isValid(ctx.params.id)) {
  //   throw Boom.badRequest(ctx.translateError('CONTACT_INVALID_ID'));
  // }

  await ensureDefaultAddressBook.call(ctx.instance, ctx);

  // Find the default address book
  const addressBook = await getDefaultAddressBook(ctx);
  if (!addressBook)
    throw Boom.notFound(ctx.translateError('ADDRESS_BOOK_DOES_NOT_EXIST'));

  const contact = await Contacts.findOne(ctx.instance, ctx.state.session, {
    contact_id: ctx.params.id,
    address_book: addressBook._id
  });

  // Return 404 for non-existent or soft-deleted contacts
  if (!contact || contact.deleted_at) {
    throw Boom.notFound(ctx.translateError('CONTACT_DOES_NOT_EXIST'));
  }

  // Check If-Match header if present
  const ifMatch = ctx.request.headers['if-match'];
  if (ifMatch && ifMatch !== contact.etag) {
    throw Boom.preconditionFailed(ctx.translateError('ETAG_DOES_NOT_MATCH'));
  }

  // Soft delete contact for sync-collection (RFC 6578)
  // Instead of hard delete, set deleted_at so sync-collection
  // can report the deletion to CardDAV clients with 404 status
  const now = new Date();
  await Contacts.findByIdAndUpdate(
    ctx.instance,
    ctx.state.session,
    contact._id,
    {
      $set: {
        deleted_at: now,
        updated_at: now
      }
    }
  );

  // Update address book sync token so CardDAV clients detect the change
  addressBook.instance = ctx.instance;
  addressBook.session = ctx.state.session;
  addressBook.isNew = false;
  // Add 1ms to ensure the token timestamp is strictly after the
  // contact's updated_at so that the next sync-collection with
  // $gte does not re-report this contact as a change.
  addressBook.synctoken = `${config.urls.web}/ns/sync-token/${Date.now() + 1}`;
  await addressBook.save();

  ctx.body = json(contact);

  // Send apple push notification for contacts sync
  sendApnContacts(ctx.client, ctx.state.session.user.alias_id)
    .then()
    .catch((err) => ctx.logger.fatal(err));

  // Send websocket push notification
  sendNotification(
    ctx.client,
    ctx.state.session.user.alias_id,
    'contactDeleted',
    {
      contact: {
        id: contact._id.toString(),
        contactId: contact.contact_id,
        addressBookId: addressBook._id.toString(),
        fullName: contact.fullName || '',
        content: contact.content || '',
        object: 'contact'
      }
    }
  );

  // Update storage in background (contact was deleted, reducing storage usage)
  updateStorageUsed(ctx.state.session.user.alias_id, ctx.client)
    .then()
    .catch((err) =>
      ctx.logger.fatal(err, { contact, session: ctx.state.session })
    );
}

module.exports = {
  list,
  create,
  retrieve,
  update,
  remove
};
