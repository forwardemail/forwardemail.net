/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

/**
 * Tests of how helpers/send-calendar-email.js handles recurring events with
 * overrides (a VEVENT with a RECURRENCE-ID for one occurrence): the ones that
 * match between the old and the new event are compared, and not only the
 * master.  What is mailed is tested in invite-lifecycle.js.
 */

const test = require('ava');
const ICAL = require('ical.js');

// (makes the connection that the models are of)
const utils = require('../utils');
const {
  detectAttendeePartstatChange,
  findMatchingVevent,
  getAttendeeEmail,
  getRecurrenceId,
  resetPartstatsOnSignificantChange
} = require('#helpers/send-calendar-email');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);

// ─── Sample ICS Data ─────────────────────────────────────────────────────────

// Recurring event with master + one override (deviation)
const RECURRING_MASTER_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Forward Email//CalDAV//EN',
  'BEGIN:VEVENT',
  'UID:recurring-test-uid@example.com',
  'DTSTAMP:20250129T100000Z',
  'DTSTART:20250129T100000Z',
  'DTEND:20250129T110000Z',
  'RRULE:FREQ=DAILY;COUNT=5',
  'SUMMARY:Daily Standup',
  'ORGANIZER:mailto:organizer@example.com',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:attendee1@external.com',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:attendee2@external.com',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');

// Recurring event with master + override where attendee was removed from override
const RECURRING_WITH_REMOVED_ATTENDEE_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Forward Email//CalDAV//EN',
  'BEGIN:VEVENT',
  'UID:recurring-test-uid@example.com',
  'DTSTAMP:20250129T100000Z',
  'DTSTART:20250129T100000Z',
  'DTEND:20250129T110000Z',
  'RRULE:FREQ=DAILY;COUNT=5',
  'SUMMARY:Daily Standup',
  'ORGANIZER:mailto:organizer@example.com',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:attendee1@external.com',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:attendee2@external.com',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:recurring-test-uid@example.com',
  'RECURRENCE-ID:20250130T100000Z',
  'DTSTAMP:20250129T100000Z',
  'DTSTART:20250130T100000Z',
  'DTEND:20250130T110000Z',
  'SUMMARY:Daily Standup (modified)',
  'ORGANIZER:mailto:organizer@example.com',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:attendee1@external.com',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');

// Recurring event with master + override where attendee was added back
const RECURRING_WITH_ADDED_BACK_ATTENDEE_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Forward Email//CalDAV//EN',
  'BEGIN:VEVENT',
  'UID:recurring-test-uid@example.com',
  'DTSTAMP:20250129T100000Z',
  'DTSTART:20250129T100000Z',
  'DTEND:20250129T110000Z',
  'RRULE:FREQ=DAILY;COUNT=5',
  'SUMMARY:Daily Standup',
  'ORGANIZER:mailto:organizer@example.com',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:attendee1@external.com',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:attendee2@external.com',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:recurring-test-uid@example.com',
  'RECURRENCE-ID:20250130T100000Z',
  'DTSTAMP:20250129T100000Z',
  'DTSTART:20250130T100000Z',
  'DTEND:20250130T110000Z',
  'SUMMARY:Daily Standup (modified)',
  'ORGANIZER:mailto:organizer@example.com',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:attendee1@external.com',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:attendee2@external.com',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:attendee3@external.com',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');

// Override with attendee PARTSTAT changed (attendee-side)
const RECURRING_PARTSTAT_CHANGE_ON_OVERRIDE_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Forward Email//CalDAV//EN',
  'BEGIN:VEVENT',
  'UID:recurring-test-uid@example.com',
  'DTSTAMP:20250129T100000Z',
  'DTSTART:20250129T100000Z',
  'DTEND:20250129T110000Z',
  'RRULE:FREQ=DAILY;COUNT=5',
  'SUMMARY:Daily Standup',
  'ORGANIZER:mailto:organizer@example.com',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:attendee1@external.com',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:recurring-test-uid@example.com',
  'RECURRENCE-ID:20250130T100000Z',
  'DTSTAMP:20250129T100000Z',
  'DTSTART:20250130T100000Z',
  'DTEND:20250130T110000Z',
  'SUMMARY:Daily Standup (modified)',
  'ORGANIZER:mailto:organizer@example.com',
  'ATTENDEE;PARTSTAT=ACCEPTED:mailto:attendee1@external.com',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');

// Override with time change (organizer-side)
const RECURRING_TIME_CHANGE_ON_OVERRIDE_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Forward Email//CalDAV//EN',
  'BEGIN:VEVENT',
  'UID:recurring-test-uid@example.com',
  'DTSTAMP:20250129T100000Z',
  'DTSTART:20250129T100000Z',
  'DTEND:20250129T110000Z',
  'RRULE:FREQ=DAILY;COUNT=5',
  'SUMMARY:Daily Standup',
  'ORGANIZER:mailto:organizer@example.com',
  'ATTENDEE;PARTSTAT=ACCEPTED:mailto:attendee1@external.com',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:recurring-test-uid@example.com',
  'RECURRENCE-ID:20250130T100000Z',
  'DTSTAMP:20250129T100000Z',
  'DTSTART:20250130T140000Z',
  'DTEND:20250130T150000Z',
  'SUMMARY:Daily Standup (rescheduled)',
  'ORGANIZER:mailto:organizer@example.com',
  'ATTENDEE;PARTSTAT=ACCEPTED:mailto:attendee1@external.com',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');

// ─── Tests ──────────────────────────────────────────────────────────────────

const getVevents = (ics) =>
  new ICAL.Component(ICAL.parse(ics)).getAllSubcomponents('vevent');

const RECURRENCE_ID = '2025-01-30T10:00:00Z';

test('getRecurrenceId and getAttendeeEmail read the master and an override', (t) => {
  const [master, override] = getVevents(RECURRING_WITH_ADDED_BACK_ATTENDEE_ICS);
  t.is(getRecurrenceId(master), null);
  t.is(getRecurrenceId(override), RECURRENCE_ID);
  t.deepEqual(
    override.getAllProperties('attendee').map((a) => getAttendeeEmail(a)),
    [
      'attendee1@external.com',
      'attendee2@external.com',
      'attendee3@external.com'
    ]
  );

  const [byParameter] = getVevents(
    RECURRING_MASTER_ICS.replace(
      'NEEDS-ACTION:mailto:attendee1@external.com',
      'NEEDS-ACTION;EMAIL=Attendee1@external.com:urn:uuid:1'
    )
  );
  t.is(
    getAttendeeEmail(byParameter.getFirstProperty('attendee')),
    'attendee1@external.com'
  );
});

test('findMatchingVevent pairs the master and each override with its own', (t) => {
  const vevents = getVevents(RECURRING_WITH_REMOVED_ATTENDEE_ICS);
  t.is(findMatchingVevent(vevents, null), vevents[0]);
  t.is(findMatchingVevent(vevents, RECURRENCE_ID), vevents[1]);
  t.is(findMatchingVevent(vevents, '2025-01-31T10:00:00Z'), null);
});

test('a PARTSTAT changed on an override only is detected', (t) => {
  const oldIcs = RECURRING_PARTSTAT_CHANGE_ON_OVERRIDE_ICS.replace(
    'PARTSTAT=ACCEPTED',
    'PARTSTAT=NEEDS-ACTION'
  );
  const detect = (email, before = oldIcs) =>
    detectAttendeePartstatChange(
      RECURRING_PARTSTAT_CHANGE_ON_OVERRIDE_ICS,
      before,
      email
    ).changed;

  t.true(detect('attendee1@external.com'));
  t.false(detect('attendee2@external.com'));
  t.false(
    detect('attendee1@external.com', RECURRING_PARTSTAT_CHANGE_ON_OVERRIDE_ICS)
  );
});

test('a new time of an override resets the answers to that override only', (t) => {
  // (accepted for the series, and for the occurrence at its old time)
  const oldIcs = RECURRING_TIME_CHANGE_ON_OVERRIDE_ICS.replace(
    'DTSTART:20250130T140000Z',
    'DTSTART:20250130T100000Z'
  ).replace('DTEND:20250130T150000Z', 'DTEND:20250130T110000Z');

  const { updatedIcal, resetCount } = resetPartstatsOnSignificantChange(
    RECURRING_TIME_CHANGE_ON_OVERRIDE_ICS,
    oldIcs,
    'organizer@example.com'
  );
  t.is(resetCount, 1);
  const [master, override] = getVevents(updatedIcal);
  const getPartstat = (vevent) =>
    vevent.getFirstProperty('attendee').getParameter('partstat');
  t.is(getPartstat(master), 'ACCEPTED');
  t.is(getPartstat(override), 'NEEDS-ACTION');
  t.is(override.getFirstPropertyValue('sequence'), 1);

  t.is(
    resetPartstatsOnSignificantChange(oldIcs, oldIcs, 'organizer@example.com')
      .resetCount,
    0
  );
});
