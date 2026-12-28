/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

/**
 * E2E tests for processCalendarInvites
 *
 * These tests verify the end-to-end flow of processing pending CalendarInvites
 * from MongoDB through the public processCalendarInvites entry point.
 *
 * Architecture:
 *   CalendarInvites (real MongoDB) → processCalendarInvites → CalendarEvents/Calendars (sinon stubs)
 *
 * The CalendarEvents and Calendars models are SQLite-backed and require a real
 * CalDAV server instance + session. We stub their methods with sinon so that
 * processCalendarInvites exercises all its real internal logic (parsing, method
 * dispatch, iCal manipulation, PARTSTAT updates, SEQUENCE checks, etc.) while
 * the I/O boundary is mocked.
 *
 * No private/internal functions are imported or tested directly.
 */

const test = require('ava');
const sinon = require('sinon');
const ICAL = require('ical.js');
const mongoose = require('mongoose');

const utils = require('../utils');
const CalendarInvites = require('#models/calendar-invites');
const CalendarEvents = require('#models/calendar-events');
const Calendars = require('#models/calendars');
const getEventEnd = require('#helpers/get-event-end');
const { processCalendarInvites } = require('#helpers/process-calendar-invites');

// ─── Sample ICS Data ─────────────────────────────────────────────────────────

const ORGANIZER_EVENT_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Forward Email//CalDAV//EN',
  'BEGIN:VEVENT',
  'UID:test-event-uid-123',
  'DTSTAMP:20250129T100000Z',
  'DTSTART:20250129T100000Z',
  'DTEND:20250129T110000Z',
  'SUMMARY:Test Event',
  'ORGANIZER:mailto:organizer@example.com',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:attendee@example.com',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:attendee2@example.com',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');

const REQUEST_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Forward Email//CalDAV//EN',
  'METHOD:REQUEST',
  'BEGIN:VEVENT',
  'UID:request-event-uid',
  'DTSTAMP:20250201T100000Z',
  'DTSTART:20250201T100000Z',
  'DTEND:20250201T110000Z',
  'SUMMARY:Requested Event',
  'SEQUENCE:2',
  'ORGANIZER:mailto:organizer@example.com',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:attendee@example.com',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');

const CANCEL_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Forward Email//CalDAV//EN',
  'METHOD:CANCEL',
  'BEGIN:VEVENT',
  'UID:cancel-event-uid',
  'DTSTAMP:20250201T100000Z',
  'DTSTART:20250201T100000Z',
  'STATUS:CANCELLED',
  'ORGANIZER:mailto:organizer@example.com',
  'ATTENDEE:mailto:attendee@example.com',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');

const RECURRING_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Forward Email//CalDAV//EN',
  'BEGIN:VEVENT',
  'UID:recurring-event-uid',
  'DTSTART:20250101T100000Z',
  'DTEND:20250101T110000Z',
  'RRULE:FREQ=WEEKLY;COUNT=10',
  'SUMMARY:Weekly Meeting',
  'ORGANIZER:mailto:organizer@example.com',
  'ATTENDEE;PARTSTAT=ACCEPTED:mailto:attendee@example.com',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');

// a stored copy of request-event-uid (as an attendee has it)
const PREVIOUS_REQUEST_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'BEGIN:VEVENT',
  'UID:request-event-uid',
  'DTSTAMP:20250101T100000Z',
  'DTSTART:20250101T100000Z',
  'ORGANIZER:mailto:organizer@example.com',
  'SUMMARY:Previous',
  'SEQUENCE:0',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');

const ADD_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Forward Email//CalDAV//EN',
  'METHOD:ADD',
  'BEGIN:VEVENT',
  'UID:recurring-event-uid',
  'ORGANIZER:mailto:organizer@example.com',
  'RECURRENCE-ID:20250108T100000Z',
  'DTSTART:20250108T140000Z',
  'DTEND:20250108T150000Z',
  'SUMMARY:Rescheduled Instance',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');

const CANCEL_INSTANCE_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Forward Email//CalDAV//EN',
  'METHOD:CANCEL',
  'BEGIN:VEVENT',
  'UID:recurring-event-uid',
  'RECURRENCE-ID:20250115T100000Z',
  'DTSTAMP:20250201T100000Z',
  'STATUS:CANCELLED',
  'ORGANIZER:mailto:organizer@example.com',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');

// ─── Test Setup ──────────────────────────────────────────────────────────────

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupFactories);

// Stub CalendarEvents and Calendars before each test, restore after
test.beforeEach((t) => {
  t.context.sandbox = sinon.createSandbox();

  // Default calendar (matches ensureDefaultCalendars in caldav-server.js)
  t.context.defaultCalendar = {
    _id: new mongoose.Types.ObjectId(),
    calendarId: 'default',
    name: 'DEFAULT_CALENDAR_NAME',
    has_vevent: true,
    synctoken: 1
  };

  // Track created/updated events
  t.context.createdEvents = [];
  t.context.updatedEvents = [];

  // Stub Calendars.find to return a default calendar
  t.context.sandbox
    .stub(Calendars, 'find')
    .resolves([t.context.defaultCalendar]);

  // Stub CalendarEvents.findOne for the fast path in findEventByUid
  // Returns null by default (no match by eventId)
  t.context.calendarEventsFindOne = t.context.sandbox
    .stub(CalendarEvents, 'findOne')
    .resolves(null);

  // Stub CalendarEvents.find for the slow path in findEventByUid
  // Returns empty by default (no existing events)
  t.context.calendarEventsFind = t.context.sandbox
    .stub(CalendarEvents, 'find')
    .resolves([]);

  // Stub CalendarEvents.findOneAndUpdate to track updates
  t.context.calendarEventsFindOneAndUpdate = t.context.sandbox
    .stub(CalendarEvents, 'findOneAndUpdate')
    .callsFake(async (_instance, _session, filter, update) => {
      t.context.updatedEvents.push({ filter, update });
      return { ...filter, ...update.$set };
    });

  // Stub CalendarEvents.create to track creations
  // NOTE: create() uses mongoose's default signature (single doc object)
  // where instance and session are properties of the doc
  t.context.calendarEventsCreate = t.context.sandbox
    .stub(CalendarEvents, 'create')
    .callsFake(async (doc) => {
      const created = { _id: new mongoose.Types.ObjectId(), ...doc };
      t.context.createdEvents.push(created);
      return created;
    });

  // Stub Calendars.findByIdAndUpdate for synctoken bumping
  t.context.calendarsFindByIdAndUpdate = t.context.sandbox
    .stub(Calendars, 'findByIdAndUpdate')
    .resolves({});
});

test.afterEach.always((t) => {
  t.context.sandbox.restore();
});

// ─── Mock instance and ctx ───────────────────────────────────────────────────

function createMockCtx(userEmail = 'organizer@example.com') {
  return {
    state: {
      user: {
        username: userEmail,
        alias_name: userEmail.split('@')[0],
        domain_name: userEmail.split('@')[1]
      },
      session: {
        db: { wsp: true } // Minimal session mock
      }
    },
    logger: {
      debug() {},
      info() {},
      warn() {},
      error() {}
    }
  };
}

const mockInstance = { wsp: true };

// ─── Helper to seed a CalendarInvites record ─────────────────────────────────

async function seedInvite(overrides = {}) {
  const defaults = {
    eventUid: `test-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2)}@example.com`,
    organizerEmail: 'organizer@example.com',
    attendeeEmail: 'attendee@example.com',
    response: 'ACCEPTED',
    method: 'REPLY',
    source: 'imip',
    processed: false,
    processAttempts: 0,
    // (as for a message from the event's organizer, see process-imip-reply.js)
    organizerVerified: true
  };

  return CalendarInvites.create({ ...defaults, ...overrides });
}

// ─── REPLY Processing ──────────────────────────────────────────────────────

test('REPLY - updates attendee PARTSTAT in organizer event', async (t) => {
  // Seed a REPLY invite
  const invite = await seedInvite({
    eventUid: 'test-event-uid-123',
    attendeeEmail: 'attendee@example.com',
    response: 'ACCEPTED',
    method: 'REPLY'
  });

  // Stub CalendarEvents.find to return an existing event
  t.context.calendarEventsFind.resolves([
    {
      _id: new mongoose.Types.ObjectId(),
      eventId: 'test-event-uid-123',
      calendar: t.context.defaultCalendar._id,
      ical: ORGANIZER_EVENT_ICS,
      deleted_at: null
    }
  ]);

  const ctx = createMockCtx();
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);
  t.is(results.failed, 0);

  // Verify CalendarEvents.findOneAndUpdate was called with updated iCal
  t.is(t.context.updatedEvents.length, 1);
  const updatedIcal = t.context.updatedEvents[0].update.$set.ical;
  t.truthy(updatedIcal);
  t.true(updatedIcal.includes('ACCEPTED'));

  // Verify the invite was marked as processed in MongoDB
  const processedInvite = await CalendarInvites.findById(invite._id);
  t.true(processedInvite.processed);

  await CalendarInvites.deleteOne({ _id: invite._id });
});

test('REPLY - returns null when event not found', async (t) => {
  const invite = await seedInvite({
    eventUid: 'nonexistent-event@example.com',
    method: 'REPLY',
    response: 'ACCEPTED'
  });

  // CalendarEvents.find returns empty (no events)
  t.context.calendarEventsFind.resolves([]);

  const ctx = createMockCtx();
  const results = await processCalendarInvites(mockInstance, ctx);

  // Should still count as processed (marked with error)
  t.is(results.processed, 1);

  const processedInvite = await CalendarInvites.findById(invite._id);
  t.true(processedInvite.processed);
  t.truthy(processedInvite.processError);

  await CalendarInvites.deleteOne({ _id: invite._id });
});

test('REPLY - returns null when attendee not found in event', async (t) => {
  const invite = await seedInvite({
    eventUid: 'test-event-uid-123',
    attendeeEmail: 'unknown@example.com',
    method: 'REPLY',
    response: 'ACCEPTED'
  });

  t.context.calendarEventsFind.resolves([
    {
      _id: new mongoose.Types.ObjectId(),
      eventId: 'test-event-uid-123',
      calendar: t.context.defaultCalendar._id,
      ical: ORGANIZER_EVENT_ICS,
      deleted_at: null
    }
  ]);

  const ctx = createMockCtx();
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);

  const processedInvite = await CalendarInvites.findById(invite._id);
  t.true(processedInvite.processed);

  await CalendarInvites.deleteOne({ _id: invite._id });
});

test('REPLY - updates only the specified attendee in multi-attendee event', async (t) => {
  const invite = await seedInvite({
    eventUid: 'test-event-uid-123',
    attendeeEmail: 'attendee2@example.com',
    method: 'REPLY',
    response: 'DECLINED'
  });

  t.context.calendarEventsFind.resolves([
    {
      _id: new mongoose.Types.ObjectId(),
      eventId: 'test-event-uid-123',
      calendar: t.context.defaultCalendar._id,
      ical: ORGANIZER_EVENT_ICS,
      deleted_at: null
    }
  ]);

  const ctx = createMockCtx();
  await processCalendarInvites(mockInstance, ctx);

  t.is(t.context.updatedEvents.length, 1);
  const updatedIcal = t.context.updatedEvents[0].update.$set.ical;

  // Parse and verify only attendee2 was changed
  const comp = new ICAL.Component(ICAL.parse(updatedIcal));
  const vevent = comp.getFirstSubcomponent('vevent');
  const attendees = vevent.getAllProperties('attendee');

  for (const att of attendees) {
    const email = att
      .getFirstValue()
      .replace(/^mailto:/i, '')
      .toLowerCase();
    const partstat = att.getParameter('partstat');
    if (email === 'attendee2@example.com') {
      t.is(partstat, 'DECLINED');
    } else if (email === 'attendee@example.com') {
      t.is(partstat, 'NEEDS-ACTION');
    }
  }

  await CalendarInvites.deleteOne({ _id: invite._id });
});

// ─── REQUEST Processing ────────────────────────────────────────────────────

test('REQUEST - creates new event when not found', async (t) => {
  const invite = await seedInvite({
    eventUid: 'request-event-uid',
    organizerEmail: 'attendee@example.com',
    method: 'REQUEST',
    response: 'NEEDS-ACTION',
    rawIcs: REQUEST_ICS,
    sequence: 2
  });

  // No existing events
  t.context.calendarEventsFind.resolves([]);

  const ctx = createMockCtx('attendee@example.com');
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);
  t.is(t.context.createdEvents.length, 1);

  // Verify the created event has METHOD stripped
  const createdIcal = t.context.createdEvents[0].ical;
  t.truthy(createdIcal);
  t.false(createdIcal.includes('METHOD'));
  t.true(createdIcal.includes('request-event-uid'));

  const processedInvite = await CalendarInvites.findById(invite._id);
  t.true(processedInvite.processed);

  await CalendarInvites.deleteOne({ _id: invite._id });
});

test('REQUEST - updates existing event when found', async (t) => {
  const existingEventIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:request-event-uid',
    'ORGANIZER:mailto:organizer@example.com',
    'DTSTAMP:20250101T100000Z',
    'DTSTART:20250101T100000Z',
    'SUMMARY:Old Event',
    'SEQUENCE:1',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');

  const invite = await seedInvite({
    eventUid: 'request-event-uid',
    organizerEmail: 'attendee@example.com',
    method: 'REQUEST',
    response: 'NEEDS-ACTION',
    rawIcs: REQUEST_ICS,
    sequence: 2
  });

  t.context.calendarEventsFind.resolves([
    {
      _id: new mongoose.Types.ObjectId(),
      eventId: 'request-event-uid',
      calendar: t.context.defaultCalendar._id,
      ical: existingEventIcs,
      deleted_at: null
    }
  ]);

  const ctx = createMockCtx('attendee@example.com');
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);
  t.is(t.context.updatedEvents.length, 1);

  // Verify updated ICS has METHOD stripped
  const updatedIcal = t.context.updatedEvents[0].update.$set.ical;
  t.false(updatedIcal.includes('METHOD'));

  await CalendarInvites.deleteOne({ _id: invite._id });
});

test('REQUEST - skips stale update (lower sequence)', async (t) => {
  const existingEventIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:request-event-uid',
    'ORGANIZER:mailto:organizer@example.com',
    'DTSTAMP:20250101T100000Z',
    'DTSTART:20250101T100000Z',
    'SUMMARY:Current Event',
    'SEQUENCE:5',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');

  const invite = await seedInvite({
    eventUid: 'request-event-uid',
    organizerEmail: 'attendee@example.com',
    method: 'REQUEST',
    response: 'NEEDS-ACTION',
    rawIcs: REQUEST_ICS,
    sequence: 2 // Lower than existing sequence 5
  });

  t.context.calendarEventsFind.resolves([
    {
      _id: new mongoose.Types.ObjectId(),
      eventId: 'request-event-uid',
      calendar: t.context.defaultCalendar._id,
      ical: existingEventIcs,
      deleted_at: null
    }
  ]);

  const ctx = createMockCtx('attendee@example.com');
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);
  // No updates should have been made (stale)
  t.is(t.context.updatedEvents.length, 0);
  t.is(t.context.createdEvents.length, 0);

  await CalendarInvites.deleteOne({ _id: invite._id });
});

// ─── CANCEL Processing ─────────────────────────────────────────────────────

test('CANCEL - sets STATUS:CANCELLED on existing event', async (t) => {
  const invite = await seedInvite({
    eventUid: 'cancel-event-uid',
    organizerEmail: 'attendee@example.com',
    method: 'CANCEL',
    response: 'CANCELLED',
    rawIcs: CANCEL_ICS
  });

  const existingIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:cancel-event-uid',
    'ORGANIZER:mailto:organizer@example.com',
    'DTSTAMP:20250101T100000Z',
    'DTSTART:20250101T100000Z',
    'SUMMARY:Active Event',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');

  t.context.calendarEventsFind.resolves([
    {
      _id: new mongoose.Types.ObjectId(),
      eventId: 'cancel-event-uid',
      calendar: t.context.defaultCalendar._id,
      ical: existingIcs,
      deleted_at: null
    }
  ]);

  const ctx = createMockCtx('attendee@example.com');
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);
  t.is(t.context.updatedEvents.length, 1);

  const updatedIcal = t.context.updatedEvents[0].update.$set.ical;
  const comp = new ICAL.Component(ICAL.parse(updatedIcal));
  const vevent = comp.getFirstSubcomponent('vevent');
  t.is(vevent.getFirstPropertyValue('status'), 'CANCELLED');

  await CalendarInvites.deleteOne({ _id: invite._id });
});

test('CANCEL - handles already-deleted event gracefully', async (t) => {
  const invite = await seedInvite({
    eventUid: 'already-deleted@example.com',
    organizerEmail: 'attendee@example.com',
    method: 'CANCEL',
    response: 'CANCELLED'
  });

  // No events found
  t.context.calendarEventsFind.resolves([]);

  const ctx = createMockCtx('attendee@example.com');
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);

  const processedInvite = await CalendarInvites.findById(invite._id);
  t.true(processedInvite.processed);

  await CalendarInvites.deleteOne({ _id: invite._id });
});

test('CANCEL with RECURRENCE-ID - cancels single instance', async (t) => {
  const invite = await seedInvite({
    eventUid: 'recurring-event-uid',
    organizerEmail: 'attendee@example.com',
    method: 'CANCEL',
    response: 'CANCELLED',
    rawIcs: CANCEL_INSTANCE_ICS
  });

  t.context.calendarEventsFind.resolves([
    {
      _id: new mongoose.Types.ObjectId(),
      eventId: 'recurring-event-uid',
      calendar: t.context.defaultCalendar._id,
      ical: RECURRING_ICS,
      deleted_at: null
    }
  ]);

  const ctx = createMockCtx('attendee@example.com');
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);
  t.is(t.context.updatedEvents.length, 1);

  // Should have added an EXDATE for the cancelled instance
  const updatedIcal = t.context.updatedEvents[0].update.$set.ical;
  t.true(updatedIcal.includes('EXDATE'));

  await CalendarInvites.deleteOne({ _id: invite._id });
});

// ─── ADD Processing ────────────────────────────────────────────────────────

test('ADD - merges recurrence override into existing event', async (t) => {
  const invite = await seedInvite({
    eventUid: 'recurring-event-uid',
    organizerEmail: 'attendee@example.com',
    method: 'ADD',
    response: 'NEEDS-ACTION',
    rawIcs: ADD_ICS
  });

  t.context.calendarEventsFind.resolves([
    {
      _id: new mongoose.Types.ObjectId(),
      eventId: 'recurring-event-uid',
      calendar: t.context.defaultCalendar._id,
      ical: RECURRING_ICS,
      deleted_at: null
    }
  ]);

  const ctx = createMockCtx('attendee@example.com');
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);
  t.is(t.context.updatedEvents.length, 1);

  // Verify the override was merged
  const updatedIcal = t.context.updatedEvents[0].update.$set.ical;
  const comp = new ICAL.Component(ICAL.parse(updatedIcal));
  const vevents = comp.getAllSubcomponents('vevent');
  t.true(vevents.length >= 2); // Original + override

  await CalendarInvites.deleteOne({ _id: invite._id });
});

test('ADD - falls back to REQUEST when event not found', async (t) => {
  const invite = await seedInvite({
    eventUid: 'nonexistent-recurring@example.com',
    organizerEmail: 'attendee@example.com',
    method: 'ADD',
    response: 'NEEDS-ACTION',
    rawIcs: ADD_ICS
  });

  // No existing events
  t.context.calendarEventsFind.resolves([]);

  const ctx = createMockCtx('attendee@example.com');
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);
  // Should have created a new event (fallback to REQUEST behavior)
  t.is(t.context.createdEvents.length, 1);

  await CalendarInvites.deleteOne({ _id: invite._id });
});

// ─── REFRESH Processing ────────────────────────────────────────────────────

test('REFRESH - marks as processed when event found', async (t) => {
  const invite = await seedInvite({
    eventUid: 'test-event-uid-123',
    attendeeEmail: 'attendee@example.com',
    method: 'REFRESH',
    response: 'NEEDS-ACTION'
  });

  t.context.calendarEventsFind.resolves([
    {
      _id: new mongoose.Types.ObjectId(),
      eventId: 'test-event-uid-123',
      calendar: t.context.defaultCalendar._id,
      ical: ORGANIZER_EVENT_ICS,
      deleted_at: null
    }
  ]);

  const ctx = createMockCtx();
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);

  const processedInvite = await CalendarInvites.findById(invite._id);
  t.true(processedInvite.processed);

  await CalendarInvites.deleteOne({ _id: invite._id });
});

test('REFRESH - marks as processed with error when event not found', async (t) => {
  const invite = await seedInvite({
    eventUid: 'nonexistent@example.com',
    method: 'REFRESH',
    response: 'NEEDS-ACTION'
  });

  t.context.calendarEventsFind.resolves([]);

  const ctx = createMockCtx();
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);

  const processedInvite = await CalendarInvites.findById(invite._id);
  t.true(processedInvite.processed);

  await CalendarInvites.deleteOne({ _id: invite._id });
});

// ─── COUNTER Processing ────────────────────────────────────────────────────

test('COUNTER - marks as processed (logged for organizer review)', async (t) => {
  const invite = await seedInvite({
    eventUid: 'test-event-uid-123',
    attendeeEmail: 'attendee@example.com',
    method: 'COUNTER',
    response: 'NEEDS-ACTION'
  });

  const ctx = createMockCtx();
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);

  const processedInvite = await CalendarInvites.findById(invite._id);
  t.true(processedInvite.processed);

  await CalendarInvites.deleteOne({ _id: invite._id });
});

// ─── DECLINECOUNTER Processing ─────────────────────────────────────────────

test('DECLINECOUNTER - marks as processed', async (t) => {
  const invite = await seedInvite({
    eventUid: 'test-event-uid-123',
    organizerEmail: 'attendee@example.com',
    method: 'DECLINECOUNTER',
    response: 'NEEDS-ACTION'
  });

  const ctx = createMockCtx('attendee@example.com');
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);

  const processedInvite = await CalendarInvites.findById(invite._id);
  t.true(processedInvite.processed);

  await CalendarInvites.deleteOne({ _id: invite._id });
});

// ─── No Pending Invites ────────────────────────────────────────────────────

test('no pending invites - returns zero counts', async (t) => {
  const ctx = createMockCtx('nobody@example.com');
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 0);
  t.is(results.failed, 0);
  t.is(results.skipped, 0);
});

// ─── No User Emails ────────────────────────────────────────────────────────

test('no user emails in context - returns zero counts', async (t) => {
  const ctx = {
    state: {
      user: {},
      session: { db: { wsp: true } }
    },
    logger: {
      debug() {},
      info() {},
      warn() {},
      error() {}
    }
  };

  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 0);
  t.is(results.failed, 0);
  t.is(results.skipped, 0);
});

// ─── Error Handling ────────────────────────────────────────────────────────

test('processing error - increments processAttempts', async (t) => {
  const invite = await seedInvite({
    eventUid: 'error-event@example.com',
    method: 'REPLY',
    response: 'ACCEPTED'
  });

  // Make CalendarEvents.find throw an error
  t.context.calendarEventsFind.rejects(new Error('SQLite connection failed'));

  const ctx = createMockCtx();
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.failed, 1);

  const failedInvite = await CalendarInvites.findById(invite._id);
  t.false(failedInvite.processed);
  t.is(failedInvite.processAttempts, 1);
  t.truthy(failedInvite.processError);

  await CalendarInvites.deleteOne({ _id: invite._id });
});

test('invite exceeding max attempts is not picked up', async (t) => {
  const invite = await seedInvite({
    eventUid: 'max-attempts@example.com',
    method: 'REPLY',
    response: 'ACCEPTED',
    processAttempts: 3 // Already at max
  });

  const ctx = createMockCtx();
  const results = await processCalendarInvites(mockInstance, ctx);

  // Should not be picked up (processAttempts >= MAX_PROCESS_ATTEMPTS)
  t.is(results.processed, 0);
  t.is(results.failed, 0);

  await CalendarInvites.deleteOne({ _id: invite._id });
});

// ─── Batch Processing ──────────────────────────────────────────────────────

test('processes multiple invites in a single batch', async (t) => {
  const invite1 = await seedInvite({
    eventUid: 'batch-1@example.com',
    method: 'COUNTER',
    response: 'NEEDS-ACTION'
  });

  const invite2 = await seedInvite({
    eventUid: 'batch-2@example.com',
    method: 'DECLINECOUNTER',
    response: 'NEEDS-ACTION'
  });

  const ctx = createMockCtx();
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 2);

  const p1 = await CalendarInvites.findById(invite1._id);
  const p2 = await CalendarInvites.findById(invite2._id);
  t.true(p1.processed);
  t.true(p2.processed);

  await CalendarInvites.deleteMany({
    _id: { $in: [invite1._id, invite2._id] }
  });
});

// ─── UID Matching with .ics Suffix ─────────────────────────────────────────

test('REPLY - matches event UID with .ics suffix variant', async (t) => {
  // Invite has UID without .ics, but event in calendar has UID without .ics too
  // This tests the getUidVariants logic inside findEventByUid
  const invite = await seedInvite({
    eventUid: 'test-event-uid-123.ics',
    attendeeEmail: 'attendee@example.com',
    method: 'REPLY',
    response: 'ACCEPTED'
  });

  t.context.calendarEventsFind.resolves([
    {
      _id: new mongoose.Types.ObjectId(),
      eventId: 'test-event-uid-123.ics',
      calendar: t.context.defaultCalendar._id,
      ical: ORGANIZER_EVENT_ICS, // UID is test-event-uid-123 (no .ics)
      deleted_at: null
    }
  ]);

  const ctx = createMockCtx();
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);
  t.is(t.context.updatedEvents.length, 1);

  await CalendarInvites.deleteOne({ _id: invite._id });
});

// ─── REQUEST without rawIcs ────────────────────────────────────────────────

test('REQUEST without rawIcs - marks as processed with error', async (t) => {
  const invite = await seedInvite({
    eventUid: 'no-raw-ics@example.com',
    organizerEmail: 'attendee@example.com',
    method: 'REQUEST',
    response: 'NEEDS-ACTION'
    // No rawIcs
  });

  const ctx = createMockCtx('attendee@example.com');
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);

  const processedInvite = await CalendarInvites.findById(invite._id);
  t.true(processedInvite.processed);

  await CalendarInvites.deleteOne({ _id: invite._id });
});

// ─── Already Processed Invites ─────────────────────────────────────────────

test('already processed invites are not picked up', async (t) => {
  const invite = await seedInvite({
    eventUid: 'already-processed@example.com',
    method: 'REPLY',
    response: 'ACCEPTED',
    processed: true
  });

  const ctx = createMockCtx();
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 0);

  await CalendarInvites.deleteOne({ _id: invite._id });
});

// ─── Deleted Events Filtered Out ───────────────────────────────────────────

test('REPLY - skips deleted events (deleted_at set)', async (t) => {
  const invite = await seedInvite({
    eventUid: 'test-event-uid-123',
    attendeeEmail: 'attendee@example.com',
    method: 'REPLY',
    response: 'ACCEPTED'
  });

  // Return event with deleted_at set
  t.context.calendarEventsFind.resolves([
    {
      _id: new mongoose.Types.ObjectId(),
      eventId: 'test-event-uid-123',
      calendar: t.context.defaultCalendar._id,
      ical: ORGANIZER_EVENT_ICS,
      deleted_at: new Date() // Deleted!
    }
  ]);

  const ctx = createMockCtx();
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);
  // Event was not found (deleted), so no update
  t.is(t.context.updatedEvents.length, 0);

  await CalendarInvites.deleteOne({ _id: invite._id });
});

// ─── Sequential RSVP Processing (stateful stubs) ───────────────────────────

test('REPLY - sequential RSVPs preserve previous attendee updates', async (t) => {
  // This test simulates the real-world scenario where:
  // 1. Alice RSVPs ACCEPTED → processCalendarInvites updates Alice in SQLite
  // 2. Bob RSVPs DECLINED → processCalendarInvites reads updated event (Alice=ACCEPTED)
  //    and updates Bob to DECLINED
  // Both PARTSTAT changes should be preserved.

  const eventId = new mongoose.Types.ObjectId();
  const MULTI_ATTENDEE_ICS = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Forward Email//CalDAV//EN',
    'BEGIN:VEVENT',
    'UID:sequential-rsvp-test@example.com',
    'DTSTAMP:20260214T100000Z',
    'DTSTART:20260301T100000Z',
    'DTEND:20260301T110000Z',
    'SUMMARY:Team Meeting',
    'SEQUENCE:0',
    'ORGANIZER:mailto:organizer@example.com',
    'ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.com',
    'ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:bob@example.com',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');

  // Use a mutable variable to simulate SQLite state
  let currentIcs = MULTI_ATTENDEE_ICS;

  // Override stubs to maintain state across calls
  t.context.sandbox.restore(); // Clear default stubs
  t.context.sandbox = sinon.createSandbox();

  t.context.sandbox
    .stub(Calendars, 'find')
    .resolves([t.context.defaultCalendar]);

  // findOne (fast path) returns null to force slow path
  t.context.sandbox.stub(CalendarEvents, 'findOne').resolves(null);

  // find (slow path) returns the current state of the event
  t.context.sandbox.stub(CalendarEvents, 'find').callsFake(async () => [
    {
      _id: eventId,
      eventId: 'sequential-rsvp-test@example.com',
      calendar: t.context.defaultCalendar._id,
      ical: currentIcs,
      deleted_at: null
    }
  ]);

  // findOneAndUpdate persists the updated ICS to our mutable variable
  t.context.sandbox
    .stub(CalendarEvents, 'findOneAndUpdate')
    .callsFake(async (_instance, _session, _filter, update) => {
      if (update.$set && update.$set.ical) {
        currentIcs = update.$set.ical;
      }

      return { _id: eventId, ...update.$set };
    });

  t.context.sandbox.stub(Calendars, 'findByIdAndUpdate').resolves({});
  t.context.sandbox
    .stub(Calendars, 'findById')
    .resolves(t.context.defaultCalendar);

  const ctx = createMockCtx();

  // Step 1: Alice RSVPs ACCEPTED
  const aliceInvite = await seedInvite({
    eventUid: 'sequential-rsvp-test@example.com',
    attendeeEmail: 'alice@example.com',
    response: 'ACCEPTED',
    method: 'REPLY'
  });

  await processCalendarInvites(mockInstance, ctx);

  // Verify Alice's PARTSTAT was updated
  {
    const comp = new ICAL.Component(ICAL.parse(currentIcs));
    const vevent = comp.getFirstSubcomponent('vevent');
    const attendees = vevent.getAllProperties('attendee');
    for (const att of attendees) {
      const email = att
        .getFirstValue()
        .replace(/^mailto:/i, '')
        .toLowerCase();
      if (email === 'alice@example.com') {
        t.is(
          att.getParameter('partstat'),
          'ACCEPTED',
          'Alice should be ACCEPTED after step 1'
        );
      } else if (email === 'bob@example.com') {
        t.is(
          att.getParameter('partstat'),
          'NEEDS-ACTION',
          'Bob should still be NEEDS-ACTION after step 1'
        );
      }
    }
  }

  // Step 2: Bob RSVPs DECLINED
  const bobInvite = await seedInvite({
    eventUid: 'sequential-rsvp-test@example.com',
    attendeeEmail: 'bob@example.com',
    response: 'DECLINED',
    method: 'REPLY'
  });

  await processCalendarInvites(mockInstance, ctx);

  // Verify BOTH attendees have correct PARTSTAT
  {
    const comp = new ICAL.Component(ICAL.parse(currentIcs));
    const vevent = comp.getFirstSubcomponent('vevent');
    const attendees = vevent.getAllProperties('attendee');
    for (const att of attendees) {
      const email = att
        .getFirstValue()
        .replace(/^mailto:/i, '')
        .toLowerCase();
      if (email === 'alice@example.com') {
        t.is(
          att.getParameter('partstat'),
          'ACCEPTED',
          'Alice should still be ACCEPTED after step 2'
        );
      } else if (email === 'bob@example.com') {
        t.is(
          att.getParameter('partstat'),
          'DECLINED',
          'Bob should be DECLINED after step 2'
        );
      }
    }
  }

  // Cleanup
  await CalendarInvites.deleteOne({ _id: aliceInvite._id });
  await CalendarInvites.deleteOne({ _id: bobInvite._id });
});

// ─── REQUEST Find-Before-Write Dedup ──────────────────────────────────────

test('REQUEST - resurrects soft-deleted event instead of creating duplicate', async (t) => {
  const softDeletedEventId = new mongoose.Types.ObjectId();

  const invite = await seedInvite({
    eventUid: 'request-event-uid',
    organizerEmail: 'attendee@example.com',
    method: 'REQUEST',
    response: 'NEEDS-ACTION',
    rawIcs: REQUEST_ICS,
    sequence: 2
  });

  // findEventByUid fast path uses { eventId: { $in: variants }, calendar }
  // processRequest find-before-write uses { eventId: 'request-event-uid.ics', calendar }
  // We differentiate by checking if the query uses $in (findEventByUid) vs exact match
  t.context.calendarEventsFind.restore();
  t.context.calendarEventsFind = t.context.sandbox
    .stub(CalendarEvents, 'find')
    .callsFake(async (_instance, _session, query) => {
      // findEventByUid uses $in on eventId
      if (query && query.eventId && query.eventId.$in) {
        return []; // Fast path: no match
      }

      // processRequest find-before-write uses exact eventId match
      if (query && query.eventId && typeof query.eventId === 'string') {
        return [
          {
            _id: softDeletedEventId,
            eventId: 'request-event-uid.ics',
            calendar: t.context.defaultCalendar._id,
            ical: PREVIOUS_REQUEST_ICS,
            updated_at: new Date('2025-01-28T10:00:00Z'),
            deleted_at: new Date('2025-01-29T00:00:00Z')
          }
        ];
      }

      // Slow path fallback
      return [];
    });

  const ctx = createMockCtx('attendee@example.com');
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);
  // Should have updated (resurrected) the existing event, NOT created a new one
  t.is(t.context.createdEvents.length, 0, 'Should not create a new event');
  t.is(
    t.context.updatedEvents.length,
    1,
    'Should update (resurrect) the existing event'
  );

  // Verify the update includes deleted_at: null (resurrection)
  const updatePayload = t.context.updatedEvents[0].update.$set;
  t.is(updatePayload.deleted_at, null, 'Should clear deleted_at to resurrect');
  t.truthy(updatePayload.ical, 'Should update ical');
  t.false(
    updatePayload.ical.includes('METHOD'),
    'Should strip METHOD from stored ICS'
  );

  const processedInvite = await CalendarInvites.findById(invite._id);
  t.true(processedInvite.processed);

  await CalendarInvites.deleteOne({ _id: invite._id });
});

test('REQUEST - deduplicates multiple existing events and updates keeper', async (t) => {
  const keeperId = new mongoose.Types.ObjectId();
  const dupId = new mongoose.Types.ObjectId();

  const invite = await seedInvite({
    eventUid: 'request-event-uid',
    organizerEmail: 'attendee@example.com',
    method: 'REQUEST',
    response: 'NEEDS-ACTION',
    rawIcs: REQUEST_ICS,
    sequence: 2
  });

  // Use callsFake to differentiate between findEventByUid and processRequest calls
  t.context.calendarEventsFind.restore();
  t.context.calendarEventsFind = t.context.sandbox
    .stub(CalendarEvents, 'find')
    .callsFake(async (_instance, _session, query) => {
      // findEventByUid uses $in on eventId
      if (query && query.eventId && query.eventId.$in) {
        return []; // Fast path: no match
      }

      // processRequest find-before-write uses exact eventId match
      if (query && query.eventId && typeof query.eventId === 'string') {
        return [
          {
            _id: dupId,
            eventId: 'request-event-uid.ics',
            calendar: t.context.defaultCalendar._id,
            ical: PREVIOUS_REQUEST_ICS,
            updated_at: new Date('2025-01-28T10:00:00Z'),
            deleted_at: null
          },
          {
            _id: keeperId,
            eventId: 'request-event-uid.ics',
            calendar: t.context.defaultCalendar._id,
            ical: PREVIOUS_REQUEST_ICS,
            updated_at: new Date('2025-01-30T10:00:00Z'),
            deleted_at: null
          }
        ];
      }

      // Slow path fallback
      return [];
    });

  const ctx = createMockCtx('attendee@example.com');
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);
  t.is(t.context.createdEvents.length, 0, 'Should not create a new event');
  // Should have 2 updates: one for the keeper (update ical) and one for the dup (soft-delete)
  t.is(
    t.context.updatedEvents.length,
    2,
    'Should update keeper and soft-delete duplicate'
  );

  // One update should be the keeper (with new ical + deleted_at: null)
  const keeperUpdate = t.context.updatedEvents.find(
    (u) => u.filter._id.toString() === keeperId.toString()
  );
  t.truthy(keeperUpdate, 'Should update the keeper');
  t.is(
    keeperUpdate.update.$set.deleted_at,
    null,
    'Keeper should be resurrected'
  );

  // One update should be the duplicate (soft-deleted)
  const dupUpdate = t.context.updatedEvents.find(
    (u) => u.filter._id.toString() === dupId.toString()
  );
  t.truthy(dupUpdate, 'Should soft-delete the duplicate');
  t.truthy(
    dupUpdate.update.$set.deleted_at,
    'Duplicate should have deleted_at set'
  );

  await CalendarInvites.deleteOne({ _id: invite._id });
});

test('REQUEST - updates existing event and resurrects if soft-deleted', async (t) => {
  const existingId = new mongoose.Types.ObjectId();

  const existingEventIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:request-event-uid',
    'ORGANIZER:mailto:organizer@example.com',
    'DTSTAMP:20250101T100000Z',
    'DTSTART:20250101T100000Z',
    'SUMMARY:Old Event',
    'SEQUENCE:1',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');

  const invite = await seedInvite({
    eventUid: 'request-event-uid',
    organizerEmail: 'attendee@example.com',
    method: 'REQUEST',
    response: 'NEEDS-ACTION',
    rawIcs: REQUEST_ICS,
    sequence: 2
  });

  // findEventByUid returns the soft-deleted event (fast path now includes soft-deleted)
  t.context.calendarEventsFind.resolves([
    {
      _id: existingId,
      eventId: 'request-event-uid',
      calendar: t.context.defaultCalendar._id,
      ical: existingEventIcs,
      deleted_at: new Date('2025-01-30T00:00:00Z')
    }
  ]);

  const ctx = createMockCtx('attendee@example.com');
  const results = await processCalendarInvites(mockInstance, ctx);

  t.is(results.processed, 1);
  t.is(t.context.updatedEvents.length, 1);

  // Verify resurrection: deleted_at should be cleared
  const updatePayload = t.context.updatedEvents[0].update.$set;
  t.is(updatePayload.deleted_at, null, 'Should clear deleted_at to resurrect');
  t.truthy(updatePayload.ical, 'Should update ical');

  await CalendarInvites.deleteOne({ _id: invite._id });
});

// ─── Occurrences of a recurring event ────────────────────────────────────────

const NEW_YORK = [
  'BEGIN:VTIMEZONE',
  'TZID:America/New_York',
  'BEGIN:STANDARD',
  'DTSTART:20241103T020000',
  'TZOFFSETFROM:-0400',
  'TZOFFSETTO:-0500',
  'TZNAME:EST',
  'END:STANDARD',
  'END:VTIMEZONE'
];

// a calendar with an event per list of extra lines (all of the same series)
function makeSeriesIcs(vevents, { method, timezone = NEW_YORK } = {}) {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Example//EN',
    ...(method ? [`METHOD:${method}`] : []),
    ...timezone,
    ...vevents.flatMap((lines) => [
      'BEGIN:VEVENT',
      'UID:recurring-event-uid',
      'DTSTAMP:20250101T000000Z',
      'ORGANIZER:mailto:organizer@example.com',
      ...lines,
      'END:VEVENT'
    ]),
    'END:VCALENDAR'
  ].join('\r\n');
}

const NEW_YORK_MASTER = [
  'DTSTART;TZID=America/New_York:20250101T100000',
  'DTEND;TZID=America/New_York:20250101T110000',
  'RRULE:FREQ=WEEKLY;COUNT=5',
  'SEQUENCE:1',
  'SUMMARY:Weekly',
  'ATTENDEE;PARTSTAT=ACCEPTED:mailto:attendee@example.com',
  'ATTENDEE;PARTSTAT=ACCEPTED:mailto:attendee2@example.com'
];

// process one invite against a stored event and return what is then stored
async function processAgainst(t, ical, invite, props = {}) {
  await seedInvite({ eventUid: 'recurring-event-uid', ...invite });
  t.context.calendarEventsFind.resolves([
    {
      _id: new mongoose.Types.ObjectId(),
      eventId: 'recurring-event-uid',
      calendar: t.context.defaultCalendar._id,
      ical,
      deleted_at: null,
      ...props
    }
  ]);
  const username = invite.organizerEmail || 'organizer@example.com';
  const ctx = createMockCtx(username);
  ctx.state.user.alias_id = new mongoose.Types.ObjectId().toString();
  ctx.logger.fatal = () => {};
  const publishBuffer = sinon.stub().resolves();
  const results = await processCalendarInvites(
    { wsp: true, client: { publishBuffer, set: async () => null } },
    ctx
  );
  t.is(results.processed, 1);
  await CalendarInvites.deleteMany({ eventUid: 'recurring-event-uid' });
  t.context.published = publishBuffer.args.map((args) => String(args[1]));
  return t.context.updatedEvents.at(-1)?.update.$set.ical;
}

function getOccurrences(ical) {
  const comp = new ICAL.Component(ICAL.parse(ical));
  const master = comp
    .getAllSubcomponents('vevent')
    .find((v) => !v.hasProperty('recurrence-id'));
  const iterator = new ICAL.Event(master).iterator();
  const starts = [];
  let next;
  while ((next = iterator.next())) starts.push(next.toString().slice(0, 10));
  return starts;
}

function getPartstats(ical, email) {
  const comp = new ICAL.Component(ICAL.parse(ical));
  return Object.fromEntries(
    comp.getAllSubcomponents('vevent').map((v) => [
      v.getFirstPropertyValue('recurrence-id')?.toString() || 'series',
      v
        .getAllProperties('attendee')
        .find((a) => a.getFirstValue() === `mailto:${email}`)
        .getParameter('partstat')
    ])
  );
}

test.serial(
  'REQUEST for one occurrence is merged into the series',
  async (t) => {
    const override = [
      'RECURRENCE-ID;TZID=America/New_York:20250115T100000',
      'DTSTART;TZID=America/New_York:20250115T140000',
      'DTEND;TZID=America/New_York:20250115T150000',
      'SEQUENCE:1',
      'SUMMARY:Moved'
    ];
    const invite = {
      method: 'REQUEST',
      response: 'NEEDS-ACTION',
      organizerEmail: 'attendee@example.com',
      sequence: 1,
      rawIcs: makeSeriesIcs([override], { method: 'REQUEST' })
    };
    const stored = await processAgainst(
      t,
      makeSeriesIcs([NEW_YORK_MASTER]),
      invite
    );
    t.true(stored.includes('RRULE:FREQ=WEEKLY;COUNT=5'));
    t.true(stored.includes('SUMMARY:Weekly'));
    t.true(stored.includes('SUMMARY:Moved'));
    t.false(stored.includes('METHOD'));
    t.is(stored.match(/BEGIN:VTIMEZONE/g).length, 1);

    // the same occurrence again, named in UTC, replaces its override
    const again = await processAgainst(t, stored, {
      ...invite,
      sequence: 2,
      rawIcs: makeSeriesIcs(
        [
          [
            'RECURRENCE-ID:20250115T150000Z',
            'DTSTART:20250115T200000Z',
            'SEQUENCE:2',
            'SUMMARY:Moved again'
          ]
        ],
        { method: 'REQUEST', timezone: [] }
      )
    });
    t.is(again.match(/BEGIN:VEVENT/g).length, 2);
    t.true(again.includes('SUMMARY:Moved again'));

    // the time zone of the occurrence is kept with it
    const zoned = await processAgainst(t, RECURRING_ICS, invite);
    t.true(zoned.includes('RRULE'));
    t.true(zoned.includes('BEGIN:VTIMEZONE'));

    // a series that the user deleted is not brought back
    const deleted = await processAgainst(
      t,
      makeSeriesIcs([NEW_YORK_MASTER]),
      invite,
      { deleted_at: new Date() }
    );
    t.false(deleted.includes('RRULE'));
  }
);

test.serial(
  'CANCEL of occurrences in a time zone removes them from the series',
  async (t) => {
    const stored = await processAgainst(t, makeSeriesIcs([NEW_YORK_MASTER]), {
      method: 'CANCEL',
      response: 'CANCELLED',
      organizerEmail: 'attendee@example.com',
      rawIcs: makeSeriesIcs(
        [
          ['RECURRENCE-ID;TZID=America/New_York:20250108T100000'],
          ['RECURRENCE-ID;TZID=America/New_York:20250122T100000']
        ],
        { method: 'CANCEL' }
      )
    });
    t.true(stored.includes('EXDATE;TZID=America/New_York:20250108T100000'));
    t.deepEqual(getOccurrences(stored), [
      '2025-01-01',
      '2025-01-15',
      '2025-01-29'
    ]);
    // (the notification has the event as it is now)
    t.true(t.context.published.some((data) => data.includes('EXDATE')));
  }
);

test.serial('CANCEL of an all-day occurrence writes a date', async (t) => {
  const stored = await processAgainst(
    t,
    makeSeriesIcs([
      ['DTSTART;VALUE=DATE:20250101', 'RRULE:FREQ=WEEKLY;COUNT=3']
    ]),
    {
      method: 'CANCEL',
      response: 'CANCELLED',
      organizerEmail: 'attendee@example.com',
      rawIcs: makeSeriesIcs([['RECURRENCE-ID;VALUE=DATE:20250108']], {
        method: 'CANCEL'
      })
    }
  );
  t.true(stored.includes('EXDATE;VALUE=DATE:20250108'));
  t.deepEqual(getOccurrences(stored), ['2025-01-01', '2025-01-15']);
});

test.serial(
  'CANCEL of a series cancels its changed occurrences and notifies with the new data',
  async (t) => {
    const stored = await processAgainst(
      t,
      makeSeriesIcs([
        [
          'RECURRENCE-ID;TZID=America/New_York:20250108T100000',
          'DTSTART;TZID=America/New_York:20250108T140000'
        ],
        NEW_YORK_MASTER
      ]),
      {
        method: 'CANCEL',
        response: 'CANCELLED',
        organizerEmail: 'attendee@example.com',
        rawIcs: makeSeriesIcs([[]], { method: 'CANCEL' })
      }
    );
    t.is(stored.match(/STATUS:CANCELLED/g).length, 2);
    t.true(
      t.context.published.some((data) => data.includes('STATUS:CANCELLED'))
    );
  }
);

test.serial('ADD notifies with the added occurrence', async (t) => {
  await processAgainst(t, RECURRING_ICS, {
    method: 'ADD',
    response: 'NEEDS-ACTION',
    organizerEmail: 'attendee@example.com',
    rawIcs: ADD_ICS
  });
  t.true(
    t.context.published.some((data) => data.includes('Rescheduled Instance'))
  );
});

test.serial(
  'REPLY for one occurrence leaves the rest of the series as it is',
  async (t) => {
    const reply = (rid) => ({
      method: 'REPLY',
      response: 'DECLINED',
      recurrenceId: rid,
      rawIcs: makeSeriesIcs(
        [[rid, 'ATTENDEE;PARTSTAT=DECLINED:mailto:attendee@example.com']],
        { method: 'REPLY', timezone: [] }
      )
    });

    // (without an override yet, and then with it, named in UTC)
    for (const rid of [
      'RECURRENCE-ID;TZID=America/New_York:20250115T100000',
      'RECURRENCE-ID:20250115T150000Z'
    ]) {
      const stored = await processAgainst(
        t,
        makeSeriesIcs([NEW_YORK_MASTER]),
        reply(rid)
      );
      t.deepEqual(getPartstats(stored, 'attendee@example.com'), {
        series: 'ACCEPTED',
        '2025-01-15T10:00:00': 'DECLINED'
      });
      t.deepEqual(getPartstats(stored, 'attendee2@example.com'), {
        series: 'ACCEPTED',
        '2025-01-15T10:00:00': 'ACCEPTED'
      });
      t.true(
        stored.includes('RECURRENCE-ID;TZID=America/New_York:20250115T100000')
      );
      t.true(stored.includes('DTSTART;TZID=America/New_York:20250115T100000'));
      t.true(stored.includes('DTEND;TZID=America/New_York:20250115T110000'));
      t.is(stored.match(/RRULE/g).length, 1);
      const again = await processAgainst(
        t,
        stored.replace('PARTSTAT=DECLINED', 'PARTSTAT=TENTATIVE'),
        reply(rid)
      );
      t.is(again.match(/BEGIN:VEVENT/g).length, 2);
      t.is(
        getPartstats(again, 'attendee@example.com')['2025-01-15T10:00:00'],
        'DECLINED'
      );
    }

    // (an occurrence that the series does not have is not added)
    t.context.updatedEvents = [];
    t.is(
      await processAgainst(
        t,
        makeSeriesIcs([NEW_YORK_MASTER]),
        reply('RECURRENCE-ID;TZID=America/New_York:20250116T100000')
      ),
      undefined
    );
  }
);

// (these never return on their own: without a bound the test run hangs here)
test.serial(
  'REPLY for an occurrence of a series that never repeats does not block',
  async (t) => {
    for (const rule of [
      'FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30',
      'FREQ=HOURLY;BYMONTH=2;BYMONTHDAY=30'
    ]) {
      const rid = 'RECURRENCE-ID;TZID=America/New_York:20250115T100000';
      const started = Date.now();
      const stored = await processAgainst(
        t,
        makeSeriesIcs([
          [
            'DTSTART;TZID=America/New_York:20250101T100000',
            `RRULE:${rule}`,
            'ATTENDEE;PARTSTAT=ACCEPTED:mailto:attendee@example.com'
          ]
        ]),
        {
          method: 'REPLY',
          response: 'DECLINED',
          recurrenceId: rid,
          rawIcs: makeSeriesIcs(
            [[rid, 'ATTENDEE;PARTSTAT=DECLINED:mailto:attendee@example.com']],
            { method: 'REPLY' }
          )
        }
      );
      t.is(stored, undefined);
      t.true(Date.now() - started < 5000);
    }
  }
);

test.serial(
  'REPLY for one occurrence finds it however the series repeats',
  async (t) => {
    const timezone = [
      'BEGIN:VTIMEZONE',
      'TZID:Eastern',
      'BEGIN:DAYLIGHT',
      'DTSTART:20070311T020000',
      'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU',
      'TZOFFSETFROM:-0500',
      'TZOFFSETTO:-0400',
      'END:DAYLIGHT',
      'BEGIN:STANDARD',
      'DTSTART:20071104T020000',
      'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU',
      'TZOFFSETFROM:-0400',
      'TZOFFSETTO:-0500',
      'END:STANDARD',
      'END:VTIMEZONE'
    ];
    const zoned = 'DTSTART;TZID=Eastern:20250101T220000';
    for (const [series, rid, found] of [
      // (22:00 in New York is the next day in UTC, by the time of the season)
      [[zoned, 'RRULE:FREQ=WEEKLY;BYDAY=WE'], ':20250703T020000Z', true],
      [[zoned, 'RRULE:FREQ=WEEKLY;BYDAY=WE'], ':20250703T030000Z', false],
      [
        [zoned, 'RRULE:FREQ=DAILY;UNTIL=20250109T030000Z'],
        ';TZID=Eastern:20250108T220000',
        true
      ],
      [
        [zoned, 'RRULE:FREQ=DAILY;UNTIL=20250109T025959Z'],
        ';TZID=Eastern:20250108T220000',
        false
      ],
      [
        [zoned, 'RRULE:FREQ=DAILY', 'EXDATE;TZID=Eastern:20250108T220000'],
        ';TZID=Eastern:20250108T220000',
        false
      ],
      [
        [zoned, 'RDATE;TZID=Eastern:20250211T090000'],
        ':20250211T140000Z',
        true
      ],
      [[zoned, 'RRULE:FREQ=MONTHLY;BYMONTHDAY=5'], ':20250102T030000Z', true],
      [
        ['DTSTART;VALUE=DATE:20250101', 'RRULE:FREQ=WEEKLY;COUNT=3'],
        ';VALUE=DATE:20250115',
        true
      ],
      [
        ['DTSTART;VALUE=DATE:20250101', 'RRULE:FREQ=WEEKLY;COUNT=3'],
        ';VALUE=DATE:20250122',
        false
      ],
      [
        ['DTSTART:20250101T100000', 'RRULE:FREQ=DAILY;INTERVAL=2'],
        ':20250105T100000',
        true
      ]
    ]) {
      t.context.updatedEvents = [];
      const stored = await processAgainst(
        t,
        makeSeriesIcs([[...series, 'ATTENDEE:mailto:attendee@example.com']], {
          timezone
        }),
        {
          method: 'REPLY',
          response: 'DECLINED',
          recurrenceId: rid,
          rawIcs: makeSeriesIcs(
            [
              [
                `RECURRENCE-ID${rid}`,
                'ATTENDEE;PARTSTAT=DECLINED:mailto:attendee@example.com'
              ]
            ],
            { method: 'REPLY', timezone }
          )
        }
      );
      t.is(Boolean(stored), found, `${series.join(' ')} ${rid}`);
      if (found) t.is(stored.match(/RECURRENCE-ID/g).length, 1);
    }
  }
);

test.serial(
  'an invite with a time zone that never changes does not block',
  async (t) => {
    const makeInvite = (rules) =>
      makeSeriesIcs([['DTSTART;TZID=Odd:20250701T100000']], {
        method: 'REQUEST',
        timezone: [
          'BEGIN:VTIMEZONE',
          'TZID:Odd',
          ...rules.flatMap((rule) => [
            'BEGIN:STANDARD',
            'DTSTART:19700101T000000',
            `RRULE:${rule}`,
            'TZOFFSETFROM:+0100',
            'TZOFFSETTO:+0200',
            'END:STANDARD'
          ]),
          'END:VTIMEZONE'
        ]
      });
    for (const rules of [
      ['FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30'],
      ['FREQ=SECONDLY'],
      ['FREQ=WEEKLY;INTERVAL=2000000000'],
      Array.from({ length: 200 }).fill('FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30')
    ]) {
      const ical = makeInvite(rules);
      const started = Date.now();
      const event = new CalendarEvents({
        eventId: 'odd',
        calendar: t.context.defaultCalendar._id,
        ical
      });
      await event.validate().catch(() => {});
      t.is(event.dtstart?.toISOString(), '2025-07-01T08:00:00.000Z');
      t.true(Date.now() - started < 5000);
      t.is(event.ical, ical);
    }
  }
);

// (all dates of a calendar, as a time-range query reads them)
function readDates(ical) {
  const comp = new ICAL.Component(ICAL.parse(ical));
  return comp
    .getAllSubcomponents('vevent')
    .map((vevent) => [
      vevent.getFirstPropertyValue('dtstart').toJSDate(),
      getEventEnd(vevent).toJSDate()
    ]);
}

function makeZone(tzid, observances) {
  return [
    'BEGIN:VTIMEZONE',
    ...(tzid ? [`TZID:${tzid}`] : []),
    ...observances.flatMap(([type, dtstart, rule, from, to]) => [
      `BEGIN:${type}`,
      `DTSTART:${dtstart}`,
      ...(rule ? [`RRULE:${rule}`] : []),
      `TZOFFSETFROM:${from}`,
      `TZOFFSETTO:${to}`,
      `END:${type}`
    ]),
    'END:VTIMEZONE'
  ];
}

const EASTERN_ZONE = makeZone('Eastern', [
  [
    'DAYLIGHT',
    '20070311T020000',
    'FREQ=YEARLY;BYMONTH=3;BYDAY=2SU',
    '-0500',
    '-0400'
  ],
  [
    'STANDARD',
    '20071104T020000',
    'FREQ=YEARLY;BYMONTH=11;BYDAY=1SU',
    '-0400',
    '-0500'
  ]
]);

test('the time zones of an event take a bounded time for all of its dates', (t) => {
  const many = (length, make) => Array.from({ length }, (_, i) => make(i));
  const zone = (length, rule, from = '+0100', to = '+0200') =>
    makeZone(
      'Odd',
      many(length, () => ['STANDARD', '20250101T000000', rule, from, to])
    );
  const events = (length, date) =>
    many(length, (i) => [`DTSTART;TZID=Odd:${date(i)}`]);

  for (const [name, timezone, masters] of [
    [
      'quick rules of a zone that never changes',
      zone(400, 'FREQ=YEARLY;UNTIL=20400101;BYDAY=MO;BYMONTHDAY=30;BYMONTH=2'),
      events(400, () => '20260701T100000')
    ],
    [
      'later years',
      zone(400, 'FREQ=DAILY;COUNT=2'),
      events(800, (i) => `${2040 + i * 6}0701T100000`)
    ],
    [
      'changes at one time',
      zone(500, 'FREQ=SECONDLY;COUNT=20', '+1400', '-1200'),
      events(800, () => '20241231T050000')
    ],
    [
      'a start that cannot be read',
      [
        ...zone(400, 'FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30').slice(0, -1),
        ...makeZone(null, [['STANDARD', '', null, '+0100', '+0200']]).slice(1)
      ],
      events(800, () => '20260701T100000')
    ],
    [
      'long durations',
      [],
      many(400, () => ['DTSTART:20260701T100000Z', 'DURATION:P99999999D'])
    ],
    [
      'a duration without end',
      [],
      [['DTSTART:20260701T100000Z', `DURATION:P${'9'.repeat(400)}D`]]
    ]
  ]) {
    const ical = makeSeriesIcs(masters, { timezone });
    const started = Date.now();
    t.is(readDates(ical).length, masters.length);
    const elapsed = Date.now() - started;
    t.true(elapsed < 3000, `${name} took ${elapsed}ms`);
  }
});

test('an ordinary time zone and duration give exact dates', (t) => {
  const starts = [];
  // (years apart, back and forth, and next to the changes)
  for (const [local, utc] of [
    ['20260701T100000', '2026-07-01T14:00:00.000Z'],
    ['20450115T100000', '2045-01-15T15:00:00.000Z'],
    ['20980701T100000', '2098-07-01T14:00:00.000Z'],
    ['20260308T015900', '2026-03-08T06:59:00.000Z'],
    ['20260308T030000', '2026-03-08T07:00:00.000Z'],
    ['20261101T005900', '2026-11-01T04:59:00.000Z'],
    ['20261101T020000', '2026-11-01T07:00:00.000Z'],
    ['20000101T100000', '2000-01-01T10:00:00.000Z']
  ])
    starts.push([[`DTSTART;TZID=Eastern:${local}`], utc]);
  t.deepEqual(
    readDates(
      makeSeriesIcs(
        starts.map(([lines]) => lines),
        { timezone: EASTERN_ZONE }
      )
    ).map(([start]) => start.toISOString()),
    starts.map(([, utc]) => utc)
  );

  for (const days of [1, 999, 1001, 36_524, 146_097, 400_000, -40_000]) {
    const [[start, end]] = readDates(
      makeSeriesIcs([
        [
          'DTSTART:20240229T233000Z',
          `DURATION:${days < 0 ? '-' : ''}P${Math.abs(days)}DT45M`
        ]
      ])
    );
    t.is(end - start, days * 86_400_000 + Math.sign(days) * 45 * 60_000);
  }
});

// (as Outlook writes them: both start in 1601)
const OUTLOOK_ZONE = [
  [
    'STANDARD',
    '16010101T020000',
    'FREQ=YEARLY;BYDAY=1SU;BYMONTH=11',
    '-0400',
    '-0500'
  ],
  [
    'DAYLIGHT',
    '16010101T020000',
    'FREQ=YEARLY;BYDAY=2SU;BYMONTH=3',
    '-0500',
    '-0400'
  ]
];

// (how many occurrences of rules ical.js looks for)
function countOccurrences(fn) {
  const { next } = ICAL.RecurIterator.prototype;
  let count = 0;
  ICAL.RecurIterator.prototype.next = function (...args) {
    count++;
    return next.apply(this, args);
  };

  try {
    fn();
  } finally {
    ICAL.RecurIterator.prototype.next = next;
  }

  return count;
}

test('Outlook time zones give exact dates with little work', (t) => {
  const read = (locals, zones = 1) =>
    readDates(
      makeSeriesIcs(
        locals.flatMap((local) =>
          Array.from({ length: zones }, (_, i) => [
            `DTSTART;TZID=Eastern ${i}:${local}`
          ])
        ),
        {
          timezone: Array.from({ length: zones }, (_, i) =>
            makeZone(`Eastern ${i}`, OUTLOOK_ZONE)
          ).flat()
        }
      )
    ).map(([start]) => start.toISOString());

  const count = countOccurrences(() => {
    t.deepEqual(read(['20270111T100000', '20270712T100000']), [
      '2027-01-11T15:00:00.000Z',
      '2027-07-12T14:00:00.000Z'
    ]);
  });
  t.true(count < 200, `${count} occurrences`);

  t.deepEqual(
    read([
      '19700101T100000',
      '19690712T100000',
      '19000712T100000',
      '20270111T100000'
    ]),
    [
      '1970-01-01T15:00:00.000Z',
      '1969-07-12T14:00:00.000Z',
      '1900-07-12T14:00:00.000Z',
      '2027-01-11T15:00:00.000Z'
    ]
  );

  // (many in one object)
  t.deepEqual(
    [...new Set(read(['20270111T100000', '20450712T100000'], 30))],
    ['2027-01-11T15:00:00.000Z', '2045-07-12T14:00:00.000Z']
  );
});

test('a time zone with endless rules always stops at the same point', (t) => {
  const endless = [
    'DAYLIGHT',
    '19700101T000000',
    'FREQ=SECONDLY',
    '+0100',
    '+0200'
  ];
  const standard = ['STANDARD', '19700101T000000', null, '+0200', '+0100'];
  const ical = makeSeriesIcs([['DTSTART;TZID=Odd:20260701T100000']], {
    timezone: makeZone('Odd', [standard, endless])
  });
  const counts = Array.from({ length: 3 }, () =>
    countOccurrences(() => {
      // (its standard offset)
      t.is(readDates(ical)[0][0].toISOString(), '2026-07-01T09:00:00.000Z');
    })
  );
  t.true(counts[0] > 1000);
  t.is(new Set(counts).size, 1);
});

test('a time zone that cannot be read does not fail the dates of a calendar', (t) => {
  const dates = readDates(
    makeSeriesIcs(
      [
        ['DTSTART;TZID=Odd:20260701T100000'],
        ['DTSTART;TZID=Eastern:20260701T100000'],
        ['DTSTART:20260701T100000Z']
      ],
      {
        timezone: [
          ...makeZone(null, []),
          ...makeZone('Odd', [
            [
              'STANDARD',
              '20250101T000000',
              'FREQ=DAILY;BYYEARDAY=1',
              '+0100',
              '+0200'
            ]
          ]),
          ...EASTERN_ZONE
        ]
      }
    )
  );
  t.deepEqual(
    dates.map(([start]) => start.toISOString()),
    [
      '2026-07-01T08:00:00.000Z',
      '2026-07-01T14:00:00.000Z',
      '2026-07-01T10:00:00.000Z'
    ]
  );
});
