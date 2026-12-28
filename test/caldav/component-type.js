/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

/**
 * Tests for getComponentType, which says whether a calendar notification is
 * about an event or a task
 */

const test = require('ava');

// (connects the models)
// eslint-disable-next-line import/no-unassigned-import
require('../utils');

const { getComponentType } = require('../../caldav-server');

// ─── Sample ICS Data ────────────────────────────────────────────────────────

const VEVENT_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Test//Test//EN',
  'BEGIN:VEVENT',
  'UID:event-001@example.com',
  'DTSTAMP:20260301T100000Z',
  'DTSTART:20260301T100000Z',
  'DTEND:20260301T110000Z',
  'SUMMARY:Team Meeting',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');

const VTODO_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Test//Test//EN',
  'BEGIN:VTODO',
  'UID:todo-001@example.com',
  'DTSTAMP:20260301T100000Z',
  'DUE:20260315T170000Z',
  'SUMMARY:Buy groceries',
  'STATUS:NEEDS-ACTION',
  'END:VTODO',
  'END:VCALENDAR'
].join('\r\n');

const MIXED_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Test//Test//EN',
  'BEGIN:VEVENT',
  'UID:mixed-event@example.com',
  'DTSTAMP:20260301T100000Z',
  'DTSTART:20260301T100000Z',
  'SUMMARY:Event in mixed calendar',
  'END:VEVENT',
  'BEGIN:VTODO',
  'UID:mixed-todo@example.com',
  'DTSTAMP:20260301T100000Z',
  'SUMMARY:Task in mixed calendar',
  'END:VTODO',
  'END:VCALENDAR'
].join('\r\n');

const VJOURNAL_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Test//Test//EN',
  'BEGIN:VJOURNAL',
  'UID:journal-001@example.com',
  'DTSTAMP:20260301T100000Z',
  'SUMMARY:Daily Notes',
  'END:VJOURNAL',
  'END:VCALENDAR'
].join('\r\n');

const EMPTY_VCALENDAR = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Test//Test//EN',
  'END:VCALENDAR'
].join('\r\n');

// ─── getComponentType Tests ─────────────────────────────────────────────────

test('getComponentType returns VEVENT for calendar with VEVENT', (t) => {
  t.is(getComponentType(VEVENT_ICS), 'VEVENT');
});

test('getComponentType returns VTODO for calendar with VTODO', (t) => {
  t.is(getComponentType(VTODO_ICS), 'VTODO');
});

test('getComponentType returns VEVENT for mixed VEVENT+VTODO (VEVENT priority)', (t) => {
  t.is(getComponentType(MIXED_ICS), 'VEVENT');
});

test('getComponentType returns null for VJOURNAL (no VEVENT or VTODO)', (t) => {
  t.is(getComponentType(VJOURNAL_ICS), null);
});

test('getComponentType returns null for empty VCALENDAR', (t) => {
  t.is(getComponentType(EMPTY_VCALENDAR), null);
});

test('getComponentType returns null for null input', (t) => {
  t.is(getComponentType(null), null);
});

test('getComponentType returns null for undefined input', (t) => {
  t.is(getComponentType(undefined), null);
});

test('getComponentType returns null for empty string', (t) => {
  t.is(getComponentType(''), null);
});

test('getComponentType returns null for malformed ICS', (t) => {
  t.is(getComponentType('not valid ics data'), null);
});

test('getComponentType handles Thunderbird VTODO format', (t) => {
  const thunderbirdTodo = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Mozilla.org/NONSGML Thunderbird 128.0//EN',
    'BEGIN:VTODO',
    'UID:thunderbird-todo@example.com',
    'DTSTAMP:20260301T100000Z',
    'DUE:20260315T170000Z',
    'SUMMARY:Thunderbird Task',
    'STATUS:NEEDS-ACTION',
    'PRIORITY:5',
    'PERCENT-COMPLETE:0',
    'END:VTODO',
    'END:VCALENDAR'
  ].join('\r\n');
  t.is(getComponentType(thunderbirdTodo), 'VTODO');
});

test('getComponentType handles iOS Reminders VTODO format', (t) => {
  const iosTodo = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Apple Inc.//iOS 18.0//EN',
    'BEGIN:VTODO',
    'UID:ios-reminder@example.com',
    'DTSTAMP:20260301T100000Z',
    'CREATED:20260301T090000Z',
    'LAST-MODIFIED:20260301T100000Z',
    'SUMMARY:Pick up dry cleaning',
    'STATUS:NEEDS-ACTION',
    'X-APPLE-SORT-ORDER:1',
    'END:VTODO',
    'END:VCALENDAR'
  ].join('\r\n');
  t.is(getComponentType(iosTodo), 'VTODO');
});
