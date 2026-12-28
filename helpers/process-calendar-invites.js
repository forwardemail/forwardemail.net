/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

/**
 * Process Calendar Invites Helper
 *
 * This helper processes pending calendar invite messages from the MongoDB
 * CalendarInvites queue. It is called during CalDAV authentication (after
 * the session is established) to merge invite data into the user's
 * SQLite calendar database.
 *
 * Supported iTIP methods (RFC 5546):
 * - REPLY: Updates attendee PARTSTAT in organizer's event
 * - REQUEST: Creates or updates event in attendee's calendar
 * - CANCEL: Sets STATUS:CANCELLED on event in attendee's calendar
 * - ADD: Merges recurrence instances into attendee's existing event
 * - REFRESH: Triggers re-send of current event to requesting attendee
 * - COUNTER: Queues counter-proposal for organizer review
 * - DECLINECOUNTER: Notifies attendee that counter was declined
 *
 * Architecture:
 * 1. Web routes / iMIP pipeline write messages to MongoDB (CalendarInvites model)
 * 2. When user authenticates to CalDAV, this helper is called
 * 3. Helper finds pending invites for the user's email addresses
 * 4. For each invite, processes according to the iTIP method
 * 5. Marks the invite as processed (or records error)
 *
 * This ensures:
 * - Web routes never access SQLite directly
 * - All SQLite operations happen in authenticated CalDAV context
 * - Proper session/instance pattern is followed
 *
 * @see https://tools.ietf.org/html/rfc5546 - iTIP
 * @see https://tools.ietf.org/html/rfc6047 - iMIP
 * @see https://tools.ietf.org/html/rfc6638 - CalDAV Scheduling
 */

const ICAL = require('ical.js');
const uuid = require('uuid');
const isEmail = require('#helpers/is-email');
const deduplicateCalendarEvents = require('#helpers/deduplicate-calendar-events');
const { sendCalendarEmail } = require('#helpers/send-calendar-email');

const CalendarInvites = require('#models/calendar-invites');
const CalendarEvents = require('#models/calendar-events');
const Calendars = require('#models/calendars');
const config = require('#config');
const {
  createRecurrenceBudget,
  MAX_EVENT_MS
} = require('#helpers/recurrence-budget');
const { sendApnCalendar } = require('#helpers/send-apn');
const sendNotification = require('#helpers/send-notification');

// Maximum invites to process per CalDAV interaction
const MAX_INVITES_PER_BATCH = 10;

// Maximum processing attempts before giving up
const MAX_PROCESS_ATTEMPTS = 3;

/**
 * Get UID variants for flexible matching.
 * Handles .ics suffix and case variations.
 *
 * @param {string} uid - The UID to get variants for
 * @returns {string[]} Array of UID variants to try
 */
function getUidVariants(uid) {
  if (typeof uid !== 'string') return [uid];
  const variants = new Set();

  // Add original
  variants.add(uid);

  // Add lowercase version
  variants.add(uid.toLowerCase());

  // Handle .ics suffix
  if (uid.endsWith('.ics')) {
    const withoutIcs = uid.slice(0, -4);
    variants.add(withoutIcs);
    variants.add(withoutIcs.toLowerCase());
  } else {
    variants.add(`${uid}.ics`);
    variants.add(`${uid}.ics`.toLowerCase());
  }

  return [...variants];
}

/**
 * Process pending calendar invite messages for the authenticated user
 *
 * @param {Object} instance - The CalDAV server instance (this)
 * @param {Object} ctx - Koa context with session and user
 * @returns {Promise<Object>} Processing results { processed, failed, skipped }
 */
async function processCalendarInvites(instance, ctx) {
  const results = {
    processed: 0,
    failed: 0,
    skipped: 0
  };

  // Get the user's email addresses (could be alias or domain-based)
  const userEmails = getUserEmails(ctx);
  if (userEmails.length === 0) {
    ctx.logger.debug('No user emails found for calendar invite processing');
    return results;
  }

  ctx.logger.debug('Processing calendar invites for emails', { userEmails });

  // Find pending invites where this user is the target
  // For REPLY/REFRESH/COUNTER: user is the organizer (organizerEmail)
  // For REQUEST/CANCEL/ADD/DECLINECOUNTER: user is the attendee (organizerEmail stores target)
  const pendingInvites = await CalendarInvites.find({
    organizerEmail: { $in: userEmails },
    processed: false,
    processAttempts: { $lt: MAX_PROCESS_ATTEMPTS }
  })
    .sort({ created_at: 1 }) // Process oldest first
    .limit(MAX_INVITES_PER_BATCH)
    .lean()
    .exec();

  if (pendingInvites.length === 0) {
    ctx.logger.debug('No pending calendar invites to process');
    return results;
  }

  ctx.logger.info(
    `Processing ${pendingInvites.length} pending calendar invites`
  );

  //
  // Performance: pre-fetch the user's calendars once and reuse across
  // all invite processors.  Previously every findEventByUid() call
  // independently fetched the full calendar list, causing O(invites)
  // redundant WSP round-trips.
  //
  const calendars = await Calendars.find(instance, ctx.state.session, {});

  // Process each invite based on its method
  for (const invite of pendingInvites) {
    try {
      const method = invite.method || 'REPLY';

      switch (method) {
        case 'REPLY': {
          await processReply(instance, ctx, invite, calendars);
          break;
        }

        case 'REQUEST': {
          await processRequest(instance, ctx, invite, calendars);
          break;
        }

        case 'CANCEL': {
          await processCancel(instance, ctx, invite, calendars);
          break;
        }

        case 'ADD': {
          await processAdd(instance, ctx, invite, calendars);
          break;
        }

        case 'REFRESH': {
          await processRefresh(instance, ctx, invite, calendars);
          break;
        }

        case 'COUNTER': {
          await processCounter(instance, ctx, invite);
          break;
        }

        case 'DECLINECOUNTER': {
          await processDeclineCounter(instance, ctx, invite);
          break;
        }

        default: {
          ctx.logger.warn('Unknown iTIP method in invite', {
            inviteId: invite._id,
            method
          });
          await markProcessed(invite._id, `Unknown method: ${method}`);
          results.skipped++;
          continue;
        }
      }

      results.processed++;
    } catch (err) {
      ctx.logger.error(err, 'Failed to process calendar invite', {
        inviteId: invite._id,
        eventUid: invite.eventUid,
        method: invite.method
      });
      results.failed++;

      // Update invite with error
      await CalendarInvites.updateOne(
        { _id: invite._id },
        {
          $inc: { processAttempts: 1 },
          $set: { processError: err.message }
        }
      );
    }
  }

  return results;
}

/**
 * Get all email addresses associated with the authenticated user
 */
function getUserEmails(ctx) {
  const emails = [];

  // Primary username (usually alias@domain)
  if (ctx.state.user?.username) {
    emails.push(ctx.state.user.username.toLowerCase());
  }

  // Alias name with domain
  if (ctx.state.user?.alias_name && ctx.state.user?.domain_name) {
    emails.push(
      `${ctx.state.user.alias_name}@${ctx.state.user.domain_name}`.toLowerCase()
    );
  }

  return [...new Set(emails)]; // Remove duplicates
}

/**
 * Mark an invite as processed
 */
async function markProcessed(inviteId, error) {
  const update = {
    processed: true,
    processedAt: new Date()
  };

  if (error) {
    update.processError = error;
  }

  await CalendarInvites.updateOne({ _id: inviteId }, { $set: update });
}

// ─── REPLY Processing ────────────────────────────────────────────────────────

/**
 * Process a REPLY invite - update attendee PARTSTAT in organizer's event
 *
 * RFC 5546 Section 3.2.3:
 * The "REPLY" method is sent by an "Attendee" of an event to the
 * "Organizer" of the event. The "REPLY" method is used to respond
 * to an event "REQUEST".
 */
async function processReply(instance, ctx, invite, calendars) {
  ctx.logger.debug('Processing REPLY invite', {
    inviteId: invite._id,
    eventUid: invite.eventUid,
    attendeeEmail: invite.attendeeEmail,
    response: invite.response
  });

  // Find the calendar event by UID
  const { calendarEvent, calendar: replyCal } = await findEventByUid(
    instance,
    ctx,
    invite.eventUid,
    calendars
  );

  if (!calendarEvent) {
    await markProcessed(invite._id, 'Event not found');
    ctx.logger.warn('Calendar event not found for REPLY', {
      inviteId: invite._id,
      eventUid: invite.eventUid
    });
    return;
  }

  // Skip soft-deleted events — REPLY should not update a deleted event.
  // (findEventByUid now returns soft-deleted events for write paths that
  // need resurrection, but REPLY is a read-modify-write on existing data.)
  if (
    calendarEvent.deleted_at !== null &&
    calendarEvent.deleted_at !== undefined
  ) {
    await markProcessed(invite._id, 'Event is deleted');
    ctx.logger.debug('Skipping REPLY for soft-deleted event', {
      inviteId: invite._id,
      eventUid: invite.eventUid
    });
    return;
  }

  // Update the attendee's PARTSTAT in the iCal data
  // (of the occurrences it names only, when the reply is not for the series)
  const updatedIcal = invite.recurrenceId
    ? updateAttendeePartstatForInstances(
        calendarEvent.ical,
        invite.attendeeEmail,
        invite.rawIcs
      )
    : updateAttendeePartstat(
        calendarEvent.ical,
        invite.attendeeEmail,
        invite.response
      );

  if (!updatedIcal) {
    await markProcessed(invite._id, 'Attendee not found in event');
    ctx.logger.warn('Attendee not found in calendar event for REPLY', {
      inviteId: invite._id,
      eventUid: invite.eventUid,
      attendeeEmail: invite.attendeeEmail
    });
    return;
  }

  // Update the calendar event in SQLite
  await CalendarEvents.findOneAndUpdate(
    instance,
    ctx.state.session,
    { _id: calendarEvent._id },
    { $set: { ical: updatedIcal } }
  );

  // Bump calendar synctoken so CalDAV clients see the change
  if (replyCal) {
    await bumpSyncToken(instance, ctx, replyCal._id);

    // Send apple push notification for calendar sync
    sendApnCalendar(instance.client, ctx.state.user.alias_id)
      .then()
      .catch((err) => ctx.logger.fatal(err));

    // Send websocket push notification
    sendNotification(
      instance.client,
      ctx.state.user.alias_id,
      'calendarEventUpdated',
      {
        calendarEvent: {
          id: calendarEvent._id.toString(),
          eventId: calendarEvent.eventId,
          calendarId: replyCal.calendarId,
          ical: updatedIcal || calendarEvent.ical || '',
          object: 'calendar_event'
        }
      }
    );
  }

  //
  // RFC 5546 §3.2.3: When an attendee sets PARTSTAT=DELEGATED and includes a
  // DELEGATED-TO parameter, the server MUST forward a new REQUEST to the
  // delegatee so they receive the invite.
  //
  if (invite.response && invite.response.toUpperCase() === 'DELEGATED') {
    try {
      const comp = new ICAL.Component(ICAL.parse(updatedIcal));
      const vevent =
        comp.getFirstSubcomponent('vevent') ||
        comp.getFirstSubcomponent('vtodo');
      if (vevent) {
        const attendees = vevent.getAllProperties('attendee');
        for (const attendee of attendees) {
          const value = attendee.getFirstValue();
          const email = value?.replace(/^mailto:/i, '').toLowerCase();
          if (email === invite.attendeeEmail.toLowerCase()) {
            const delegatedTo = attendee.getParameter('delegated-to');
            const delegateeEmail = delegatedTo
              ? delegatedTo.replace(/^"?mailto:/i, '').replace(/"?$/, '')
              : null;
            if (delegateeEmail && isEmail(delegateeEmail)) {
              ctx.logger.debug(
                'processReply: forwarding REQUEST to delegatee',
                {
                  inviteId: invite._id,
                  delegateeEmail
                }
              );
              const delegateCalEvent = {
                ical: updatedIcal,
                eventId: calendarEvent.eventId
              };
              sendCalendarEmail(
                ctx,
                replyCal,
                delegateCalEvent,
                'REQUEST',
                calendarEvent.ical,
                instance
              ).catch((err) =>
                ctx.logger.error(
                  'processReply: failed to forward REQUEST to delegatee',
                  { err, delegateeEmail }
                )
              );
            }

            break;
          }
        }
      }
    } catch (err) {
      ctx.logger.error('processReply: error checking DELEGATED-TO', { err });
    }
  }

  await markProcessed(invite._id);

  ctx.logger.info('REPLY processed - attendee PARTSTAT updated', {
    inviteId: invite._id,
    eventUid: invite.eventUid,
    attendeeEmail: invite.attendeeEmail,
    response: invite.response
  });
}

// ─── Organizer checks ────────────────────────────────────────────────────────

/**
 * Get the ORGANIZER email of the first VEVENT/VTODO of an iCal string
 *
 * @param {string} icalStr - The iCal string
 * @returns {string|null} Lowercase email or null
 */
function getOrganizerFromIcal(icalStr) {
  try {
    const comp = new ICAL.Component(ICAL.parse(icalStr));
    const component =
      comp.getFirstSubcomponent('vevent') || comp.getFirstSubcomponent('vtodo');
    const organizer = component?.getFirstProperty('organizer');
    if (!organizer) return null;
    let email = String(organizer.getFirstValue() || '')
      .replace(/^mailto:/i, '')
      .trim()
      .toLowerCase();
    if (!email.includes('@'))
      email = String(organizer.getParameter('email') || '')
        .trim()
        .toLowerCase();
    return email.includes('@') ? email : null;
  } catch {
    return null;
  }
}

//
// RFC 6047 section 3: a REQUEST, CANCEL or ADD may only change an event in
// the calendar when it comes from that event's organizer.  The message is
// from the organizer when its authenticated From address is the ORGANIZER
// (`invite.organizerVerified`, see process-imip-reply.js), and its ORGANIZER
// must be the one of the stored event.  Events the user organizes, and
// events with no organizer (the user's own), are never changed by email.
//
// Returns the reason the change is refused, or null when it is allowed.
//
function getOrganizerRefusal(ctx, invite, existingIcal) {
  const userEmails = getUserEmails(ctx);
  const existingOrganizer = getOrganizerFromIcal(existingIcal);
  if (!existingOrganizer)
    return 'Existing event has no organizer, it cannot be changed by email';
  if (userEmails.includes(existingOrganizer))
    return 'Existing event is organized by this user, it cannot be changed by email';
  const incomingOrganizer = invite.rawIcs
    ? getOrganizerFromIcal(invite.rawIcs)
    : null;
  if (incomingOrganizer !== existingOrganizer)
    return 'ORGANIZER does not match the existing event';
  if (invite.organizerVerified !== true)
    return 'Message was not sent by the organizer of the existing event';
  return null;
}

// ─── REQUEST Processing ──────────────────────────────────────────────────────

/**
 * Process a REQUEST invite - create or update event in attendee's calendar
 *
 * RFC 5546 Section 3.2.2:
 * The "REQUEST" method is used to send a calendar component to one
 * or more "Attendees". If the event already exists in the attendee's
 * calendar, it is updated; otherwise, a new event is created.
 */
async function processRequest(instance, ctx, invite, calendars) {
  ctx.logger.debug('Processing REQUEST invite', {
    inviteId: invite._id,
    eventUid: invite.eventUid
  });

  if (!invite.rawIcs) {
    await markProcessed(invite._id, 'No raw ICS data for REQUEST');
    return;
  }

  // Check if event already exists
  const { calendarEvent, calendar } = await findEventByUid(
    instance,
    ctx,
    invite.eventUid,
    calendars
  );

  if (calendarEvent) {
    const refusal = getOrganizerRefusal(ctx, invite, calendarEvent.ical);
    if (refusal) {
      await markProcessed(invite._id, refusal);
      ctx.logger.warn('REQUEST refused', {
        inviteId: invite._id,
        eventUid: invite.eventUid,
        reason: refusal
      });
      return;
    }

    // Event exists - check SEQUENCE to avoid stale updates
    // (an occurrence has its own, when it was changed before)
    const recurrenceIds = getRecurrenceIdsFromIcs(invite.rawIcs);
    const existingSequence = getSequenceFromIcal(
      calendarEvent.ical,
      recurrenceIds[0]
    );
    const incomingSequence = invite.sequence || 0;

    if (incomingSequence < existingSequence) {
      await markProcessed(
        invite._id,
        `Stale REQUEST: incoming sequence ${incomingSequence} < existing ${existingSequence}`
      );
      ctx.logger.debug('Skipping stale REQUEST', {
        inviteId: invite._id,
        existingSequence,
        incomingSequence
      });
      return;
    }

    //
    // Update existing event with new ICS data: an update that only has
    // occurrences of a series is merged into it, as it would otherwise
    // replace the whole series (one the user deleted is not brought back).
    // Strip METHOD from the stored ICS (it's only for transport)
    //
    const isDeleted =
      calendarEvent.deleted_at !== null &&
      calendarEvent.deleted_at !== undefined;
    const storedIcs =
      recurrenceIds.length > 0 && !isDeleted
        ? mergeAddComponents(calendarEvent.ical, invite.rawIcs)
        : stripMethodFromIcs(invite.rawIcs);
    if (!storedIcs)
      throw new TypeError('Occurrences could not be merged into the event');

    //
    // Resurrect soft-deleted events: if the event was previously deleted
    // and a new REQUEST arrives (e.g. re-sent invite), clear deleted_at
    // so it becomes active again.
    //
    const updateFields = { ical: storedIcs };
    if (isDeleted) {
      updateFields.deleted_at = null;
      ctx.logger.debug('processRequest: resurrecting soft-deleted event', {
        eventUid: invite.eventUid
      });
    }

    await CalendarEvents.findOneAndUpdate(
      instance,
      ctx.state.session,
      { _id: calendarEvent._id },
      { $set: updateFields }
    );

    // Bump calendar synctoken so CalDAV clients see the change
    if (calendar) {
      await bumpSyncToken(instance, ctx, calendar._id);

      // Send apple push notification for calendar sync
      sendApnCalendar(instance.client, ctx.state.user.alias_id)
        .then()
        .catch((err) => ctx.logger.fatal(err));

      // Send websocket push notification
      sendNotification(
        instance.client,
        ctx.state.user.alias_id,
        'calendarEventUpdated',
        {
          calendarEvent: {
            id: calendarEvent._id.toString(),
            eventId: calendarEvent.eventId,
            calendarId: calendar.calendarId,
            ical: storedIcs || calendarEvent.ical || '',
            object: 'calendar_event'
          }
        }
      );
    }

    await markProcessed(invite._id);
    ctx.logger.info('REQUEST processed - event updated', {
      inviteId: invite._id,
      eventUid: invite.eventUid
    });
  } else {
    // (an event the user organizes is only created by the user)
    const incomingOrganizer = getOrganizerFromIcal(invite.rawIcs);
    if (incomingOrganizer && getUserEmails(ctx).includes(incomingOrganizer)) {
      await markProcessed(
        invite._id,
        'REQUEST is organized by this user, it cannot be added by email'
      );
      return;
    }

    // Event doesn't exist - create it in the default calendar
    const targetCalendar =
      calendar || (await getDefaultCalendar(instance, ctx, calendars));

    if (!targetCalendar) {
      await markProcessed(invite._id, 'No calendar found to create event');
      return;
    }

    // Strip METHOD from stored ICS
    const storedIcs = stripMethodFromIcs(invite.rawIcs);

    //
    // Generate eventId and href from UID (follows CalDAV server convention).
    // The href is inside the calendar's collection as clients list it (its
    // calendarId, or its database id without a UUID one, as caldav-server.js
    // getCalendarId), with "@" encoded as the REST API writes it.  DAVx5
    // ignores an event whose URL is outside the calendar it lists.
    //
    const eventId = `${invite.eventUid}.ics`;
    const username = ctx.state.user?.username || '';
    const collectionId = uuid.validate(targetCalendar.calendarId)
      ? targetCalendar.calendarId
      : targetCalendar._id.toString();
    const href = `/dav/${username.replaceAll(
      '@',
      '%40'
    )}/${collectionId}/${eventId.replaceAll('@', '%40')}`;

    //
    // Find-before-write dedup: check if an event with this eventId already
    // exists (including soft-deleted) in the target calendar.  If so,
    // update + resurrect it instead of creating a duplicate.
    // This replaces the old UNIQUE-constraint-catch approach.
    //
    const existingAll = await CalendarEvents.find(instance, ctx.state.session, {
      eventId,
      calendar: targetCalendar._id
    });

    let createdEvent;
    let eventHref = href;
    if (existingAll.length > 0) {
      // Deduplicate: keep the latest by updated_at
      const deduped = deduplicateCalendarEvents(existingAll);
      const keeper = deduped[0];

      // (the same checks as for an event found by UID above)
      const refusal = getOrganizerRefusal(ctx, invite, keeper.ical);
      if (refusal) {
        await markProcessed(invite._id, refusal);
        return;
      }

      ctx.logger.debug(
        'processRequest: found existing event by eventId, updating instead of creating',
        { eventId, calendarId: targetCalendar._id, count: existingAll.length }
      );

      // Update the keeper with new ICS data and resurrect if soft-deleted
      // (its href is kept: clients may have the event cached at that URL)
      if (keeper.href) eventHref = keeper.href;
      await CalendarEvents.findOneAndUpdate(
        instance,
        ctx.state.session,
        { _id: keeper._id },
        { $set: { ical: storedIcs, href: eventHref, deleted_at: null } }
      );

      // Soft-delete any extra duplicates
      for (const dup of existingAll) {
        if (dup._id.toString() !== keeper._id.toString()) {
          await CalendarEvents.findOneAndUpdate(
            instance,
            ctx.state.session,
            { _id: dup._id },
            { $set: { deleted_at: new Date() } }
          );
        }
      }
    } else {
      // Truly new event - create it
      createdEvent = await CalendarEvents.create({
        instance,
        session: ctx.state.session,
        eventId,
        calendar: targetCalendar._id,
        ical: storedIcs,
        href
      });
    }

    // Bump calendar synctoken so CalDAV clients see the change
    await bumpSyncToken(instance, ctx, targetCalendar._id);

    // Send apple push notification for calendar sync
    sendApnCalendar(instance.client, ctx.state.user.alias_id)
      .then()
      .catch((err) => ctx.logger.fatal(err));

    // Send websocket push notification
    // Use the created event's _id for new events, or the keeper's _id for updates
    const wsEventId = createdEvent
      ? createdEvent._id.toString()
      : (existingAll[0] && existingAll[0]._id.toString()) || '';
    sendNotification(
      instance.client,
      ctx.state.user.alias_id,
      createdEvent ? 'calendarEventCreated' : 'calendarEventUpdated',
      {
        calendarEvent: {
          id: wsEventId,
          eventId,
          calendarId: targetCalendar.calendarId,
          ical: storedIcs || '',
          href: eventHref,
          object: 'calendar_event'
        }
      }
    );

    await markProcessed(invite._id);
    ctx.logger.info('REQUEST processed - event created/updated', {
      inviteId: invite._id,
      eventUid: invite.eventUid,
      calendarId: targetCalendar._id
    });
  }
}

// ─── CANCEL Processing ───────────────────────────────────────────────────────

/**
 * Process a CANCEL invite - set STATUS:CANCELLED on event
 *
 * RFC 5546 Section 3.2.5:
 * The "CANCEL" method is sent by the "Organizer" to inform
 * "Attendees" that a calendar component has been cancelled.
 */
async function processCancel(instance, ctx, invite, calendars) {
  ctx.logger.debug('Processing CANCEL invite', {
    inviteId: invite._id,
    eventUid: invite.eventUid
  });

  const { calendarEvent, calendar: cancelCal } = await findEventByUid(
    instance,
    ctx,
    invite.eventUid,
    calendars
  );

  if (!calendarEvent) {
    // Event already deleted or never existed - that's fine
    await markProcessed(invite._id, 'Event not found (may already be deleted)');
    ctx.logger.debug('Event not found for CANCEL - already deleted?', {
      inviteId: invite._id,
      eventUid: invite.eventUid
    });
    return;
  }

  const refusal = getOrganizerRefusal(ctx, invite, calendarEvent.ical);
  if (refusal) {
    await markProcessed(invite._id, refusal);
    ctx.logger.warn('CANCEL refused', {
      inviteId: invite._id,
      eventUid: invite.eventUid,
      reason: refusal
    });
    return;
  }

  // Check if CANCEL only has RECURRENCE-IDs (cancelling single instances)
  const recurrenceIds = invite.rawIcs
    ? getRecurrenceIdsFromIcs(invite.rawIcs)
    : [];

  const updatedIcal =
    recurrenceIds.length > 0
      ? setCancelledStatusForInstances(calendarEvent.ical, recurrenceIds)
      : setCancelledStatus(calendarEvent.ical);

  if (updatedIcal) {
    await CalendarEvents.findOneAndUpdate(
      instance,
      ctx.state.session,
      { _id: calendarEvent._id },
      { $set: { ical: updatedIcal } }
    );
  }

  // Bump calendar synctoken so CalDAV clients see the change
  // (reuse the calendar from the first findEventByUid call above)
  if (cancelCal) {
    await bumpSyncToken(instance, ctx, cancelCal._id);

    // Send apple push notification for calendar sync
    sendApnCalendar(instance.client, ctx.state.user.alias_id)
      .then()
      .catch((err) => ctx.logger.fatal(err));

    // Send websocket push notification
    sendNotification(
      instance.client,
      ctx.state.user.alias_id,
      'calendarEventUpdated',
      {
        calendarEvent: {
          id: calendarEvent._id.toString(),
          eventId: calendarEvent.eventId,
          calendarId: cancelCal.calendarId,
          ical: updatedIcal || calendarEvent.ical || '',
          object: 'calendar_event'
        }
      }
    );
  }

  await markProcessed(invite._id);
  ctx.logger.info('CANCEL processed - event cancelled', {
    inviteId: invite._id,
    eventUid: invite.eventUid,
    recurrenceIds: recurrenceIds.map((rid) => rid.getFirstValue().toString())
  });
}

// ─── ADD Processing ──────────────────────────────────────────────────────────

/**
 * Process an ADD invite - merge recurrence instances into existing event
 *
 * RFC 5546 Section 3.2.4:
 * The "ADD" method allows the "Organizer" to add one or more new
 * instances to an existing "VEVENT".
 */
async function processAdd(instance, ctx, invite, calendars) {
  ctx.logger.debug('Processing ADD invite', {
    inviteId: invite._id,
    eventUid: invite.eventUid
  });

  if (!invite.rawIcs) {
    await markProcessed(invite._id, 'No raw ICS data for ADD');
    return;
  }

  const { calendarEvent, calendar: addCal } = await findEventByUid(
    instance,
    ctx,
    invite.eventUid,
    calendars
  );

  if (!calendarEvent) {
    // No existing event to add instances to
    // Treat as a REQUEST instead (create the event)
    await processRequest(
      instance,
      ctx,
      {
        ...invite,
        method: 'REQUEST'
      },
      calendars
    );
    return;
  }

  const refusal = getOrganizerRefusal(ctx, invite, calendarEvent.ical);
  if (refusal) {
    await markProcessed(invite._id, refusal);
    ctx.logger.warn('ADD refused', {
      inviteId: invite._id,
      eventUid: invite.eventUid,
      reason: refusal
    });
    return;
  }

  // Merge the new instances into the existing event
  const updatedIcal = mergeAddComponents(calendarEvent.ical, invite.rawIcs);

  if (updatedIcal) {
    await CalendarEvents.findOneAndUpdate(
      instance,
      ctx.state.session,
      { _id: calendarEvent._id },
      { $set: { ical: updatedIcal } }
    );
  }

  // Bump calendar synctoken so CalDAV clients see the change
  // (reuse the calendar from the first findEventByUid call above)
  if (addCal) {
    await bumpSyncToken(instance, ctx, addCal._id);

    // Send apple push notification for calendar sync
    sendApnCalendar(instance.client, ctx.state.user.alias_id)
      .then()
      .catch((err) => ctx.logger.fatal(err));

    // Send websocket push notification
    sendNotification(
      instance.client,
      ctx.state.user.alias_id,
      'calendarEventUpdated',
      {
        calendarEvent: {
          id: calendarEvent._id.toString(),
          eventId: calendarEvent.eventId,
          calendarId: addCal.calendarId,
          ical: updatedIcal || calendarEvent.ical || '',
          object: 'calendar_event'
        }
      }
    );
  }

  await markProcessed(invite._id);
  ctx.logger.info('ADD processed - instances merged', {
    inviteId: invite._id,
    eventUid: invite.eventUid
  });
}

// ─── REFRESH Processing ─────────────────────────────────────────────────────

/**
 * Process a REFRESH invite - re-send current event to requesting attendee
 *
 * RFC 5546 Section 3.2.6:
 * The "REFRESH" method is sent by an "Attendee" to request the
 * latest version of a calendar component from the "Organizer".
 */
async function processRefresh(instance, ctx, invite, calendars) {
  ctx.logger.debug('Processing REFRESH invite', {
    inviteId: invite._id,
    eventUid: invite.eventUid,
    attendeeEmail: invite.attendeeEmail
  });

  const { calendarEvent } = await findEventByUid(
    instance,
    ctx,
    invite.eventUid,
    calendars
  );

  if (!calendarEvent) {
    await markProcessed(invite._id, 'Event not found for REFRESH');
    return;
  }

  // The actual re-send will happen via sendEmailWithICS
  // We queue a new REQUEST to the attendee
  // Note: The CalDAV server's sendEmailWithICS handles the email sending
  await markProcessed(invite._id);

  ctx.logger.info('REFRESH processed - event re-send queued', {
    inviteId: invite._id,
    eventUid: invite.eventUid,
    attendeeEmail: invite.attendeeEmail
  });

  // Return the event data so the caller can trigger the re-send
  return { calendarEvent, attendeeEmail: invite.attendeeEmail };
}

// ─── COUNTER Processing ─────────────────────────────────────────────────────

/**
 * Process a COUNTER invite - attendee proposes alternative time
 *
 * RFC 5546 Section 3.2.7:
 * The "COUNTER" method is sent by an "Attendee" to the "Organizer"
 * to propose an alternative time for the event.
 *
 * For now, we log the counter-proposal. Full implementation would
 * present this to the organizer for accept/decline.
 */
async function processCounter(instance, ctx, invite) {
  ctx.logger.debug('Processing COUNTER invite', {
    inviteId: invite._id,
    eventUid: invite.eventUid,
    attendeeEmail: invite.attendeeEmail
  });

  // Log the counter-proposal for the organizer
  // In a full implementation, this would be presented in the UI
  await markProcessed(invite._id);

  ctx.logger.info('COUNTER processed - counter-proposal logged', {
    inviteId: invite._id,
    eventUid: invite.eventUid,
    attendeeEmail: invite.attendeeEmail
  });
}

// ─── DECLINECOUNTER Processing ──────────────────────────────────────────────

/**
 * Process a DECLINECOUNTER invite - organizer declines counter-proposal
 *
 * RFC 5546 Section 3.2.8:
 * The "DECLINECOUNTER" method is sent by the "Organizer" to an
 * "Attendee" to decline a counter-proposal.
 */
async function processDeclineCounter(instance, ctx, invite) {
  ctx.logger.debug('Processing DECLINECOUNTER invite', {
    inviteId: invite._id,
    eventUid: invite.eventUid
  });

  // The attendee's counter was declined - no calendar changes needed
  // The attendee should keep the original event as-is
  await markProcessed(invite._id);

  ctx.logger.info('DECLINECOUNTER processed', {
    inviteId: invite._id,
    eventUid: invite.eventUid
  });
}

// ─── Shared Utilities ────────────────────────────────────────────────────────

/**
 * Find a calendar event by UID across all user's calendars
 *
 * Uses a fast path (batch $in query by eventId) first, then falls back to
 * scanning all events if the fast path fails (for legacy data).
 *
 * @param {Object} instance - CalDAV server instance
 * @param {Object} ctx - Koa context
 * @param {string} eventUid - Event UID to find
 * @param {Array} [calendars] - Pre-fetched calendars list (avoids redundant WSP call)
 * @returns {Promise<{calendarEvent: Object|null, calendar: Object|null}>}
 */
async function findEventByUid(instance, ctx, eventUid, calendars) {
  if (!calendars) {
    calendars = await Calendars.find(instance, ctx.state.session, {});
  }

  const uidVariants = getUidVariants(eventUid);

  ctx.logger.debug('Searching for event with UID variants', {
    uidVariants,
    calendarsCount: calendars.length
  });

  //
  // Fast path: batch query by eventId using $in across ALL calendars at once.
  // Uses find() instead of findOne() to handle duplicates.
  // Searches ALL events (including soft-deleted) so write paths can resurrect.
  //
  for (const cal of calendars) {
    const allMatches = await CalendarEvents.find(instance, ctx.state.session, {
      eventId: { $in: uidVariants },
      calendar: cal._id
    });

    if (allMatches.length > 0) {
      // Deduplicate: keep the latest by updated_at
      const deduped = deduplicateCalendarEvents(allMatches);
      return { calendarEvent: deduped[0], calendar: cal };
    }
  }

  // Slow path: scan all events and parse ICS to match UID
  // (handles legacy data where eventId doesn't match UID)
  //
  // Performance: use { _id, ical } projection to avoid pulling
  // large rows into memory.  When a match is found, reload the
  // full document so callers get all fields.
  //
  for (const cal of calendars) {
    const events = await CalendarEvents.find(
      instance,
      ctx.state.session,
      { calendar: cal._id },
      { _id: true, ical: true, deleted_at: true }
    );

    // Filter out deleted events
    const active = events.filter((e) => !e.deleted_at);

    for (const event of active) {
      if (event.ical && eventHasUid(event.ical, uidVariants)) {
        // Reload full document now that we have a match
        const full = await CalendarEvents.findOne(instance, ctx.state.session, {
          _id: event._id
        });
        return { calendarEvent: full || event, calendar: cal };
      }
    }
  }

  return { calendarEvent: null, calendar: null };
}

/**
 * Bump the synctoken on a calendar so CalDAV clients detect changes
 * via sync-collection reports.
 *
 * @param {Object} instance - CalDAV server instance
 * @param {Object} ctx - Koa context
 * @param {string} calendarId - Calendar _id to bump
 */
async function bumpSyncToken(instance, ctx, calendarId) {
  try {
    // First read the current calendar to get its synctoken
    const calendar = await Calendars.findById(
      instance,
      ctx.state.session,
      calendarId
    );
    if (!calendar) {
      ctx.logger.warn('Calendar not found for synctoken bump', { calendarId });
      return;
    }

    // Increment the URL-based synctoken (e.g. https://forwardemail.net/ns/sync-token/1 -> /2)
    // NOTE: synctoken is a URL string, not a number, so $inc would produce garbage.
    //       We must parse the URL, extract the trailing number, increment it, and $set it.
    const newSynctoken = incrementSynctoken(calendar.synctoken);
    await Calendars.findByIdAndUpdate(instance, ctx.state.session, calendarId, {
      $set: { synctoken: newSynctoken }
    });
  } catch (err) {
    ctx.logger.warn('Failed to bump calendar synctoken', {
      calendarId,
      error: err.message
    });
  }
}

/**
 * Increment a URL-based synctoken string.
 * Mirrors the bumpSyncToken() logic in caldav-server.js.
 *
 * @param {string} synctoken - e.g. "https://forwardemail.net/ns/sync-token/1"
 * @returns {string} - e.g. "https://forwardemail.net/ns/sync-token/2"
 */
function incrementSynctoken(synctoken) {
  const DEFAULT_SYNC_BASE = `${config.urls.web}/ns/sync-token`;
  if (typeof synctoken !== 'string' || synctoken.trim() === '') {
    return `${DEFAULT_SYNC_BASE}/1`;
  }

  const parts = synctoken.split('/');
  const lastPart = parts[parts.length - 1];
  const num = Number.parseInt(lastPart, 10);
  if (Number.isNaN(num)) {
    return `${DEFAULT_SYNC_BASE}/1`;
  }

  const base = parts.slice(0, -1).join('/');
  if (!base || !base.startsWith('http')) {
    return `${DEFAULT_SYNC_BASE}/${Math.max(num + 1, Date.now())}`;
  }

  // (at least the time, as two writes at once start from the same token and
  // a client that has the first one would not see the second)
  return `${base}/${Math.max(num + 1, Date.now())}`;
}

/**
 * Get the default calendar for the user (first VEVENT-capable calendar)
 *
 * Matches the calendar created by ensureDefaultCalendars() in caldav-server.js
 * which uses name: 'DEFAULT_CALENDAR_NAME' (a localized i18n key).
 */
async function getDefaultCalendar(instance, ctx, calendars) {
  if (!calendars) {
    calendars = await Calendars.find(instance, ctx.state.session, {});
  }

  // Prefer the default VEVENT calendar (created by ensureDefaultCalendars)
  for (const cal of calendars) {
    if (cal.name === 'DEFAULT_CALENDAR_NAME' && cal.has_vevent !== false) {
      return cal;
    }
  }

  // Fallback: first calendar that supports VEVENT
  for (const cal of calendars) {
    if (cal.has_vevent !== false) {
      return cal;
    }
  }

  // Last resort: any calendar
  return calendars.length > 0 ? calendars[0] : null;
}

/**
 * Check if an iCal string contains an event with any of the given UID variants
 *
 * @param {string} icalStr - The iCal string to check
 * @param {string[]} uidVariants - Array of UID variants to match against
 * @returns {boolean} True if any variant matches
 */
function eventHasUid(icalStr, uidVariants) {
  try {
    // Fast pre-filter: skip expensive ICAL.parse unless a UID line (once
    // unfolded) ends with one of the variants.  For calendars with
    // thousands of events this turns an O(n * parse_cost) scan into
    // O(n * indexOf_cost) for non-matching events (~1000x faster).
    // (a substring anywhere was not enough: the UID comes from an emailed
    // invite, and one such as "vevent" made every event in it be parsed)
    const endings = uidVariants.map((variant) => `:${variant.toLowerCase()}`);
    let maybeMatch = false;
    for (const line of icalStr
      .replace(/\r?\n[ \t]/g, '')
      .toLowerCase()
      .split(/\r?\n/)) {
      if (!line.startsWith('uid:') && !line.startsWith('uid;')) continue;
      const value = line.trimEnd();
      if (endings.some((ending) => value.endsWith(ending))) {
        maybeMatch = true;
        break;
      }
    }

    if (!maybeMatch) return false;

    // Substring matched — do the full parse to confirm it's the UID field
    const comp = new ICAL.Component(ICAL.parse(icalStr));
    const vevent =
      comp.getFirstSubcomponent('vevent') || comp.getFirstSubcomponent('vtodo');
    if (!vevent) return false;

    const eventUid = vevent.getFirstPropertyValue('uid');
    if (!eventUid) return false;

    // Check against all variants (handles case sensitivity and .ics suffix)
    for (const variant of uidVariants) {
      if (eventUid === variant) return true;
      // Also check case-insensitive
      if (eventUid.toLowerCase() === variant.toLowerCase()) return true;
    }

    // Handle email UIDs with @ to _ conversion (Google Calendar does this)
    if (isEmail(eventUid)) {
      const emailAsUnderscore = eventUid.replace('@', '_');
      for (const variant of uidVariants) {
        if (emailAsUnderscore === variant) return true;
        if (emailAsUnderscore.toLowerCase() === variant.toLowerCase())
          return true;
      }
    }

    return false;
  } catch {
    return false;
  }
}

/**
 * Get the VEVENT and VTODO components of a calendar
 *
 * @param {ICAL.Component} comp - The VCALENDAR
 * @returns {ICAL.Component[]} Its events and tasks
 */
function getEventComponents(comp) {
  return [
    ...comp.getAllSubcomponents('vevent'),
    ...comp.getAllSubcomponents('vtodo')
  ];
}

/**
 * Get the component of the series (or of an event that does not repeat),
 * as an occurrence with a RECURRENCE-ID can be listed before it
 *
 * @param {ICAL.Component} comp - The VCALENDAR
 * @returns {ICAL.Component|undefined} The component with no RECURRENCE-ID
 */
function getMasterComponent(comp) {
  return getEventComponents(comp).find((c) => !c.hasProperty('recurrence-id'));
}

/**
 * Check if two times name the same occurrence. One can be in UTC and the
 * other in a time zone; without the definition of the zone, the times are
 * compared as they are written.
 *
 * @param {ICAL.Time} a - RECURRENCE-ID or start of an occurrence
 * @param {ICAL.Time} b - RECURRENCE-ID or start of an occurrence
 * @returns {boolean} True if they are the same
 */
function isSameOccurrence(a, b) {
  if (
    [a, b].every(
      (time) => !time.isDate && time.zone !== ICAL.Timezone.localTimezone
    )
  )
    return a.compare(b) === 0;
  return a.toString() === b.toString();
}

/**
 * Find the component that overrides an occurrence
 *
 * @param {ICAL.Component} comp - The VCALENDAR
 * @param {ICAL.Time} recurrenceId - The RECURRENCE-ID of the occurrence
 * @returns {ICAL.Component|undefined} The override if there is one
 */
function findOverride(comp, recurrenceId) {
  return getEventComponents(comp).find((c) => {
    const rid = c.getFirstPropertyValue('recurrence-id');
    return rid && isSameOccurrence(rid, recurrenceId);
  });
}

/**
 * Add an override for an occurrence that is still the same as the series
 *
 * @param {ICAL.Component} comp - The VCALENDAR
 * @param {ICAL.Time} recurrenceId - The RECURRENCE-ID of the occurrence
 * @param {Object} recurrenceBudget - See helpers/recurrence-budget.js
 * @returns {ICAL.Component|null} The override, or null if the series does
 *   not have this occurrence
 */
function addOverride(comp, recurrenceId, recurrenceBudget) {
  const master = getMasterComponent(comp);
  if (!master || master.name !== 'vevent') return null;
  const event = new ICAL.Event(master);
  if (!event.isRecurring()) return null;

  // the occurrence as the series has it, in the time zone of its DTSTART
  // (as it is written, when the zone of either time is not known)
  const { zone, isDate } = event.startDate;
  const { localTimezone, utcTimezone } = ICAL.Timezone;
  const isZoned = (time) => !time.isDate && time.zone !== localTimezone;
  let start = recurrenceId.clone();
  if (isZoned(start) && isZoned(event.startDate))
    start = start.convertToZone(zone);
  else start.zone = zone;
  if (start.isDate !== isDate || !isSameOccurrence(start, recurrenceId))
    return null;

  const hasDate = (name) =>
    master
      .getAllProperties(name)
      .flatMap((property) => property.getValues())
      .some((value) => isSameOccurrence(value.start || value, start));
  if (hasDate('exdate')) return null;

  if (!isSameOccurrence(event.startDate, start) && !hasDate('rdate')) {
    // (a series repeats by the local time, which is given here as if in UTC)
    const toLocal = (time) => {
      const local = isZoned(time) ? time.convertToZone(zone) : time.clone();
      local.isDate = false;
      local.zone = utcTimezone;
      return local;
    };

    const lines = [`DTSTART:${toLocal(event.startDate).toICALString()}`];
    for (const name of ['rrule', 'exrule']) {
      for (const property of master.getAllProperties(name)) {
        const rule = ICAL.Recur.fromString(property.getFirstValue().toString());
        if (rule.until) rule.until = toLocal(property.getFirstValue().until);
        lines.push(`${name.toUpperCase()}:${rule}`);
      }
    }

    // (one that is too expensive to tell is not found)
    const date = toLocal(start).toJSDate();
    if (!recurrenceBudget.matches(lines.join('\n'), { start: date, end: date }))
      return null;
  }

  const override = ICAL.Component.fromString(master.toString());
  for (const name of ['rrule', 'rdate', 'exrule', 'exdate']) {
    override.removeAllProperties(name);
  }

  const dtstart = override.getFirstProperty('dtstart');
  dtstart.setValue(start);
  const rid = new ICAL.Property('recurrence-id');
  const tzid = dtstart.getParameter('tzid');
  if (tzid) rid.setParameter('tzid', tzid);
  rid.setValue(start.clone());
  override.addProperty(rid);

  const dtend = override.getFirstProperty('dtend');
  if (dtend) {
    const end = start.clone();
    end.addDuration(event.duration);
    dtend.setValue(end.convertToZone(event.endDate.zone));
  }

  comp.addSubcomponent(override);
  return override;
}

/**
 * Find an attendee of a component
 *
 * @param {ICAL.Component} component - The VEVENT or VTODO
 * @param {string} attendeeEmail - The attendee's email
 * @returns {ICAL.Property|undefined} The ATTENDEE property
 */
function findAttendee(component, attendeeEmail) {
  return component.getAllProperties('attendee').find(
    (attendee) =>
      attendee
        .getFirstValue()
        ?.replace(/^mailto:/i, '')
        .toLowerCase() === attendeeEmail.toLowerCase()
  );
}

/**
 * Set an attendee's PARTSTAT on a component
 *
 * @param {ICAL.Component} component - The VEVENT or VTODO
 * @param {string} attendeeEmail - The attendee's email
 * @param {string} partstat - The new PARTSTAT value
 * @returns {boolean} False if the attendee is not on it
 */
function setAttendeePartstat(component, attendeeEmail, partstat) {
  const attendee = findAttendee(component, attendeeEmail);
  if (!attendee) return false;
  attendee.setParameter('partstat', partstat);

  // Update DTSTAMP to indicate modification (RFC 5546 Section 3.2.3)
  const dtstamp = component.getFirstProperty('dtstamp');
  if (dtstamp) {
    dtstamp.setValue(ICAL.Time.now());
  }

  return true;
}

/**
 * Update an attendee's PARTSTAT in the iCal data
 *
 * @param {string} icalStr - The iCal string
 * @param {string} attendeeEmail - The attendee's email
 * @param {string} partstat - The new PARTSTAT value
 * @returns {string|null} Updated iCal string, or null if attendee not found
 */
function updateAttendeePartstat(icalStr, attendeeEmail, partstat) {
  try {
    const comp = new ICAL.Component(ICAL.parse(icalStr));
    const component = getMasterComponent(comp) || getEventComponents(comp)[0];
    if (!component || !setAttendeePartstat(component, attendeeEmail, partstat))
      return null;
    return comp.toString();
  } catch {
    return null;
  }
}

/**
 * Update an attendee's PARTSTAT for the occurrences a REPLY names, and leave
 * the one for the rest of the series as it is
 *
 * @param {string} icalStr - The iCal string
 * @param {string} attendeeEmail - The attendee's email
 * @param {string} replyIcal - The REPLY iCal string
 * @returns {string|null} Updated iCal string, or null if the attendee or the
 *   occurrences are not found
 */
function updateAttendeePartstatForInstances(icalStr, attendeeEmail, replyIcal) {
  try {
    const comp = new ICAL.Component(ICAL.parse(icalStr));
    const replyComp = new ICAL.Component(ICAL.parse(replyIcal));
    // (all occurrences of a reply have the time of one event)
    const recurrenceBudget = createRecurrenceBudget({
      maxRequestMs: MAX_EVENT_MS
    });
    let found = false;

    for (const reply of getEventComponents(replyComp)) {
      const partstat = findAttendee(reply, attendeeEmail)
        ?.getParameter('partstat')
        ?.toUpperCase();
      if (
        !['ACCEPTED', 'DECLINED', 'TENTATIVE', 'DELEGATED'].includes(partstat)
      )
        continue;
      const rid = reply.getFirstPropertyValue('recurrence-id');
      const component = rid
        ? findOverride(comp, rid) || addOverride(comp, rid, recurrenceBudget)
        : getMasterComponent(comp);
      if (component && setAttendeePartstat(component, attendeeEmail, partstat))
        found = true;
    }

    return found ? comp.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Set STATUS:CANCELLED on an event (its changed occurrences included)
 *
 * @param {string} icalStr - The iCal string
 * @returns {string|null} Updated iCal string
 */
function setCancelledStatus(icalStr) {
  try {
    const comp = new ICAL.Component(ICAL.parse(icalStr));
    const components = getEventComponents(comp);
    if (components.length === 0) return null;

    for (const component of components) {
      component.updatePropertyWithValue('status', 'CANCELLED');
      component.updatePropertyWithValue('dtstamp', ICAL.Time.now());
    }

    return comp.toString();
  } catch {
    return null;
  }
}

/**
 * Set STATUS:CANCELLED for specific recurrence instances
 *
 * @param {string} icalStr - The iCal string
 * @param {ICAL.Property[]} recurrenceIds - The RECURRENCE-IDs to cancel
 * @returns {string|null} Updated iCal string
 */
function setCancelledStatusForInstances(icalStr, recurrenceIds) {
  try {
    const comp = new ICAL.Component(ICAL.parse(icalStr));

    for (const recurrenceId of recurrenceIds) {
      const rid = recurrenceId.getFirstValue();
      const override = findOverride(comp, rid);
      if (override) {
        override.updatePropertyWithValue('status', 'CANCELLED');
        override.updatePropertyWithValue('dtstamp', ICAL.Time.now());
        continue;
      }

      // Add an EXDATE for this recurrence instance
      // This is the standard way to exclude a single instance
      // (in the time zone of the RECURRENCE-ID, without it no occurrence
      // of a series in that zone is excluded)
      const master = getMasterComponent(comp);
      if (!master) continue;
      const exdate = new ICAL.Property('exdate');
      const tzid = recurrenceId.getParameter('tzid');
      if (tzid) exdate.setParameter('tzid', tzid);
      exdate.setValue(rid.clone());
      master.addProperty(exdate);
    }

    return comp.toString();
  } catch {
    return null;
  }
}

/**
 * Merge ADD components (new recurrence instances) into existing event
 *
 * @param {string} existingIcal - The existing iCal string
 * @param {string} addIcal - The ADD iCal string with new instances
 * @returns {string|null} Merged iCal string
 */
function mergeAddComponents(existingIcal, addIcal) {
  try {
    const existingComp = new ICAL.Component(ICAL.parse(existingIcal));
    const addComp = new ICAL.Component(ICAL.parse(addIcal));

    // Add the time zones the new instances use (RFC 5545 Section 3.6.5)
    const tzids = new Set(
      existingComp
        .getAllSubcomponents('vtimezone')
        .map((vtz) => vtz.getFirstPropertyValue('tzid'))
    );
    for (const vtz of addComp.getAllSubcomponents('vtimezone')) {
      if (!tzids.has(vtz.getFirstPropertyValue('tzid')))
        existingComp.addSubcomponent(new ICAL.Component(vtz.toJSON()));
    }

    // Get all VEVENT components from the ADD message
    const addVevents = getEventComponents(addComp);

    for (const addVevent of addVevents) {
      // Only add components with RECURRENCE-ID (these are override instances)
      const recurrenceId = addVevent.getFirstPropertyValue('recurrence-id');
      if (!recurrenceId) continue;

      // Replace the override if there is one already
      const existing = findOverride(existingComp, recurrenceId);
      if (existing) existingComp.removeSubcomponent(existing);

      // Add the new/replacement override
      // Clone by serializing and re-parsing to avoid shared references
      const clonedVevent = new ICAL.Component(
        ICAL.parse(addVevent.toString()).find(
          (c) => Array.isArray(c) && c[0] === 'vevent'
        ) || addVevent.toJSON()
      );
      existingComp.addSubcomponent(clonedVevent);
    }

    return existingComp.toString();
  } catch {
    return null;
  }
}

/**
 * Strip METHOD property from ICS data for storage
 * (METHOD is only for transport, not for stored calendar objects)
 *
 * @param {string} icalStr - The iCal string
 * @returns {string} iCal string without METHOD
 */
function stripMethodFromIcs(icalStr) {
  try {
    const comp = new ICAL.Component(ICAL.parse(icalStr));
    const methodProp = comp.getFirstProperty('method');
    if (methodProp) {
      comp.removeProperty(methodProp);
    }

    return comp.toString();
  } catch {
    return icalStr;
  }
}

/**
 * Get SEQUENCE number from iCal data
 *
 * @param {string} icalStr - The iCal string
 * @param {ICAL.Property} [recurrenceId] - Get the one of this occurrence, if
 *   it was changed before
 * @returns {number} Sequence number (0 if not found)
 */
function getSequenceFromIcal(icalStr, recurrenceId) {
  try {
    const comp = new ICAL.Component(ICAL.parse(icalStr));
    const component =
      (recurrenceId && findOverride(comp, recurrenceId.getFirstValue())) ||
      getMasterComponent(comp) ||
      getEventComponents(comp)[0];
    if (!component) return 0;
    return component.getFirstPropertyValue('sequence') || 0;
  } catch {
    return 0;
  }
}

/**
 * Get the RECURRENCE-IDs of ICS data that only has occurrences of a series
 *
 * @param {string} icalStr - The iCal string
 * @returns {ICAL.Property[]} RECURRENCE-ID properties, none if the data has
 *   the series itself (or an event that does not repeat)
 */
function getRecurrenceIdsFromIcs(icalStr) {
  try {
    const comp = new ICAL.Component(ICAL.parse(icalStr));
    if (getMasterComponent(comp)) return [];
    return getEventComponents(comp).map((c) =>
      c.getFirstProperty('recurrence-id')
    );
  } catch {
    return [];
  }
}

module.exports = {
  processCalendarInvites
};
