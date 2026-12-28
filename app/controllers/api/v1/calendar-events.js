/*
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const Boom = require('@hapi/boom');
const ICAL = require('ical.js');
const ObjectID = require('bson-objectid');
const dayjs = require('dayjs-with-plugins');
const isSANB = require('is-string-and-not-blank');
const { boolean } = require('boolean');
const { rrulestr } = require('rrule');

const config = require('#config');
const Aliases = require('#models/aliases');
const CalendarEvents = require('#models/calendar-events');
const Calendars = require('#models/calendars');
const getEventEnd = require('#helpers/get-event-end');
const i18n = require('#helpers/i18n');
const { createRecurrenceBudget } = require('#helpers/recurrence-budget');
const setPaginationHeaders = require('#helpers/set-pagination-headers');
const updateStorageUsed = require('#helpers/update-storage-used');
const {
  detectAttendeePartstatChange,
  resetPartstatsOnSignificantChange,
  sendCalendarEmail
} = require('#helpers/send-calendar-email');
const deduplicateCalendarEvents = require('#helpers/deduplicate-calendar-events');
const { ensureICSTimestamps } = require('#helpers/stamp-ics');
const { prepareICSForStorage } = require('#helpers/prepare-ics');
const { sendApnCalendar } = require('#helpers/send-apn');
const sendNotification = require('#helpers/send-notification');
const {
  isRecoverableRruleParseError,
  sanitizeRruleLines
} = require('#helpers/sanitize-rrule-lines');

// Helper function to detect component type from ICS data
// (mirrors caldav-server.js getComponentType)
function getComponentType(icsData) {
  try {
    const parsed = ICAL.parse(icsData);
    if (!parsed || parsed.length === 0) return null;

    const comp = new ICAL.Component(parsed);
    if (!comp) return null;

    const vevent = comp.getFirstSubcomponent('vevent');
    const vtodo = comp.getFirstSubcomponent('vtodo');

    if (vevent && !vtodo) return 'VEVENT';
    if (vtodo && !vevent) return 'VTODO';
    if (vevent && vtodo) return 'VEVENT'; // Prioritize VEVENT for mixed content
    return null;
  } catch {
    return null;
  }
}

// The SQLite query builder receives sort keys as identifiers.  Keep this
// allowlist deliberately narrow and aligned with the documented API contract
// so request parameters cannot become SQL functions or expressions.
const SORTABLE_FIELDS = new Set(['created_at', 'updated_at', 'eventId']);

//
// Return a DTSTART line that rrulestr can use as a recurrence anchor.
//
// Two normalisation steps are applied:
//
//   1. VALUE=DATE (all-day) → UTC datetime string.
//      rrulestr@2.8.1 silently ignores DTSTART;VALUE=DATE and falls back
//      to new Date() as the anchor, which collapses INTERVAL phase across
//      all all-day recurring events in the same request. Converting to a
//      UTC datetime preserves the correct calendar date while giving
//      rrulestr an anchor it will actually honour.
//
//   2. DUE property used as VTODO anchor → relabelled as DTSTART.
//      RFC 5545 §3.8.5.3 requires DTSTART as the RRULE anchor, but a
//      VTODO is allowed to carry only DUE (§3.6.2). When DTSTART is
//      absent we fall back to DUE; rrulestr needs it labelled DTSTART.
//
function toRruleDtstartLine(prop, propName) {
  const raw = prop.toICALString();
  // Normalise VALUE=DATE to UTC datetime (rrulestr ignores VALUE=DATE)
  if (/value=date(?!-time)/i.test(raw)) {
    const jsDate = prop.getFirstValue().toJSDate();
    const pad = (n) => String(n).padStart(2, '0');
    const utc =
      jsDate.getUTCFullYear() +
      pad(jsDate.getUTCMonth() + 1) +
      pad(jsDate.getUTCDate()) +
      'T' +
      pad(jsDate.getUTCHours()) +
      pad(jsDate.getUTCMinutes()) +
      pad(jsDate.getUTCSeconds()) +
      'Z';
    return 'DTSTART:' + utc;
  }

  // Relabel DUE → DTSTART when used as VTODO anchor
  if (propName === 'due') return raw.replace(/^DUE/, 'DTSTART');
  return raw;
}

//
// Increment the URL-based synctoken so CalDAV clients see changes
// made via the REST API on their next sync-collection request.
// Mirrors the pure-function pattern in caldav-server.js bumpSyncToken().
//
function incrementSynctoken(synctoken) {
  const DEFAULT_SYNC_BASE = `${config.urls.web}/ns/sync-token`;
  if (typeof synctoken !== 'string' || synctoken.trim() === '') {
    return `${DEFAULT_SYNC_BASE}/1`;
  }

  const parts = synctoken.split('/');
  const num = Number.parseInt(parts[parts.length - 1], 10);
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

async function bumpSynctoken(ctx, calendarId) {
  const calendar = await Calendars.findOne(ctx.instance, ctx.state.session, {
    _id: calendarId
  });
  if (!calendar) return;
  await Calendars.findByIdAndUpdate(
    ctx.instance,
    ctx.state.session,
    calendar._id,
    {
      $set: { synctoken: incrementSynctoken(calendar.synctoken) }
    }
  );
}

function json(calendarEvent, calendar) {
  // Transform calendar event data for API response
  //
  // Heal stale DTSTAMP / LAST-MODIFIED on read.
  // Records created via the API before the stampICS write-path fix
  // may still carry outdated ICS-level timestamps.  Using the
  // authoritative `updated_at` from the database ensures API consumers
  // see a LAST-MODIFIED that reflects the real modification time.
  //
  const healedIcal = ensureICSTimestamps(
    calendarEvent.ical,
    calendarEvent.updated_at
  );

  const object = {
    //
    // NOTE: we use `eventId` vs `_id` since
    //       CalDAV spec allows arbitrary ID's from clients
    //
    id: calendarEvent.eventId,
    calendar_id: calendar.calendarId,
    ical: healedIcal,
    deleted_at: calendarEvent.deleted_at,
    created_at: calendarEvent.created_at,
    updated_at: calendarEvent.updated_at,
    object: 'calendar_event'
  };

  // Parse iCal data to extract common properties
  if (calendarEvent.ical) {
    try {
      const parsed = ICAL.parse(calendarEvent.ical);
      const comp = new ICAL.Component(parsed);
      const vevent = comp.getFirstSubcomponent('vevent');
      const vtodo = comp.getFirstSubcomponent('vtodo');

      if (vevent) {
        const event = new ICAL.Event(vevent);
        object.summary = event.summary;
        object.description = event.description;
        object.location = event.location;
        object.start_date = event.startDate ? event.startDate.toJSDate() : null;
        object.end_date = event.endDate ? event.endDate.toJSDate() : null;
        object.uid = event.uid;
        object.status = vevent.getFirstPropertyValue('status');
        object.organizer = vevent.getFirstPropertyValue('organizer');
      } else if (vtodo) {
        // Extract VTODO properties for task/reminder responses
        object.summary = vtodo.getFirstPropertyValue('summary');
        object.description = vtodo.getFirstPropertyValue('description');
        object.location = vtodo.getFirstPropertyValue('location');
        object.uid = vtodo.getFirstPropertyValue('uid');
        object.status = vtodo.getFirstPropertyValue('status');
        object.organizer = vtodo.getFirstPropertyValue('organizer');
        object.component_type = 'VTODO';

        // VTODO uses DUE instead of DTEND
        const dtstart = vtodo.getFirstPropertyValue('dtstart');
        const due = vtodo.getFirstPropertyValue('due');
        object.start_date =
          dtstart && dtstart.toJSDate ? dtstart.toJSDate() : null;
        object.end_date = due && due.toJSDate ? due.toJSDate() : null;

        // VTODO-specific fields
        const completed = vtodo.getFirstPropertyValue('completed');
        object.completed =
          completed && completed.toJSDate ? completed.toJSDate() : null;
        const percentComplete = vtodo.getFirstPropertyValue('percent-complete');
        object.percent_complete =
          percentComplete !== null && percentComplete !== undefined
            ? Number(percentComplete)
            : null;
      }
    } catch {
      // If parsing fails, just return the basic object
    }
  }

  return object;
}

async function list(ctx) {
  const recurrenceBudget = createRecurrenceBudget();
  const query = {};

  // Filter by calendar if specified
  let calendar;
  const calendarMap = new Map();
  if (isSANB(ctx.query.calendar_id)) {
    // Validate calendar exists and user has access
    calendar = await Calendars.findOne(ctx.instance, ctx.state.session, {
      calendarId: ctx.query.calendar_id
    });

    if (!calendar)
      throw Boom.badRequest(ctx.translateError('CALENDAR_DOES_NOT_EXIST'));

    calendarMap.set(calendar._id.toString(), calendar);

    query.calendar = calendar._id;
  }

  // Exclude deleted events by default
  if (!boolean(ctx.query.include_deleted)) {
    query.deleted_at = { $exists: false };
  }

  // Parse sort parameter
  // Supports: ?sort=created_at, ?sort=-created_at, ?sort=updated_at,-created_at
  // Valid fields: created_at, updated_at, eventId
  let sort = { created_at: -1 }; // default sort
  if (isSANB(ctx.query.sort)) {
    const sortFields = ctx.query.sort.split(',').map((s) => s.trim());
    const sortObj = {};
    for (const field of sortFields) {
      const name = field.startsWith('-') ? field.slice(1) : field;
      if (!SORTABLE_FIELDS.has(name))
        throw Boom.badRequest('Invalid calendar event sort field');

      sortObj[name] = field.startsWith('-') ? -1 : 1;
    }

    sort = sortObj;
  }

  // Filter by date range if specified
  if (isSANB(ctx.query.start_date) || isSANB(ctx.query.end_date)) {
    let start;
    let end;

    if (isSANB(ctx.query.start_date)) {
      if (!dayjs(ctx.query.start_date).isValid())
        throw Boom.badRequest(ctx.translateError('START_DATE_INVALID'));
      start = new Date(ctx.query.start_date);
    }

    if (isSANB(ctx.query.end_date)) {
      if (!dayjs(ctx.query.end_date).isValid())
        throw Boom.badRequest(ctx.translateError('END_DATE_INVALID'));
      end = new Date(ctx.query.end_date);
    }

    if (start && end && start.getTime() > end.getTime())
      throw Boom.badRequest(ctx.translateError('END_BEFORE_START'));

    // This requires more complex querying of the ical field
    const events = await CalendarEvents.find(
      ctx.instance,
      ctx.state.session,
      query
    );

    const filteredEventIds = [];

    //
    // NOTE: an event can have multiple RRULE, RDATE, EXDATE values
    // NOTE: if you update this, also update the logic in caldav-server.js
    //
    for (const event of events) {
      try {
        const comp = new ICAL.Component(ICAL.parse(event.ical));
        const vevents = comp.getAllSubcomponents('vevent');
        const vtodos = comp.getAllSubcomponents('vtodo');

        if (vevents.length === 0 && vtodos.length === 0) {
          const err = new TypeError('Event missing VEVENT or VTODO component');
          ctx.logger.error(err, { event, calendar });
          continue;
        }

        let match = false;

        // Process VEVENT components
        for (const vevent of vevents) {
          let lines = [];
          // start = dtstart
          // end = dtend
          let dtstart = vevent.getFirstPropertyValue('dtstart');
          if (!dtstart || !(dtstart instanceof ICAL.Time)) {
            const err = new TypeError('DTSTART missing on event');
            ctx.logger.warn(err, { event, calendar });
            continue;
          }

          dtstart = dtstart.toJSDate();

          const dtend = getEventEnd(vevent)?.toJSDate() || dtstart;

          // IMPORTANT: include DTSTART in the rule-set text. Without it,
          // rrulestr defaults the anchor to `new Date()` (parse-time),
          // which collapses the INTERVAL phase across all events parsed
          // in the same request. Symptom: every event with the same RRULE
          // shape (e.g. FREQ=MONTHLY;INTERVAL=3;BYDAY=-1TH) appears to
          // expand to the same dates regardless of its true DTSTART.
          // See test/api/v1-alias-endpoints.js "lists recurring events
          // anchored to their own DTSTART, not parse-time".
          //
          // Additionally, rrulestr@2.8.1 silently ignores DTSTART;VALUE=DATE
          // (all-day events) and falls back to new Date(), so we normalise
          // those to a UTC datetime string before passing to rrulestr.
          const dtstartProp = vevent.getFirstProperty('dtstart');
          if (dtstartProp)
            lines.push(toRruleDtstartLine(dtstartProp, 'dtstart'));
          const recurrenceStartCount = lines.length;

          for (const key of ['rrule', 'exrule', 'exdate', 'rdate']) {
            const properties = vevent.getAllProperties(key);
            for (const prop of properties) {
              lines.push(prop.toICALString());
            }
          }

          const recurrenceLineCount = lines.length - recurrenceStartCount;

          if (recurrenceLineCount === 0) {
            // Non-recurring event - check if event overlaps with query range
            // Event overlaps if: event_start <= query_end && event_end >= query_start
            const eventOverlaps =
              (!end || dtstart <= end) && (!start || dtend >= start);

            if (eventOverlaps) {
              match = true;
              break;
            }

            continue;
          }

          // Handle recurring events
          // Defence in depth: drop any line that isn't a recognised
          // recurrence-input property (BEGIN:STANDARD/DAYLIGHT bleed,
          // TZNAME, mis-folded continuations … see sanitizeRruleLines).
          lines = sanitizeRruleLines(lines);
          if (lines.length === 0) continue;
          try {
            // (parsed here to report malformed rules; expanded by recurrenceBudget)
            rrulestr(lines.join('\n'));
          } catch (err) {
            if (isRecoverableRruleParseError(err)) {
              // Preserve the stored resource, but do not let malformed client
              // recurrence metadata abort the remainder of this API query.
              ctx.logger.warn('Skipping event with invalid RRULE', {
                err,
                event: event._id,
                calendar: event.calendar
              });
              continue;
            } else {
              err.isCodeBug = true;
              ctx.logger.fatal(err);
              throw err;
            }
          }

          if (!start && !end) continue;

          // (bounded in time, see helpers/recurrence-budget.js)
          const inRange = recurrenceBudget.matches(lines.join('\n'), {
            // (an occurrence that began before the range can still run into it)
            start: start && new Date(start - Math.max(0, dtend - dtstart - 1)),
            end
          });
          if (inRange === null) {
            // too expensive to tell: include it rather than block or hide it
            ctx.logger.warn('Event recurrence too expensive to expand', {
              event: event._id,
              calendar: event.calendar
            });
            match = true;
            break;
          }

          if (inRange) {
            match = true;
            break;
          }
        }

        // Process VTODO components (tasks)
        if (!match) {
          for (const vtodo of vtodos) {
            let lines = [];
            // For tasks, we use DUE instead of DTEND, and DTSTART might not exist
            let dtstart = vtodo.getFirstPropertyValue('dtstart');
            let due = vtodo.getFirstPropertyValue('due');

            // Convert to JS dates if they exist
            dtstart =
              dtstart && dtstart instanceof ICAL.Time
                ? dtstart.toJSDate()
                : null;
            due = due && due instanceof ICAL.Time ? due.toJSDate() : null;

            // Anchor the rule with DTSTART (or DUE if DTSTART is absent —
            // VTODO recurrence is allowed to be relative to either). See
            // the matching VEVENT branch above for the full explanation.
            // toRruleDtstartLine() also normalises VALUE=DATE anchors to a
            // UTC datetime string, since rrulestr@2.8.1 ignores VALUE=DATE.
            const dtstartProp = vtodo.getFirstProperty('dtstart');
            const dueProp = vtodo.getFirstProperty('due');
            const anchorProp = dtstartProp || dueProp;
            if (anchorProp)
              lines.push(toRruleDtstartLine(anchorProp, anchorProp.name));

            const recurrenceStartCount = lines.length;

            // Collect recurrence rules for tasks (if any)
            for (const key of ['rrule', 'exrule', 'exdate', 'rdate']) {
              const properties = vtodo.getAllProperties(key);
              for (const prop of properties) {
                lines.push(prop.toICALString());
              }
            }

            const recurrenceLineCount = lines.length - recurrenceStartCount;

            if (recurrenceLineCount === 0) {
              // Non-recurring task - check date ranges
              // For tasks, we need to be more flexible with date matching
              const taskStart = dtstart;
              const taskEnd = due || dtstart; // Use due date or start date

              if (taskStart || taskEnd) {
                // If we have any date for the task, check overlap
                const taskOverlaps =
                  (!end || (taskStart && taskStart <= end)) &&
                  (!start || (taskEnd && taskEnd >= start));

                if (taskOverlaps) {
                  match = true;
                  break;
                }
              }

              continue;
            }

            // Handle recurring tasks (similar to events)
            // Defence in depth: drop any line that isn't a recognised
            // recurrence-input property (see sanitizeRruleLines header).
            lines = sanitizeRruleLines(lines);
            if (lines.length === 0) continue;
            try {
              // (parsed here to report malformed rules; expanded by recurrenceBudget)
              rrulestr(lines.join('\n'));
            } catch (err) {
              if (isRecoverableRruleParseError(err)) {
                // Preserve the stored resource, but do not let malformed client
                // recurrence metadata abort the remainder of this API query.
                ctx.logger.warn('Skipping task with invalid RRULE', {
                  err,
                  event: event._id,
                  calendar: event.calendar
                });
                continue;
              } else {
                err.isCodeBug = true;
                ctx.logger.fatal(err);
                throw err;
              }
            }

            if (!start && !end) continue;

            // (bounded in time, see helpers/recurrence-budget.js)
            const inRange = recurrenceBudget.matches(lines.join('\n'), {
              start,
              end
            });
            if (inRange === null) {
              // too expensive to tell: include it rather than block or hide it
              ctx.logger.warn('Task recurrence too expensive to expand', {
                event: event._id,
                calendar: event.calendar
              });
              match = true;
              break;
            }

            if (inRange) {
              match = true;
              break;
            }
          }
        }

        if (match) filteredEventIds.push(event._id);
      } catch (err) {
        ctx.logger.error(err, { event });
        // Continue processing other events even if one fails
        continue;
      }
    }

    // Update query to only include filtered events
    query._id = { $in: filteredEventIds };
  }

  // Get calendar events with pagination
  const [calendarEvents, itemCount] = await Promise.all([
    CalendarEvents.find(
      ctx.instance,
      ctx.state.session,
      query,
      {},
      {
        limit: ctx.query.limit,
        offset: ctx.paginate.skip,
        sort
      }
    ),
    CalendarEvents.countDocuments(ctx.instance, ctx.state.session, query)
  ]);

  const pageCount = Math.ceil(itemCount / ctx.query.limit);

  // Set pagination headers
  setPaginationHeaders(
    ctx,
    pageCount,
    ctx.query.page,
    calendarEvents.length,
    itemCount
  );

  // Load calendars for events that don't have them cached
  const calendarIds = new Set();
  for (const event of calendarEvents) {
    if (!calendarMap.has(event.calendar.toString())) {
      calendarIds.add(event.calendar);
    }
  }

  if (calendarIds.size > 0) {
    const calendars = await Calendars.find(ctx.instance, ctx.state.session, {
      _id: { $in: [...calendarIds] }
    });

    for (const cal of calendars) {
      calendarMap.set(cal._id.toString(), cal);
    }
  }

  //
  // Deduplicate by eventId, keeping the most recently updated copy.
  // (webmail and the apps tell the events of a list of every calendar apart by
  // their id alone; the list of one calendar has its own copy of the event)
  //
  const dedupedEvents = deduplicateCalendarEvents(calendarEvents, {
    acrossCalendars: !calendar
  });

  ctx.body = dedupedEvents.map((calendarEvent) => {
    const cal = calendarMap.get(calendarEvent.calendar.toString());
    return json(calendarEvent, cal);
  });
}

async function create(ctx) {
  const { body } = ctx.request;

  // Validate required fields
  // (`calendar_id` and `event_id` are query values; a JSON object here
  // would reach the SQL builder)
  if (!isSANB(body.calendar_id)) {
    throw Boom.badRequest(ctx.translateError('CALENDAR_ID_REQUIRED'));
  }

  // (optional: a missing, null or empty one is generated below)
  if (
    body.event_id !== undefined &&
    body.event_id !== null &&
    body.event_id !== '' &&
    !isSANB(body.event_id)
  ) {
    throw Boom.badRequest(ctx.translateError('CALENDAR_EVENT_INVALID_ID'));
  }

  if (!body.ical) {
    throw Boom.badRequest(ctx.translateError('ICAL_DATA_REQUIRED'));
  }

  // Validate calendar exists and user has access
  const calendar = await Calendars.findOne(ctx.instance, ctx.state.session, {
    calendarId: body.calendar_id
  });

  if (!calendar) {
    throw Boom.badRequest(ctx.translateError('CALENDAR_DOES_NOT_EXIST'));
  }

  const eventId = body.event_id || new ObjectID().toString();

  //
  // Find-before-write dedup: search for ALL existing events with this eventId
  // in this calendar (including soft-deleted) to prevent duplicates.
  // If found, update the latest one (resurrection) instead of creating a duplicate.
  //
  const existingAll = await CalendarEvents.find(
    ctx.instance,
    ctx.state.session,
    { eventId, calendar: calendar._id }
  );

  // Check if over quota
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

  const normalizedIcal = prepareICSForStorage(body.ical, {
    stamp: true,
    normalizeAlarms: true
  });
  // Encode @ as %40 in path segments for CalDAV href compatibility.
  // iOS URL parser treats bare @ in path as a userinfo separator,
  // which corrupts the URL and causes events to silently not appear.
  const href = `/dav/${ctx.state.session.user.username.replaceAll(
    '@',
    '%40'
  )}/${calendar.calendarId}/${eventId.replaceAll('@', '%40')}.ics`;

  let calendarEvent;

  if (existingAll.length > 0) {
    // Deduplicate: keep the latest by updated_at, soft-delete extras
    const deduped = deduplicateCalendarEvents(existingAll);
    const keeper = deduped[0];

    // Soft-delete extra duplicates
    for (const dup of existingAll) {
      if (dup._id.toString() !== keeper._id.toString()) {
        dup.deleted_at = new Date();
        dup.instance = ctx.instance;
        dup.session = ctx.state.session;
        dup.isNew = false;
        await dup.save();
      }
    }

    // Update the keeper with new ICS data and resurrect if soft-deleted
    keeper.ical = normalizedIcal;
    keeper.href = href;
    keeper.deleted_at = null; // Resurrect if soft-deleted
    keeper.instance = ctx.instance;
    keeper.session = ctx.state.session;
    keeper.isNew = false;
    calendarEvent = await keeper.save();
  } else {
    // Truly new event - create it
    calendarEvent = await CalendarEvents.create({
      // db virtual helper
      instance: ctx.instance,
      session: ctx.state.session,

      // eventId
      eventId,

      // calendar reference
      calendar: calendar._id,

      // iCal data (normalize M365 recurring events + sanitize FILENAME params)
      ical: normalizedIcal,

      // Construct href for CalDAV sync-collection responses
      href
    });
  }

  ctx.body = json(calendarEvent, calendar);

  // Bump synctoken so CalDAV clients see this change on next sync.
  // This MUST be awaited so the token is persisted before the response
  // is sent — otherwise a CalDAV client (e.g. iPhone Reminders) that
  // syncs immediately after the API call may still see the old token
  // and skip fetching the new VTODO/VEVENT.
  try {
    await Calendars.findByIdAndUpdate(
      ctx.instance,
      ctx.state.session,
      calendar._id,
      {
        $set: { synctoken: incrementSynctoken(calendar.synctoken) }
      }
    );
  } catch (err) {
    ctx.logger.fatal(err, { calendarEvent, session: ctx.state.session });
  }

  // Send apple push notification for calendar sync
  sendApnCalendar(ctx.client, ctx.state.session.user.alias_id)
    .then()
    .catch((err) => ctx.logger.fatal(err));

  // Send websocket push notification
  sendNotification(
    ctx.client,
    ctx.state.session.user.alias_id,
    'calendarEventCreated',
    {
      calendarEvent: {
        id: calendarEvent._id.toString(),
        eventId: calendarEvent.eventId,
        calendarId: calendar.calendarId,
        ical: calendarEvent.ical || '',
        href: calendarEvent.href || '',
        componentType: getComponentType(calendarEvent.ical || '') || 'VEVENT',
        object: 'calendar_event'
      }
    }
  );

  // Send invite emails to attendees (non-blocking, mirrors CalDAV server behavior)
  // Pass ctx.instance for RFC 6638 §7.3 SCHEDULE-STATUS write-back
  sendCalendarEmail(
    ctx,
    calendar,
    calendarEvent,
    'REQUEST',
    undefined,
    ctx.instance
  ).catch((err) =>
    ctx.logger.fatal(err, { calendarEvent, session: ctx.state.session })
  );

  // Update storage in background (calendar events contribute to storage usage)
  updateStorageUsed(ctx.state.session.user.alias_id, ctx.client)
    .then()
    .catch((err) =>
      ctx.logger.fatal(err, { calendarEvent, session: ctx.state.session })
    );
}

//
// Find the event of a request by its id.
//
// An id is unique within a calendar only (one file imported into two calendars
// gives both an event of that id), so `calendar` says which is meant.  Without
// it the most recently updated one is used, and one that is not deleted before
// one that is.  Other rows of that event in the same calendar are duplicates.
//
async function findEvent(ctx, { calendar, includeDeleted = false } = {}) {
  const query = { eventId: ctx.params.id };
  if (calendar) query.calendar = calendar._id;

  let matches = await CalendarEvents.find(
    ctx.instance,
    ctx.state.session,
    query
  );
  const active = matches.filter((event) => !event.deleted_at);
  if (active.length > 0 || !includeDeleted) matches = active;

  matches.sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
  const [calendarEvent] = matches;

  return {
    calendarEvent,
    duplicates: matches
      .slice(1)
      .filter(
        (event) =>
          event.calendar.toString() === calendarEvent.calendar.toString()
      )
  };
}

async function softDelete(ctx, events) {
  for (const event of events) {
    event.deleted_at = new Date();
    event.instance = ctx.instance;
    event.session = ctx.state.session;
    event.isNew = false;
    await event.save();
  }
}

// The calendar named by an optional `calendar_id`
async function findCalendar(ctx, calendarId) {
  if (calendarId === undefined) return;

  if (!isSANB(calendarId))
    throw Boom.badRequest(ctx.translateError('CALENDAR_ID_REQUIRED'));

  const calendar = await Calendars.findOne(ctx.instance, ctx.state.session, {
    calendarId
  });

  if (!calendar)
    throw Boom.badRequest(ctx.translateError('CALENDAR_DOES_NOT_EXIST'));

  return calendar;
}

async function retrieve(ctx) {
  // Validate calendar event ID
  if (!isSANB(ctx.params.id))
    throw Boom.badRequest(ctx.translateError('CALENDAR_EVENT_INVALID_ID'));

  //
  // Return the latest of the matching events.
  // Soft-delete any extra duplicates encountered.
  //
  const { calendarEvent, duplicates } = await findEvent(ctx, {
    calendar: await findCalendar(ctx, ctx.query.calendar_id || undefined)
  });
  await softDelete(ctx, duplicates);

  if (!calendarEvent)
    throw Boom.notFound(ctx.translateError('CALENDAR_EVENT_DOES_NOT_EXIST'));

  const calendar = await Calendars.findOne(ctx.instance, ctx.state.session, {
    _id: calendarEvent.calendar
  });

  if (!calendar)
    throw Boom.badRequest(ctx.translateError('CALENDAR_DOES_NOT_EXIST'));

  ctx.body = json(calendarEvent, calendar);
}

async function update(ctx) {
  const { body } = ctx.request;

  // Validate calendar event ID
  if (!isSANB(ctx.params.id))
    throw Boom.badRequest(ctx.translateError('CALENDAR_EVENT_INVALID_ID'));

  // (the calendar the event is to be in: it is moved there from another)
  const target = await findCalendar(ctx, body.calendar_id);

  //
  // Keep the latest by updated_at, soft-delete extras, and resurrect if needed.
  // (with an event of this id in the target already, that is the one meant)
  //
  let found = target ? await findEvent(ctx, { calendar: target }) : {};
  if (!found.calendarEvent)
    found = await findEvent(ctx, { includeDeleted: true });

  const { calendarEvent, duplicates } = found;
  await softDelete(ctx, duplicates);

  if (!calendarEvent) {
    throw Boom.notFound(ctx.translateError('CALENDAR_EVENT_DOES_NOT_EXIST'));
  }

  // Resurrect soft-deleted event if it was previously deleted
  if (
    calendarEvent.deleted_at !== null &&
    calendarEvent.deleted_at !== undefined
  ) {
    calendarEvent.deleted_at = null;
  }

  // Check if over quota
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

  // Update calendar if specified
  const previous =
    target && target._id.toString() !== calendarEvent.calendar.toString()
      ? { calendar: calendarEvent.calendar, href: calendarEvent.href }
      : null;
  if (previous) {
    // (what was deleted from the target under this id gives way to the event)
    await CalendarEvents.deleteMany(ctx.instance, ctx.state.session, {
      eventId: calendarEvent.eventId,
      calendar: target._id
    });

    calendarEvent.calendar = target._id;
    // (the same file name, in the other calendar)
    if (previous.href)
      calendarEvent.href = `/dav/${ctx.state.session.user.username.replaceAll(
        '@',
        '%40'
      )}/${target.calendarId}/${previous.href.split('/').pop()}`;
  }

  // Save old ICS for detecting removed attendees
  const oldIcal = calendarEvent.ical;

  // Update iCal data if specified (normalize M365 recurring events + sanitize FILENAME params)
  if (body.ical !== undefined) {
    calendarEvent.ical = prepareICSForStorage(body.ical, {
      stamp: true,
      normalizeAlarms: true
    });
  }

  // Set db virtual helpers
  calendarEvent.instance = ctx.instance;
  calendarEvent.session = ctx.state.session;
  calendarEvent.isNew = false;

  await calendarEvent.save();

  //
  // A CalDAV client removes a moved event from the calendar it was in once a
  // sync of that calendar reports it as deleted.
  //
  if (previous) {
    await CalendarEvents.create({
      instance: ctx.instance,
      session: ctx.state.session,
      eventId: calendarEvent.eventId,
      calendar: previous.calendar,
      href: previous.href,
      ical: oldIcal,
      deleted_at: new Date()
    });
    await bumpSynctoken(ctx, previous.calendar);
  }

  const calendar = await Calendars.findOne(ctx.instance, ctx.state.session, {
    _id: calendarEvent.calendar
  });

  if (!calendar)
    throw Boom.badRequest(ctx.translateError('CALENDAR_DOES_NOT_EXIST'));

  ctx.body = json(calendarEvent, calendar);

  // Bump synctoken so CalDAV clients see this change on next sync.
  // This MUST be awaited so the token is persisted before the response
  // is sent — otherwise a CalDAV client (e.g. iPhone Reminders) that
  // syncs immediately after the API call may still see the old token
  // and skip fetching the updated VTODO/VEVENT.
  try {
    await Calendars.findByIdAndUpdate(
      ctx.instance,
      ctx.state.session,
      calendar._id,
      {
        $set: { synctoken: incrementSynctoken(calendar.synctoken) }
      }
    );
  } catch (err) {
    ctx.logger.fatal(err, { calendarEvent, session: ctx.state.session });
  }

  // Suppress notifications when nothing has actually changed (no-op update)
  const icsChanged = String(oldIcal || '') !== String(calendarEvent.ical || '');

  if (icsChanged || previous) {
    // Send apple push notification for calendar sync
    sendApnCalendar(ctx.client, ctx.state.session.user.alias_id)
      .then()
      .catch((err) => ctx.logger.fatal(err));

    // Send websocket push notification
    sendNotification(
      ctx.client,
      ctx.state.session.user.alias_id,
      'calendarEventUpdated',
      {
        calendarEvent: {
          id: calendarEvent._id.toString(),
          eventId: calendarEvent.eventId,
          calendarId: calendar.calendarId,
          ical: calendarEvent.ical || '',
          href: calendarEvent.href || '',
          componentType: getComponentType(calendarEvent.ical || '') || 'VEVENT',
          object: 'calendar_event'
        }
      }
    );
  }

  //
  // Determine if this is an organizer update or an attendee PARTSTAT change.
  // Mirrors CalDAV server behavior using the same shared helpers.
  // Wrapped in try/catch so errors in ICAL parsing or email sending
  // do not corrupt the already-sent response (which causes "connection reset").
  //
  try {
    if (oldIcal && calendarEvent.ical) {
      const comp = new ICAL.Component(ICAL.parse(calendarEvent.ical));
      const vevent =
        comp.getFirstSubcomponent('vevent') ||
        comp.getFirstSubcomponent('vtodo');
      const orgProp = vevent ? vevent.getFirstProperty('organizer') : null;
      const orgVal = orgProp ? orgProp.getFirstValue() : null;
      const organizerEmail = orgVal
        ? orgVal
            .replace(/^mailto:/i, '')
            .toLowerCase()
            .trim()
        : null;
      const isOrganizer = organizerEmail === ctx.state.session.user.username;

      if (!isOrganizer && organizerEmail) {
        //
        // Attendee-side REPLY generation (GAP 3)
        // Uses shared helper to detect PARTSTAT changes across all VEVENTs.
        //
        const { changed, scheduleAgent } = detectAttendeePartstatChange(
          calendarEvent.ical,
          oldIcal,
          ctx.state.session.user.username
        );
        //
        // RFC 6638 §8.1: Schedule-Reply: F header suppresses the REPLY.
        // RFC 6638 §7.1: SCHEDULE-AGENT=CLIENT or NONE on the attendee also suppresses it.
        //
        const scheduleReplyHeader = ctx.request.get('schedule-reply');
        const suppressReply =
          scheduleReplyHeader === 'F' ||
          (scheduleAgent &&
            ['CLIENT', 'NONE'].includes(scheduleAgent.toUpperCase()));
        if (changed && !suppressReply) {
          sendCalendarEmail(
            ctx,
            calendar,
            calendarEvent,
            'REPLY',
            oldIcal
          ).catch((err) =>
            ctx.logger.fatal(err, {
              calendarEvent,
              session: ctx.state.session
            })
          );
        }
      } else if (isOrganizer) {
        //
        // Organizer update (GAP 4 & 5)
        // Uses shared helper to reset PARTSTATs and increment SEQUENCE
        // on time/recurrence changes across all VEVENTs.
        //
        const { updatedIcal, resetCount } = resetPartstatsOnSignificantChange(
          calendarEvent.ical,
          oldIcal,
          organizerEmail
        );

        if (resetCount > 0) {
          // Save the updated iCal with reset PARTSTATs
          calendarEvent.ical = updatedIcal;
          calendarEvent.instance = ctx.instance;
          calendarEvent.session = ctx.state.session;
          calendarEvent.isNew = false;
          calendarEvent.save().catch((err) =>
            ctx.logger.fatal(err, {
              calendarEvent,
              session: ctx.state.session
            })
          );
        }

        // Send REQUEST to attendees (pass oldIcal so removed attendees get CANCEL)
        // Pass ctx.instance for RFC 6638 §7.3 SCHEDULE-STATUS write-back
        sendCalendarEmail(
          ctx,
          calendar,
          calendarEvent,
          'REQUEST',
          oldIcal,
          ctx.instance
        ).catch((err) =>
          ctx.logger.fatal(err, {
            calendarEvent,
            session: ctx.state.session
          })
        );
      }
    }
  } catch (err) {
    ctx.logger.fatal(err, { calendarEvent, session: ctx.state.session });
  }

  // Update storage in background (calendar event size may have changed)
  updateStorageUsed(ctx.state.session.user.alias_id, ctx.client)
    .then()
    .catch((err) =>
      ctx.logger.fatal(err, { calendarEvent, session: ctx.state.session })
    );
}

async function remove(ctx) {
  // Validate calendar event ID
  if (!isSANB(ctx.params.id))
    throw Boom.badRequest(ctx.translateError('CALENDAR_EVENT_INVALID_ID'));

  //
  // Soft-delete the event and any duplicates of it.
  //
  // `calendar_id` in the query is the calendar to delete it from.  The one in
  // the body only says which event of that id is preferred: webmail and the
  // apps send the calendar picked in the form of the event, or the one it was
  // in before it was moved, and take a 404 for an event that is gone.
  //
  let found = {};
  if (ctx.query.calendar_id) {
    found = await findEvent(ctx, {
      calendar: await findCalendar(ctx, ctx.query.calendar_id)
    });
  } else {
    const preferred = isSANB(ctx.request.body?.calendar_id)
      ? await Calendars.findOne(ctx.instance, ctx.state.session, {
          calendarId: ctx.request.body.calendar_id
        })
      : null;
    if (preferred) found = await findEvent(ctx, { calendar: preferred });
    if (!found.calendarEvent) found = await findEvent(ctx);
  }

  const { calendarEvent, duplicates } = found;

  if (!calendarEvent) {
    throw Boom.notFound(ctx.translateError('CALENDAR_EVENT_DOES_NOT_EXIST'));
  }

  await softDelete(ctx, [calendarEvent, ...duplicates]);

  const calendar = await Calendars.findOne(ctx.instance, ctx.state.session, {
    _id: calendarEvent.calendar
  });

  if (!calendar)
    throw Boom.badRequest(ctx.translateError('CALENDAR_DOES_NOT_EXIST'));

  ctx.body = json(calendarEvent, calendar);

  // Bump synctoken so CalDAV clients see this deletion on next sync.
  // This MUST be awaited so the token is persisted before the response
  // is sent — otherwise a CalDAV client (e.g. iPhone Reminders) that
  // syncs immediately after the API call may still see the old token
  // and skip fetching the deletion.
  try {
    await Calendars.findByIdAndUpdate(
      ctx.instance,
      ctx.state.session,
      calendar._id,
      {
        $set: { synctoken: incrementSynctoken(calendar.synctoken) }
      }
    );
  } catch (err) {
    ctx.logger.fatal(err, { calendarEvent, session: ctx.state.session });
  }

  // Send apple push notification for calendar sync
  sendApnCalendar(ctx.client, ctx.state.session.user.alias_id)
    .then()
    .catch((err) => ctx.logger.fatal(err));

  // Send websocket push notification
  sendNotification(
    ctx.client,
    ctx.state.session.user.alias_id,
    'calendarEventDeleted',
    {
      calendarEvent: {
        id: calendarEvent._id.toString(),
        eventId: calendarEvent.eventId,
        calendarId: calendar.calendarId,
        ical: calendarEvent.ical || '',
        componentType: getComponentType(calendarEvent.ical || '') || 'VEVENT',
        object: 'calendar_event'
      }
    }
  );

  //
  // Determine if the user is the organizer or an attendee.
  // Mirrors CalDAV server DELETE behavior using the same shared helpers.
  // Wrapped in try/catch so errors in ICAL parsing or email sending
  // do not corrupt the already-sent response (which causes "connection reset").
  //
  try {
    if (calendarEvent.ical) {
      const comp = new ICAL.Component(ICAL.parse(calendarEvent.ical));
      const vevent =
        comp.getFirstSubcomponent('vevent') ||
        comp.getFirstSubcomponent('vtodo');
      const orgProp = vevent ? vevent.getFirstProperty('organizer') : null;
      const orgVal = orgProp ? orgProp.getFirstValue() : null;
      const organizerEmail = orgVal
        ? orgVal
            .replace(/^mailto:/i, '')
            .toLowerCase()
            .trim()
        : null;
      const isOrganizer = organizerEmail === ctx.state.session.user.username;

      if (isOrganizer) {
        // Organizer deleting - send CANCEL to all attendees
        sendCalendarEmail(ctx, calendar, calendarEvent, 'CANCEL').catch((err) =>
          ctx.logger.fatal(err, {
            calendarEvent,
            session: ctx.state.session
          })
        );
      } else if (organizerEmail && vevent) {
        // Check if event is already cancelled by organizer
        // If so, don't send DECLINED reply (organizer already knows event is cancelled)
        const statusProp = vevent.getFirstPropertyValue('status');
        if (statusProp && statusProp.toUpperCase() === 'CANCELLED') {
          ctx.logger.debug('Event already cancelled, skipping DECLINED reply', {
            eventId: calendarEvent.eventId,
            status: statusProp
          });
        } else {
          // Attendee deleting - send DECLINED REPLY to organizer
          // RFC 6638 §8.1: Schedule-Reply: F header suppresses the REPLY.
          // RFC 6638 §7.1: SCHEDULE-AGENT=CLIENT or NONE also suppresses it.
          const delScheduleReplyHeader = ctx.request.get('schedule-reply');
          const attProps = vevent.getAllProperties('attendee');
          let shouldSendReply = delScheduleReplyHeader !== 'F';
          for (const att of attProps) {
            const email = (att.getFirstValue() || '')
              .replace(/^mailto:/i, '')
              .toLowerCase()
              .trim();
            if (email === ctx.state.session.user.username) {
              const sa = att.getParameter('schedule-agent');
              if (sa && ['CLIENT', 'NONE'].includes(sa.toUpperCase())) {
                shouldSendReply = false;
              }

              // Set PARTSTAT to DECLINED before sending
              att.setParameter('partstat', 'DECLINED');
              break;
            }
          }

          if (shouldSendReply) {
            // Update the event ical with DECLINED status for the REPLY
            const declinedEvent = {
              ...(calendarEvent.toObject
                ? calendarEvent.toObject()
                : calendarEvent),
              ical: comp.toString()
            };
            sendCalendarEmail(ctx, calendar, declinedEvent, 'REPLY').catch(
              (err) =>
                ctx.logger.fatal(err, {
                  calendarEvent,
                  session: ctx.state.session
                })
            );
          }
        }
      }
    }
  } catch (err) {
    ctx.logger.fatal(err, { calendarEvent, session: ctx.state.session });
  }

  // Update storage in background (calendar event was deleted, reducing storage usage)
  updateStorageUsed(ctx.state.session.user.alias_id, ctx.client)
    .then()
    .catch((err) =>
      ctx.logger.fatal(err, { calendarEvent, session: ctx.state.session })
    );
}

module.exports = {
  list,
  create,
  retrieve,
  update,
  remove
};
