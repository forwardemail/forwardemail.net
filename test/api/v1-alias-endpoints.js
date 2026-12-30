/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { Buffer } = require('node:buffer');
const punycode = require('node:punycode');
const { setTimeout: delay } = require('node:timers/promises');

const ObjectID = require('bson-objectid');
const bytes = require('@forwardemail/bytes');
const dayjs = require('dayjs-with-plugins');
const falso = require('@ngneat/falso');
const libmime = require('libmime');
const ms = require('ms');
const openpgp = require('openpgp');
const sinon = require('sinon');
const test = require('ava');
const x509 = require('@peculiar/x509');
const { Crypto } = require('@peculiar/webcrypto');

const utils = require('../utils');
const config = require('#config');
const env = require('#config/env');
const AttachmentStorage = require('#helpers/attachment-storage');
const createPassword = require('#helpers/create-password');
const logger = require('#helpers/logger');
const Mailboxes = require('#models/mailboxes');
const { Aliases, Emails, Users } = require('#models');

const { emoji } = config.views.locals;
const webcrypto = new Crypto();

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupApiServer);
test.beforeEach(utils.setupFactories);
test.afterEach.always(utils.teardownApiServer);

// Helper function to create alias auth header
function createAliasAuth(aliasEmail, pass) {
  return `Basic ${Buffer.from(`${aliasEmail}:${pass}`).toString('base64')}`;
}

// Helper function to create test alias
async function createTestAlias(t, state = {}) {
  let user = await t.context.userFactory
    .withState({
      plan: 'enhanced_protection',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate()
    })
    .create();

  await t.context.paymentFactory
    .withState({
      user: user._id,
      amount: 300,
      invoice_at: dayjs().startOf('day').toDate(),
      method: 'free_beta_program',
      duration: ms('30d'),
      plan: user.plan,
      kind: 'one-time'
    })
    .create();

  user = await user.save();

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      resolver: t.context.resolver,
      has_smtp: true,
      ignore_mx_check: true
    })
    .create();

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email],
      has_imap: true,
      ...state
    })
    .create();

  const pass = await alias.createToken();
  await alias.save();

  // spoof dns records
  const map = new Map();
  map.set(
    `txt:${domain.name}`,
    t.context.resolver.spoofPacket(
      domain.name,
      'TXT',
      [`${config.paidPrefix}${domain.verification_record}`],
      true,
      ms('5m')
    )
  );
  // store spoofed dns cache
  await t.context.resolver.options.cache.mset(map);

  return { user, domain, alias, pass };
}

//
// Contacts Tests
//

test('fails contacts list without auth', async (t) => {
  const { api } = t.context;
  const res = await api.get('/v1/contacts');
  t.is(res.status, 401);
});

test('lists contacts with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .get('/v1/contacts')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  // Should return 200 with empty array initially
  t.is(res.status, 200);
  t.true(Array.isArray(res.body));
});

test('creates contact with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const contactData = {
    full_name: falso.randFullName(),
    emails: [{ value: falso.randEmail(), type: 'INTERNET' }],
    phone_numbers: [{ value: falso.randPhoneNumber(), type: 'CELL' }]
  };

  const res = await api
    .post('/v1/contacts')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(contactData);

  // Should create contact successfully
  t.is(res.status, 200);
  t.is(res.body.object, 'contact');
  t.is(res.body.full_name, contactData.full_name);
});

test('retrieves contact with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // First create a contact
  const contactData = {
    full_name: falso.randFullName()
  };

  const createRes = await api
    .post('/v1/contacts')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(contactData);

  t.is(createRes.status, 200);

  // Then retrieve it
  const res = await api
    .get(`/v1/contacts/${createRes.body.id}`)
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.is(res.body.id, createRes.body.id);
});

test('updates contact with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // First create a contact
  const contactData = {
    full_name: falso.randFullName()
  };

  const createRes = await api
    .post('/v1/contacts')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(contactData);

  t.is(createRes.status, 200);

  // Then update it
  const updateData = {
    full_name: falso.randFullName()
  };

  const res = await api
    .put(`/v1/contacts/${createRes.body.id}`)
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(updateData);

  t.is(res.status, 200);
  t.is(res.body.full_name, updateData.full_name);
});

test('deletes contact with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // First create a contact
  const contactData = {
    full_name: falso.randFullName()
  };

  const createRes = await api
    .post('/v1/contacts')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(contactData);

  t.is(createRes.status, 200);

  // Then delete it
  const res = await api
    .delete(`/v1/contacts/${createRes.body.id}`)
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.is(res.body.id, createRes.body.id);
});

//
// Calendars Tests
//

test('fails calendars list without auth', async (t) => {
  const { api } = t.context;
  const res = await api.get('/v1/calendars');
  t.is(res.status, 401);
});

test('lists calendars with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .get('/v1/calendars')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  // Should return 200 with empty array initially
  t.is(res.status, 200);
  t.true(Array.isArray(res.body));
});

test('creates calendar with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const calendarData = {
    name: 'Test Calendar',
    description: 'A test calendar',
    color: '#ff0000',
    timezone: 'America/New_York'
  };

  const res = await api
    .post('/v1/calendars')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(calendarData);

  // Should create calendar successfully
  t.is(res.status, 200);
  t.is(res.body.object, 'calendar');
  t.is(res.body.name, calendarData.name);
});

//
// Calendar Events Tests
//

test('fails calendar events list without auth', async (t) => {
  const { api } = t.context;
  const res = await api.get('/v1/calendar-events');
  t.is(res.status, 401);
});

test('lists calendar events with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .get('/v1/calendar-events')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  // Should return 200 with empty array initially
  t.is(res.status, 200);
  t.true(Array.isArray(res.body));
});

test('creates calendar event with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // First create a calendar
  const calendarRes = await api
    .post('/v1/calendars')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      name: 'Test Calendar',
      description: 'A test calendar'
    });

  t.is(calendarRes.status, 200);
  const calendarId = calendarRes.body.id;

  // Create calendar event with iCal data
  const eventData = {
    calendar_id: calendarId,
    ical: `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test Corp//Test Calendar//EN
BEGIN:VEVENT
UID:test-event-${Date.now()}@example.com
DTSTART:20250101T120000Z
DTEND:20250101T130000Z
SUMMARY:Test Event
DESCRIPTION:This is a test event
LOCATION:Conference Room A
STATUS:CONFIRMED
END:VEVENT
END:VCALENDAR`
  };

  const res = await api
    .post('/v1/calendar-events')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(eventData);

  // Should create calendar event successfully
  t.is(res.status, 200);
  t.is(res.body.object, 'calendar_event');
  t.is(res.body.calendar_id, calendarId);
  t.is(res.body.summary, 'Test Event');
  t.is(res.body.description, 'This is a test event');
  t.is(res.body.location, 'Conference Room A');
  t.truthy(res.body.ical);
});

test('retrieves calendar event with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // First create a calendar
  const calendarRes = await api
    .post('/v1/calendars')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      name: 'Test Calendar',
      description: 'A test calendar'
    });

  const calendarId = calendarRes.body.id;

  // Create calendar event
  const eventData = {
    calendar_id: calendarId,
    ical: `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test Corp//Test Calendar//EN
BEGIN:VEVENT
UID:test-event-retrieve-${Date.now()}@example.com
DTSTART:20250101T140000Z
DTEND:20250101T150000Z
SUMMARY:Retrieve Test Event
DESCRIPTION:Event for retrieval testing
END:VEVENT
END:VCALENDAR`
  };

  const createRes = await api
    .post('/v1/calendar-events')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(eventData);

  t.is(createRes.status, 200);

  // Retrieve the calendar event
  const res = await api
    .get(`/v1/calendar-events/${createRes.body.id}`)
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.is(res.body.id, createRes.body.id);
  t.is(res.body.summary, 'Retrieve Test Event');
});

test('updates calendar event with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // First create a calendar
  const calendarRes = await api
    .post('/v1/calendars')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      name: 'Test Calendar',
      description: 'A test calendar'
    });

  const calendarId = calendarRes.body.id;

  // Create calendar event
  const eventData = {
    calendar_id: calendarId,
    ical: `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test Corp//Test Calendar//EN
BEGIN:VEVENT
UID:test-event-update-${Date.now()}@example.com
DTSTART:20250101T160000Z
DTEND:20250101T170000Z
SUMMARY:Update Test Event
DESCRIPTION:Event for update testing
END:VEVENT
END:VCALENDAR`
  };

  const createRes = await api
    .post('/v1/calendar-events')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(eventData);

  t.is(createRes.status, 200);

  // Update the calendar event
  const updateData = {
    ical: `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test Corp//Test Calendar//EN
BEGIN:VEVENT
UID:test-event-update-${Date.now()}@example.com
DTSTART:20250101T160000Z
DTEND:20250101T170000Z
SUMMARY:Updated Test Event
DESCRIPTION:Updated event description
LOCATION:Updated Location
END:VEVENT
END:VCALENDAR`
  };

  const res = await api
    .put(`/v1/calendar-events/${createRes.body.id}`)
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(updateData);

  t.is(res.status, 200);
  t.is(res.body.id, createRes.body.id);
  t.is(res.body.summary, 'Updated Test Event');
  t.is(res.body.description, 'Updated event description');
  t.is(res.body.location, 'Updated Location');
});

test('deletes calendar event with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // First create a calendar
  const calendarRes = await api
    .post('/v1/calendars')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      name: 'Test Calendar',
      description: 'A test calendar'
    });

  const calendarId = calendarRes.body.id;

  // Create calendar event
  const eventData = {
    calendar_id: calendarId,
    ical: `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test Corp//Test Calendar//EN
BEGIN:VEVENT
UID:test-event-delete-${Date.now()}@example.com
DTSTART:20250101T180000Z
DTEND:20250101T190000Z
SUMMARY:Delete Test Event
DESCRIPTION:Event for deletion testing
END:VEVENT
END:VCALENDAR`
  };

  const createRes = await api
    .post('/v1/calendar-events')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(eventData);

  t.is(createRes.status, 200);

  // Delete the calendar event
  const res = await api
    .delete(`/v1/calendar-events/${createRes.body.id}`)
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.is(res.body.id, createRes.body.id);
  t.truthy(res.body.deleted_at); // Should have deletion timestamp
});

test('calendar events list supports filtering by calendar_id', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create two calendars
  const calendar1Res = await api
    .post('/v1/calendars')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      name: 'Calendar 1',
      description: 'First calendar'
    });

  const calendar2Res = await api
    .post('/v1/calendars')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      name: 'Calendar 2',
      description: 'Second calendar'
    });

  const calendar1Id = calendar1Res.body.id;
  const calendar2Id = calendar2Res.body.id;

  // Create events in both calendars
  await api
    .post('/v1/calendar-events')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      calendar_id: calendar1Id,
      ical: `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test Corp//Test Calendar//EN
BEGIN:VEVENT
UID:event1-${Date.now()}@example.com
DTSTART:20250101T100000Z
DTEND:20250101T110000Z
SUMMARY:Event in Calendar 1
END:VEVENT
END:VCALENDAR`
    });

  await api
    .post('/v1/calendar-events')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      calendar_id: calendar2Id,
      ical: `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test Corp//Test Calendar//EN
BEGIN:VEVENT
UID:event2-${Date.now()}@example.com
DTSTART:20250101T120000Z
DTEND:20250101T130000Z
SUMMARY:Event in Calendar 2
END:VEVENT
END:VCALENDAR`
    });

  // Filter events by calendar_id
  const res = await api
    .get(`/v1/calendar-events?calendar_id=${calendar1Id}`)
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.true(Array.isArray(res.body));
  t.is(res.body.length, 1);
  t.is(res.body[0].calendar_id, calendar1Id);
  t.is(res.body[0].summary, 'Event in Calendar 1');
});

test('calendar events list supports pagination', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // First create a calendar
  const calendarRes = await api
    .post('/v1/calendars')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      name: 'Test Calendar',
      description: 'A test calendar'
    });

  const calendarId = calendarRes.body.id;

  // Create multiple calendar events for pagination testing
  for (let i = 0; i < 4; i++) {
    t.log(`Creating calendar event ${i + 1}...`);
    await api
      .post('/v1/calendar-events')
      .set(
        'Authorization',
        createAliasAuth(`${alias.name}@${domain.name}`, pass)
      )
      .send({
        calendar_id: calendarId,
        ical: `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test Corp//Test Calendar//EN
BEGIN:VEVENT
UID:pagination-event-${i}-${Date.now()}@example.com
DTSTART:2025010${i + 1}T100000Z
DTEND:2025010${i + 1}T110000Z
SUMMARY:Pagination Test Event ${i}
DESCRIPTION:Event ${i} for pagination testing
END:VEVENT
END:VCALENDAR`
      });
  }

  // Test pagination
  const res = await api
    .get('/v1/calendar-events?page=1&limit=5')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.true(Array.isArray(res.body));
  t.is(res.body.length, 4);
  t.truthy(res.headers['x-page-count']);
  t.truthy(res.headers['x-page-current']);
});

// Regression: time-range queries against recurring events must use each
// event's own DTSTART as the rule anchor. The previous bug dropped
// DTSTART before passing the rule text to rrulestr(), which defaulted
// the anchor to parse-time and collapsed INTERVAL phase across all
// recurring events in the request — producing both false positives
// (matching events that shouldn't fire) and false negatives (missing
// events that should). The three series below share an identical
// FREQ=MONTHLY;INTERVAL=3;BYDAY=-1TH rule but differ in DTSTART, so the
// "every 3 months" phase distinguishes them.
test('lists recurring events anchored to their own DTSTART, not parse-time', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  const calendarRes = await api
    .post('/v1/calendars')
    .set('Authorization', auth)
    .send({ name: 'Recurrence Test' });
  t.is(calendarRes.status, 200);
  const calendarId = calendarRes.body.id;

  // FREQ=MONTHLY;INTERVAL=3;BYDAY=-1TH means "last Thursday, every 3 months
  // from DTSTART". The phase comes from DTSTART, so:
  //   July 31, 2025  → Jul 31 / Oct 30 / Jan 29 2026 / Apr 30 2026 / ...
  //   Aug 28, 2025   → Aug 28 / Nov 27 / Feb 26 2026 / May 28 2026 / ...
  //   June 26, 2025  → Jun 26 / Sep 25 / Dec 25 / Mar 26 2026 / Jun 25 2026 / ...
  const series = [
    { uid: 'jul-anchored', dtstart: '20250731T100000Z' },
    { uid: 'aug-anchored', dtstart: '20250828T100000Z' },
    { uid: 'jun-anchored', dtstart: '20250626T100000Z' }
  ];

  for (const s of series) {
    const ical =
      'BEGIN:VCALENDAR\r\n' +
      'VERSION:2.0\r\n' +
      'PRODID:-//Forward Email//Test//EN\r\n' +
      'BEGIN:VEVENT\r\n' +
      `UID:${s.uid}@example.com\r\n` +
      `DTSTART:${s.dtstart}\r\n` +
      `DTEND:${s.dtstart.replace('T100000Z', 'T110000Z')}\r\n` +
      `SUMMARY:Quarterly ${s.uid}\r\n` +
      'RRULE:FREQ=MONTHLY;INTERVAL=3;BYDAY=-1TH\r\n' +
      'END:VEVENT\r\n' +
      'END:VCALENDAR\r\n';
    const createRes = await api
      .post('/v1/calendar-events')
      .set('Authorization', auth)
      .send({ calendar_id: calendarId, ical });
    t.is(createRes.status, 200, `created ${s.uid}`);
  }

  // Query: April 30, 2026 — only the July-anchored series fires here.
  const aprRes = await api
    .get(
      '/v1/calendar-events' +
        `?calendar_id=${calendarId}` +
        '&start_date=2026-04-30T00:00:00Z' +
        '&end_date=2026-04-30T23:59:59Z'
    )
    .set('Authorization', auth);
  t.is(aprRes.status, 200);
  t.true(Array.isArray(aprRes.body));
  const aprUids = aprRes.body.map((e) => e.uid).sort();
  t.deepEqual(
    aprUids,
    ['jul-anchored@example.com'],
    'April 30 should only match the July-anchored series'
  );

  // Query: May 28, 2026 — only the August-anchored series fires here.
  const mayRes = await api
    .get(
      '/v1/calendar-events' +
        `?calendar_id=${calendarId}` +
        '&start_date=2026-05-28T00:00:00Z' +
        '&end_date=2026-05-28T23:59:59Z'
    )
    .set('Authorization', auth);
  t.is(mayRes.status, 200);
  const mayUids = mayRes.body.map((e) => e.uid).sort();
  t.deepEqual(
    mayUids,
    ['aug-anchored@example.com'],
    'May 28 should only match the August-anchored series'
  );

  // Query: March 26, 2026 — only the June-anchored series fires here.
  const marRes = await api
    .get(
      '/v1/calendar-events' +
        `?calendar_id=${calendarId}` +
        '&start_date=2026-03-26T00:00:00Z' +
        '&end_date=2026-03-26T23:59:59Z'
    )
    .set('Authorization', auth);
  t.is(marRes.status, 200);
  const marUids = marRes.body.map((e) => e.uid).sort();
  t.deepEqual(
    marUids,
    ['jun-anchored@example.com'],
    'March 26 should only match the June-anchored series'
  );
});

// VTODO mirror of the VEVENT regression. The same DTSTART-dropped bug
// existed in the VTODO branch of calendar-events.js (and caldav-server.js)
// — fixed by anchoring the rule with VTODO.DTSTART when present.
test('lists recurring tasks anchored to their own DTSTART, not parse-time', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  const calendarRes = await api
    .post('/v1/calendars')
    .set('Authorization', auth)
    .send({ name: 'Recurring Tasks Test' });
  t.is(calendarRes.status, 200);
  const calendarId = calendarRes.body.id;

  // Same FREQ=MONTHLY;INTERVAL=3;BYDAY=-1TH shape; phase distinguishes them.
  const series = [
    { uid: 'task-jul-anchored', dtstart: '20250731T100000Z' },
    { uid: 'task-aug-anchored', dtstart: '20250828T100000Z' }
  ];

  for (const s of series) {
    const ical =
      'BEGIN:VCALENDAR\r\n' +
      'VERSION:2.0\r\n' +
      'PRODID:-//Forward Email//Test//EN\r\n' +
      'BEGIN:VTODO\r\n' +
      `UID:${s.uid}@example.com\r\n` +
      `DTSTART:${s.dtstart}\r\n` +
      `DUE:${s.dtstart.replace('T100000Z', 'T110000Z')}\r\n` +
      `SUMMARY:Quarterly task ${s.uid}\r\n` +
      'STATUS:NEEDS-ACTION\r\n' +
      'RRULE:FREQ=MONTHLY;INTERVAL=3;BYDAY=-1TH\r\n' +
      'END:VTODO\r\n' +
      'END:VCALENDAR\r\n';
    const createRes = await api
      .post('/v1/calendar-events')
      .set('Authorization', auth)
      .send({ calendar_id: calendarId, ical });
    t.is(createRes.status, 200, `created ${s.uid}`);
  }

  const aprRes = await api
    .get(
      '/v1/calendar-events' +
        `?calendar_id=${calendarId}` +
        '&start_date=2026-04-30T00:00:00Z' +
        '&end_date=2026-04-30T23:59:59Z'
    )
    .set('Authorization', auth);
  t.is(aprRes.status, 200);
  t.deepEqual(
    aprRes.body.map((e) => e.uid).sort(),
    ['task-jul-anchored@example.com'],
    'April 30 should only match the July-anchored task'
  );

  const mayRes = await api
    .get(
      '/v1/calendar-events' +
        `?calendar_id=${calendarId}` +
        '&start_date=2026-05-28T00:00:00Z' +
        '&end_date=2026-05-28T23:59:59Z'
    )
    .set('Authorization', auth);
  t.is(mayRes.status, 200);
  t.deepEqual(
    mayRes.body.map((e) => e.uid).sort(),
    ['task-aug-anchored@example.com'],
    'May 28 should only match the August-anchored task'
  );
});

// VTODO with only DUE (no DTSTART) — RFC 5545 allows recurrence to be
// anchored to DUE in this shape. The fix in calendar-events.js relabels
// DUE → DTSTART when feeding rrulestr; this test pins that fallback so
// a task with only DUE doesn't fall back to parse-time-anchored phase
// and become non-deterministic.
test('recurring task with only DUE anchors to DUE, not parse-time', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  const calendarRes = await api
    .post('/v1/calendars')
    .set('Authorization', auth)
    .send({ name: 'Due-Only Tasks' });
  t.is(calendarRes.status, 200);
  const calendarId = calendarRes.body.id;

  // Anchored only by DUE (Aug 28, 2025). Quarterly last-Thursday cadence.
  // Expected occurrences: Aug 28 / Nov 27 / Feb 26 2026 / May 28 2026 / ...
  const ical =
    'BEGIN:VCALENDAR\r\n' +
    'VERSION:2.0\r\n' +
    'PRODID:-//Forward Email//Test//EN\r\n' +
    'BEGIN:VTODO\r\n' +
    'UID:due-only-task@example.com\r\n' +
    'DUE:20250828T100000Z\r\n' +
    'SUMMARY:Due-only quarterly task\r\n' +
    'STATUS:NEEDS-ACTION\r\n' +
    'RRULE:FREQ=MONTHLY;INTERVAL=3;BYDAY=-1TH\r\n' +
    'END:VTODO\r\n' +
    'END:VCALENDAR\r\n';
  const createRes = await api
    .post('/v1/calendar-events')
    .set('Authorization', auth)
    .send({ calendar_id: calendarId, ical });
  t.is(createRes.status, 200, 'created due-only task');

  // Should match May 28, 2026 (next occurrence after the Aug 2025 anchor).
  const hitRes = await api
    .get(
      '/v1/calendar-events' +
        `?calendar_id=${calendarId}` +
        '&start_date=2026-05-28T00:00:00Z' +
        '&end_date=2026-05-28T23:59:59Z'
    )
    .set('Authorization', auth);
  t.is(hitRes.status, 200);
  t.is(
    hitRes.body.length,
    1,
    'May 28 should match the August-anchored due-only task'
  );

  // Should NOT match April 30, 2026 (that's the July-anchored phase, and
  // this task is anchored to August).
  const missRes = await api
    .get(
      '/v1/calendar-events' +
        `?calendar_id=${calendarId}` +
        '&start_date=2026-04-30T00:00:00Z' +
        '&end_date=2026-04-30T23:59:59Z'
    )
    .set('Authorization', auth);
  t.is(missRes.status, 200);
  t.is(
    missRes.body.length,
    0,
    'April 30 must not match an August-anchored due-only task'
  );
});

// EXDATE handling sanity check — confirms our DTSTART-aware fix doesn't
// regress the EXDATE filter. Excluding one occurrence should remove
// only that date from matches.
test('recurring event with EXDATE filters only the excluded occurrence', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  const calendarRes = await api
    .post('/v1/calendars')
    .set('Authorization', auth)
    .send({ name: 'EXDATE Test' });
  t.is(calendarRes.status, 200);
  const calendarId = calendarRes.body.id;

  // July-anchored quarterly recurrence; exclude the April 30, 2026 instance.
  // Expected matches: Jul 31 / Oct 30 / Jan 29 2026 / [skip Apr 30] / Jul 30 2026 / ...
  const ical =
    'BEGIN:VCALENDAR\r\n' +
    'VERSION:2.0\r\n' +
    'PRODID:-//Forward Email//Test//EN\r\n' +
    'BEGIN:VEVENT\r\n' +
    'UID:exdate-test@example.com\r\n' +
    'DTSTART:20250731T100000Z\r\n' +
    'DTEND:20250731T110000Z\r\n' +
    'SUMMARY:Quarterly with skipped April\r\n' +
    'RRULE:FREQ=MONTHLY;INTERVAL=3;BYDAY=-1TH\r\n' +
    'EXDATE:20260430T100000Z\r\n' +
    'END:VEVENT\r\n' +
    'END:VCALENDAR\r\n';
  const createRes = await api
    .post('/v1/calendar-events')
    .set('Authorization', auth)
    .send({ calendar_id: calendarId, ical });
  t.is(createRes.status, 200);

  // April 30 — excluded → must not match.
  const aprRes = await api
    .get(
      '/v1/calendar-events' +
        `?calendar_id=${calendarId}` +
        '&start_date=2026-04-30T00:00:00Z' +
        '&end_date=2026-04-30T23:59:59Z'
    )
    .set('Authorization', auth);
  t.is(aprRes.status, 200);
  t.is(aprRes.body.length, 0, 'EXDATE should remove the April 30 instance');

  // January 29, 2026 — still in the series → must match.
  const janRes = await api
    .get(
      '/v1/calendar-events' +
        `?calendar_id=${calendarId}` +
        '&start_date=2026-01-29T00:00:00Z' +
        '&end_date=2026-01-29T23:59:59Z'
    )
    .set('Authorization', auth);
  t.is(janRes.status, 200);
  t.is(janRes.body.length, 1, 'January 29 (non-excluded) should still match');
});

// All-day recurring VEVENT regression.
// rrulestr@2.8.1 silently ignores DTSTART;VALUE=DATE and falls back to
// new Date() as the anchor, reproducing the same INTERVAL-phase collapse
// that the DTSTART fix addressed for datetime events. The fix in
// toRruleDtstartLine() normalises VALUE=DATE to a UTC datetime string so
// that rrulestr honours the correct anchor.
test('all-day recurring events are anchored to their own DTSTART, not parse-time', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);
  const calendarRes = await api
    .post('/v1/calendars')
    .set('Authorization', auth)
    .send({ name: 'All-Day Recurrence Test' });
  t.is(calendarRes.status, 200);
  const calendarId = calendarRes.body.id;
  // Same RRULE shape; phase distinguishes the two series.
  //   DTSTART;VALUE=DATE:20250731 -> Jul 31 / Oct 30 / Jan 29 2026 / Apr 30 2026 / ...
  //   DTSTART;VALUE=DATE:20250828 -> Aug 28 / Nov 27 / Feb 26 2026 / May 28 2026 / ...
  const series = [
    { uid: 'allday-jul-anchored', dtstart: '20250731' },
    { uid: 'allday-aug-anchored', dtstart: '20250828' }
  ];
  for (const s of series) {
    const ical =
      'BEGIN:VCALENDAR\r\n' +
      'VERSION:2.0\r\n' +
      'PRODID:-//Forward Email//Test//EN\r\n' +
      'BEGIN:VEVENT\r\n' +
      `UID:${s.uid}@example.com\r\n` +
      `DTSTART;VALUE=DATE:${s.dtstart}\r\n` +
      `DTEND;VALUE=DATE:${s.dtstart}\r\n` +
      `SUMMARY:All-day quarterly ${s.uid}\r\n` +
      'RRULE:FREQ=MONTHLY;INTERVAL=3;BYDAY=-1TH\r\n' +
      'END:VEVENT\r\n' +
      'END:VCALENDAR\r\n';
    const createRes = await api
      .post('/v1/calendar-events')
      .set('Authorization', auth)
      .send({ calendar_id: calendarId, ical });
    t.is(createRes.status, 200, `created ${s.uid}`);
  }

  // April 30, 2026 -- only the July-anchored all-day series fires here.
  const aprRes = await api
    .get(
      '/v1/calendar-events' +
        `?calendar_id=${calendarId}` +
        '&start_date=2026-04-30T00:00:00Z' +
        '&end_date=2026-04-30T23:59:59Z'
    )
    .set('Authorization', auth);
  t.is(aprRes.status, 200);
  t.deepEqual(
    aprRes.body.map((e) => e.uid).sort(),
    ['allday-jul-anchored@example.com'],
    'April 30 should only match the July-anchored all-day series'
  );

  // May 28, 2026 -- only the August-anchored all-day series fires here.
  const mayRes = await api
    .get(
      '/v1/calendar-events' +
        `?calendar_id=${calendarId}` +
        '&start_date=2026-05-28T00:00:00Z' +
        '&end_date=2026-05-28T23:59:59Z'
    )
    .set('Authorization', auth);
  t.is(mayRes.status, 200);
  t.deepEqual(
    mayRes.body.map((e) => e.uid).sort(),
    ['allday-aug-anchored@example.com'],
    'May 28 should only match the August-anchored all-day series'
  );
});

// All-day recurring VTODO regression -- mirrors the VEVENT test above but
// for task components. VALUE=DATE on DTSTART must also be normalised.
test('all-day recurring tasks are anchored to their own DTSTART, not parse-time', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);
  const calendarRes = await api
    .post('/v1/calendars')
    .set('Authorization', auth)
    .send({ name: 'All-Day Task Recurrence Test' });
  t.is(calendarRes.status, 200);
  const calendarId = calendarRes.body.id;
  const series = [
    { uid: 'allday-task-jul', dtstart: '20250731' },
    { uid: 'allday-task-aug', dtstart: '20250828' }
  ];
  for (const s of series) {
    const ical =
      'BEGIN:VCALENDAR\r\n' +
      'VERSION:2.0\r\n' +
      'PRODID:-//Forward Email//Test//EN\r\n' +
      'BEGIN:VTODO\r\n' +
      `UID:${s.uid}@example.com\r\n` +
      `DTSTART;VALUE=DATE:${s.dtstart}\r\n` +
      `DUE;VALUE=DATE:${s.dtstart}\r\n` +
      `SUMMARY:All-day quarterly task ${s.uid}\r\n` +
      'STATUS:NEEDS-ACTION\r\n' +
      'RRULE:FREQ=MONTHLY;INTERVAL=3;BYDAY=-1TH\r\n' +
      'END:VTODO\r\n' +
      'END:VCALENDAR\r\n';
    const createRes = await api
      .post('/v1/calendar-events')
      .set('Authorization', auth)
      .send({ calendar_id: calendarId, ical });
    t.is(createRes.status, 200, `created ${s.uid}`);
  }

  const aprRes = await api
    .get(
      '/v1/calendar-events' +
        `?calendar_id=${calendarId}` +
        '&start_date=2026-04-30T00:00:00Z' +
        '&end_date=2026-04-30T23:59:59Z'
    )
    .set('Authorization', auth);
  t.is(aprRes.status, 200);
  t.deepEqual(
    aprRes.body.map((e) => e.uid).sort(),
    ['allday-task-jul@example.com'],
    'April 30 should only match the July-anchored all-day task'
  );

  const mayRes = await api
    .get(
      '/v1/calendar-events' +
        `?calendar_id=${calendarId}` +
        '&start_date=2026-05-28T00:00:00Z' +
        '&end_date=2026-05-28T23:59:59Z'
    )
    .set('Authorization', auth);
  t.is(mayRes.status, 200);
  t.deepEqual(
    mayRes.body.map((e) => e.uid).sort(),
    ['allday-task-aug@example.com'],
    'May 28 should only match the August-anchored all-day task'
  );
});

// All-day VTODO with only DUE;VALUE=DATE (no DTSTART) -- the DUE-anchor
// fallback must also normalise VALUE=DATE to a UTC datetime string.
test('all-day recurring task with only DUE;VALUE=DATE anchors to DUE, not parse-time', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);
  const calendarRes = await api
    .post('/v1/calendars')
    .set('Authorization', auth)
    .send({ name: 'All-Day Due-Only Tasks' });
  t.is(calendarRes.status, 200);
  const calendarId = calendarRes.body.id;
  // Anchored only by DUE;VALUE=DATE:20250828. Quarterly last-Thursday cadence.
  // Expected occurrences: Aug 28 / Nov 27 / Feb 26 2026 / May 28 2026 / ...
  const ical =
    'BEGIN:VCALENDAR\r\n' +
    'VERSION:2.0\r\n' +
    'PRODID:-//Forward Email//Test//EN\r\n' +
    'BEGIN:VTODO\r\n' +
    'UID:allday-due-only@example.com\r\n' +
    'DUE;VALUE=DATE:20250828\r\n' +
    'SUMMARY:All-day due-only quarterly task\r\n' +
    'STATUS:NEEDS-ACTION\r\n' +
    'RRULE:FREQ=MONTHLY;INTERVAL=3;BYDAY=-1TH\r\n' +
    'END:VTODO\r\n' +
    'END:VCALENDAR\r\n';
  const createRes = await api
    .post('/v1/calendar-events')
    .set('Authorization', auth)
    .send({ calendar_id: calendarId, ical });
  t.is(createRes.status, 200, 'created all-day due-only task');

  // May 28, 2026 -- next occurrence after the Aug 2025 anchor.
  const hitRes = await api
    .get(
      '/v1/calendar-events' +
        `?calendar_id=${calendarId}` +
        '&start_date=2026-05-28T00:00:00Z' +
        '&end_date=2026-05-28T23:59:59Z'
    )
    .set('Authorization', auth);
  t.is(hitRes.status, 200);
  t.is(
    hitRes.body.length,
    1,
    'May 28 should match the August-anchored all-day due-only task'
  );

  // April 30, 2026 -- July-anchored phase; must not match.
  const missRes = await api
    .get(
      '/v1/calendar-events' +
        `?calendar_id=${calendarId}` +
        '&start_date=2026-04-30T00:00:00Z' +
        '&end_date=2026-04-30T23:59:59Z'
    )
    .set('Authorization', auth);
  t.is(missRes.status, 200);
  t.is(
    missRes.body.length,
    0,
    'April 30 must not match an August-anchored all-day due-only task'
  );
});

test('calendar events create validates required fields', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .post('/v1/calendar-events')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({}); // Empty body

  t.is(res.status, 400);
  t.truthy(res.body.message);
});

test('calendar events create validates iCal format', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // First create a calendar
  const calendarRes = await api
    .post('/v1/calendars')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      name: 'Test Calendar',
      description: 'A test calendar'
    });

  const calendarId = calendarRes.body.id;

  const res = await api
    .post('/v1/calendar-events')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      calendar_id: calendarId,
      ical: 'invalid ical data'
    });

  t.is(res.status, 400);
  t.truthy(res.body.message);
});

test('calendar events supports date range filtering', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // First create a calendar
  const calendarRes = await api
    .post('/v1/calendars')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      name: 'Test Calendar',
      description: 'A test calendar'
    });

  const calendarId = calendarRes.body.id;

  // Create events with different dates
  await api
    .post('/v1/calendar-events')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      calendar_id: calendarId,
      ical: `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test Corp//Test Calendar//EN
BEGIN:VEVENT
UID:early-event-${Date.now()}@example.com
DTSTART:20241201T100000Z
DTEND:20241201T110000Z
SUMMARY:Early Event
END:VEVENT
END:VCALENDAR`
    });

  await api
    .post('/v1/calendar-events')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      calendar_id: calendarId,
      ical: `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test Corp//Test Calendar//EN
BEGIN:VEVENT
UID:within-range-event-${Date.now()}@example.com
DTSTART:20250115T100000Z
DTEND:20250115T110000Z
SUMMARY:Within Range Event
END:VEVENT
END:VCALENDAR`
    });

  // Filter events by date range
  const res = await api
    .get(
      '/v1/calendar-events?start_date=2025-01-01T00:00:00Z&end_date=2025-01-31T23:59:59Z'
    )
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.true(Array.isArray(res.body));
  // Should only return the event that falls within the date range
  const withinRangeEvent = res.body.find(
    (event) => event.summary === 'Within Range Event'
  );
  t.truthy(withinRangeEvent);
  const earlyEvent = res.body.find((event) => event.summary === 'Early Event');
  t.falsy(earlyEvent);
});

//
// Sends email test
// (typically a webmail/desktop/app client would hit this endpoint first, then save a copy to Sent Mail folder)
// POST /v1/emails (to put in queue)
// POST /v1/messages (to put in Sent Mail folder in IMAP storage)
//
// (a key that was valid when it was stored, and has expired since)
async function storeExpiredKeys(alias) {
  const date = new Date(Date.now() - ms('2d'));
  const { publicKey } = await openpgp.generateKey({
    userIDs: [{ name: 'Test', email: 'test@example.com' }],
    date,
    keyExpirationTime: 3600
  });
  const keys = await webcrypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const certificate = await x509.X509CertificateGenerator.createSelfSigned(
    {
      serialNumber: '01',
      name: 'CN=test@example.com',
      notBefore: date,
      notAfter: new Date(date.getTime() + ms('1h')),
      keys,
      signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' }
    },
    webcrypto
  );
  const stored = {
    has_pgp: true,
    public_key: publicKey.trim(),
    has_smime: true,
    smime_certificate: certificate.toString('pem').trim()
  };
  await Aliases.updateOne({ _id: alias._id }, { $set: stored });
  return stored;
}

test('an alias whose stored key and certificate have expired can still be changed', async (t) => {
  const { alias } = await createTestAlias(t);
  const stored = await storeExpiredKeys(alias);
  const load = () => Aliases.findById(alias._id);

  let doc = await load();
  doc.description = 'changed';
  await t.notThrowsAsync(doc.save());
  doc = await load();
  t.is(doc.description, 'changed');
  t.is(doc.public_key, stored.public_key);

  // encryption can be turned off, and not on again
  for (const [has, key] of [
    ['has_pgp', 'public_key'],
    ['has_smime', 'smime_certificate']
  ]) {
    doc = await load();
    doc[has] = false;
    await t.notThrowsAsync(doc.save());
    doc = await load();
    doc[has] = true;
    await t.throwsAsync(doc.save());

    // nor can an expired one be set, also with encryption off
    await Aliases.updateOne({ _id: alias._id }, { $unset: { [key]: 1 } });
    doc = await load();
    doc[key] = stored[key];
    await t.throwsAsync(doc.save());
  }
});

test('an alias is disabled when its expired key and certificate are sent back unchanged', async (t) => {
  const { user, domain, alias } = await createTestAlias(t);
  const stored = await storeExpiredKeys(alias);

  // (a form sends them with CRLF line endings)
  const res = await t.context.api
    .put(`/v1/domains/${domain.name}/aliases/${alias.id}`)
    .auth(user[config.userFields.apiToken])
    .send({
      is_enabled: false,
      has_pgp: true,
      public_key: stored.public_key.replace(/\n/g, '\r\n') + '\r\n',
      has_smime: true,
      smime_certificate:
        stored.smime_certificate.replace(/\r?\n/g, '\r\n') + '\r\n'
    });
  t.is(res.status, 200);

  const doc = await Aliases.findById(alias._id);
  t.false(doc.is_enabled);
  t.is(doc.public_key, stored.public_key);
});

test('queues email', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .post('/v1/emails')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json')
    .send({
      raw: `
Sender: baz@beep.com
Cc: beep@boop.com,beep@boop.com
Bcc: foo@bar.com,a@xyz.com,b@xyz.com
Reply-To: boop@beep.com
Message-ID: beep-boop
Date: ${new Date().toISOString()}
To: test@foo.com
From: ${emoji('blush')} Test <${alias.name}@${domain.name}>
Subject: ${emoji('blush')} testing this
Content-Type: text/plain; charset=us-ascii
Content-Transfer-Encoding: 7bit

Test`.trim()
    });

  // Should return 200 with empty array initially
  t.is(res.status, 200);
  t.log(res.headers['x-response-time']);
  t.is(res.body.subject, `${emoji('blush')} testing this`);
});

//
// An alias without IMAP only sends mail: it sends with the API as it does
// with SMTP, and reads its account, every time (not only once its "IMAP not
// enabled" email was sent), and still cannot open its mailbox (contacts,
// calendars, messages).
//
test('an alias without IMAP sends email with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  await Aliases.findByIdAndUpdate(alias._id, { $set: { has_imap: false } });
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  for (let i = 0; i < 2; i++) {
    const res = await api
      .post('/v1/emails')
      .set('Authorization', auth)
      .set('Accept', 'application/json')
      .send({
        from: `${alias.name}@${domain.name}`,
        to: 'foo@bar.com',
        subject: `test ${i}`,
        text: 'test'
      });
    t.is(res.status, 200, `send ${i}: ${res.text}`);
  }

  const list = await api
    .get('/v1/emails')
    .set('Authorization', auth)
    .set('Accept', 'application/json');
  t.is(list.status, 200, `${list.text}`);
  t.is(list.body.length, 2);

  const limit = await api
    .get('/v1/emails/limit')
    .set('Authorization', auth)
    .set('Accept', 'application/json');
  t.is(limit.status, 200, `${limit.text}`);

  // (nor its account settings, which need no IMAP either)
  for (let i = 0; i < 2; i++) {
    const account = await api
      .get('/v1/account')
      .set('Authorization', auth)
      .set('Accept', 'application/json');
    t.is(account.status, 200, `${account.text}`);
    t.is(account.body.has_imap, false);
  }

  for (const path of ['/v1/contacts', '/v1/calendars', '/v1/messages']) {
    const res = await api
      .get(path)
      .set('Authorization', auth)
      .set('Accept', 'application/json');
    t.is(res.status, 401, `${path}: ${res.text}`);
  }
});

test('alias auth cannot send email as another alias or a non-existent address', async (t) => {
  const { api } = t.context;
  // the alias owner is a domain admin, which must not widen what the alias can send as
  const { user, alias, domain, pass } = await createTestAlias(t);

  const otherAlias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email]
    })
    .create();

  const send = (body) =>
    api
      .post('/v1/emails')
      .set(
        'Authorization',
        createAliasAuth(`${alias.name}@${domain.name}`, pass)
      )
      .set('Accept', 'application/json')
      .send(body);

  // another alias on the same domain
  let res = await send({
    from: `${otherAlias.name}@${domain.name}`,
    to: 'foo@bar.com',
    subject: 'test',
    text: 'test'
  });
  t.is(res.status, 403);
  t.true(res.body.message.includes(`${alias.name}@${domain.name}`));

  // an address that is not an alias
  res = await send({
    from: `does-not-exist@${domain.name}`,
    to: 'foo@bar.com',
    subject: 'test',
    text: 'test'
  });
  t.is(res.status, 403);
  t.true(res.body.message.includes(`${alias.name}@${domain.name}`));

  // another alias using a raw message
  res = await send({
    raw: `From: ${otherAlias.name}@${domain.name}\r\nTo: foo@bar.com\r\nSubject: test\r\n\r\ntest`
  });
  t.is(res.status, 403);
  t.true(res.body.message.includes(`${alias.name}@${domain.name}`));

  // the authenticated alias itself still works
  res = await send({
    from: `${alias.name}@${domain.name}`,
    to: 'foo@bar.com',
    subject: 'test',
    text: 'test'
  });
  t.is(res.status, 200);
});

test('lists, retrieves, and deletes emails with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const createRes = await api
    .post('/v1/emails')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json')
    .send({
      from: `${alias.name}@${domain.name}`,
      to: 'foo@bar.com',
      subject: 'Alias Email Test',
      text: 'This is an alias email'
    });

  t.is(createRes.status, 200);
  t.true(typeof createRes.body.id === 'string');

  const listRes = await api
    .get('/v1/emails')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .set('Accept', 'application/json');

  t.is(listRes.status, 200);
  t.true(Array.isArray(listRes.body));
  t.true(listRes.body.some((email) => email.id === createRes.body.id));

  const retrieveRes = await api
    .get(`/v1/emails/${createRes.body.id}`)
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .set('Accept', 'application/json');

  t.is(retrieveRes.status, 200);
  t.is(retrieveRes.body.id, createRes.body.id);

  const deleteRes = await api
    .delete(`/v1/emails/${createRes.body.id}`)
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .set('Accept', 'application/json');

  t.is(deleteRes.status, 200);
  t.is(deleteRes.body.status, 'rejected');
});

test('gets email limit with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .get('/v1/emails/limit')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .set('Accept', 'application/json');

  t.is(res.status, 200);
  t.true(Number.isFinite(res.body.count));
  t.true(Number.isFinite(res.body.limit));
});

test('email limit with alias auth includes the domain ramp-up', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass, user } = await createTestAlias(t);

  // an established sender, on a new domain
  await Users.collection.updateOne(
    { _id: user._id },
    { $set: { [config.userFields.smtpReputationTier]: 2 } }
  );

  const res = await api
    .get('/v1/emails/limit')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .set('Accept', 'application/json');

  t.is(res.status, 200);
  t.is(res.body.count, 0);
  t.is(res.body.limit, config.smtpReputationTiers[0].limit);
});

//
// Messages Tests
//

test('fails messages list without auth', async (t) => {
  const { api } = t.context;
  const res = await api.get('/v1/messages');
  t.is(res.status, 401);
});

test('lists messages with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .get('/v1/messages')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  // Should return 200 with empty array initially
  t.is(res.status, 200);
  t.true(Array.isArray(res.body));
});

test('refuses alias auth with a domain-wide catch-all password', async (t) => {
  const { api } = t.context;
  const { user, domain, alias, pass } = await createTestAlias(t);

  // the catch-all password is for outbound SMTP only
  const { password, salt, hash } = await createPassword();
  domain.tokens.push({ description: 'test', salt, hash, user: user._id });
  domain.skip_verification = true;
  await domain.save();

  const auth = createAliasAuth(`${alias.name}@${domain.name}`, password);
  for (const path of ['/v1/messages', '/v1/folders', '/v1/account']) {
    const res = await api.get(path).set('Authorization', auth);
    t.is(res.status, 401, `GET ${path}`);
    t.regex(res.body.message, /Invalid username or password/, `GET ${path}`);
  }

  // (the alias password itself still works)
  const res = await api
    .get('/v1/messages')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );
  t.is(res.status, 200);
});

// (a domain-wide catch-all password, as an admin generates it on the
// domain's Advanced Settings page)
async function addCatchallPassword(user, domain) {
  const { password, salt, hash } = await createPassword();
  domain.tokens.push({ description: 'test', salt, hash, user: user._id });
  domain.skip_verification = true;
  await domain.save();
  return password;
}

test('sends email with a domain-wide catch-all password from any address on the domain', async (t) => {
  const { api } = t.context;
  const { user, domain, alias } = await createTestAlias(t);
  const password = await addCatchallPassword(user, domain);

  const send = (username, from) =>
    api
      .post('/v1/emails')
      .set('Authorization', createAliasAuth(username, password))
      .set('Accept', 'application/json')
      .send({ from, to: 'foo@bar.com', subject: 'test', text: 'test' });

  // an address that is not an alias
  let res = await send(`sales@${domain.name}`, `sales@${domain.name}`);
  t.is(res.status, 200);
  const email = await Emails.findById(res.body.id).lean().exec();
  // (sent as the admin who generated the password, without an alias)
  t.is(email.user.toString(), user._id.toString());
  t.falsy(email.alias);

  // an existing alias as the username does not limit it to that alias
  res = await send(`${alias.name}@${domain.name}`, `support@${domain.name}`);
  t.is(res.status, 200);

  // but the From address must be on the domain
  res = await send(`sales@${domain.name}`, 'sales@example.com');
  t.is(res.status, 403);
  t.true(res.body.message.includes(`@${domain.name}`));
});

test('a domain-wide catch-all password is send-only on the API', async (t) => {
  const { api } = t.context;
  const { user, domain, alias } = await createTestAlias(t);
  const password = await addCatchallPassword(user, domain);

  for (const username of [
    `sales@${domain.name}`,
    `${alias.name}@${domain.name}`
  ]) {
    const auth = createAliasAuth(username, password);

    // a send first, so a cached login could be reused below if there were one
    const sent = await api
      .post('/v1/emails')
      .set('Authorization', auth)
      .set('Accept', 'application/json')
      .send({
        from: `sales@${domain.name}`,
        to: 'foo@bar.com',
        subject: 'test',
        text: 'test'
      });
    t.is(sent.status, 200, `POST /v1/emails as ${username}`);

    for (const path of [
      '/v1/emails',
      '/v1/emails/limit',
      `/v1/emails/${sent.body.id}`,
      '/v1/messages',
      '/v1/folders',
      '/v1/account'
    ]) {
      const res = await api.get(path).set('Authorization', auth);
      t.is(
        res.status,
        401,
        `GET ${path} as ${username}: ${res.status} ${JSON.stringify(res.body)}`
      );
    }

    const res = await api
      .delete(`/v1/emails/${sent.body.id}`)
      .set('Authorization', auth);
    t.is(res.status, 401, `DELETE /v1/emails/:id as ${username}`);
  }
});

test('refuses to send with a wrong or removed catch-all password', async (t) => {
  const { api } = t.context;
  const { user, domain } = await createTestAlias(t);
  const password = await addCatchallPassword(user, domain);

  const send = (pass) =>
    api
      .post('/v1/emails')
      .set('Authorization', createAliasAuth(`sales@${domain.name}`, pass))
      .set('Accept', 'application/json')
      .send({
        from: `sales@${domain.name}`,
        to: 'foo@bar.com',
        subject: 'test',
        text: 'test'
      });

  let res = await send(`${password}x`);
  t.is(res.status, 401);

  domain.tokens = [];
  await domain.save();
  res = await send(password);
  t.is(res.status, 401);
});

// (sends with a domain-wide catch-all password)
const sendWithCatchall = (api, username, password, from) =>
  api
    .post('/v1/emails')
    .set('Authorization', createAliasAuth(username, password))
    .set('Accept', 'application/json')
    .send({ from, to: 'foo@bar.com', subject: 'test', text: 'test' });

// (counts argon2 verifications while `fn` runs; tests using it are serial)
async function countVerifications(fn) {
  const argon2 = require('@node-rs/argon2');
  const { verify } = argon2;
  let count = 0;
  argon2.verify = (...args) => {
    count++;
    return verify(...args);
  };

  try {
    await fn();
  } finally {
    argon2.verify = verify;
  }

  return count;
}

test('refuses catch-all sends when the catch-all alias is suspended', async (t) => {
  const { api } = t.context;
  const { user, domain } = await createTestAlias(t);
  const password = await addCatchallPassword(user, domain);
  await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      name: '*',
      recipients: [user.email],
      smtp_suspended_sent_at: new Date()
    })
    .create();

  const res = await sendWithCatchall(
    api,
    `sales@${domain.name}`,
    password,
    `sales@${domain.name}`
  );
  t.is(res.status, 403);
  t.regex(res.body.message, /suspended/);
});

test('refuses sends as an alias suspended from outbound SMTP', async (t) => {
  const { api } = t.context;
  const { user, domain, alias, pass } = await createTestAlias(t);
  await Aliases.updateOne(
    { _id: alias._id },
    { $set: { smtp_suspended_sent_at: new Date(), is_smtp_suspended: true } }
  );
  const from = `${alias.name}@${domain.name}`;

  // (with its password, and with the API token of its owner)
  for (const authorization of [
    createAliasAuth(from, pass),
    createAliasAuth(user[config.userFields.apiToken], '')
  ]) {
    const res = await api
      .post('/v1/emails')
      .set('Authorization', authorization)
      .set('Accept', 'application/json')
      .send({ from, to: 'foo@bar.com', subject: 'test', text: 'test' });
    t.is(res.status, 403);
    t.regex(res.body.message, /suspended/);
  }

  t.is(await Emails.countDocuments({ domain: domain._id }), 0);
});

test('keeps the DSN options of a message sent with alias credentials', async (t) => {
  const { api } = t.context;
  const { domain, alias, pass } = await createTestAlias(t);
  const from = `${alias.name}@${domain.name}`;
  const res = await api
    .post('/v1/emails')
    .set('Authorization', createAliasAuth(from, pass))
    .set('Accept', 'application/json')
    .send({
      from,
      to: 'foo@bar.com',
      subject: 'test',
      text: 'test',
      dsn: { return: 'headers', notify: ['failure'] }
    });
  t.is(res.status, 200);
  const email = await Emails.findOne({ id: res.body.id }).lean().exec();
  t.is(email.dsn.return, 'headers');
  t.deepEqual(email.dsn.notify, ['failure']);
});

test('applies the catch-all alias limit to catch-all sends', async (t) => {
  const { api } = t.context;
  const { user, domain } = await createTestAlias(t);
  const password = await addCatchallPassword(user, domain);
  await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      name: '*',
      recipients: [user.email],
      smtp_limit: 1
    })
    .create();

  const send = () =>
    sendWithCatchall(
      api,
      `sales@${domain.name}`,
      password,
      `sales@${domain.name}`
    );
  const first = await send();
  t.is(first.status, 200);
  const second = await send();
  t.is(second.status, 429);
});

test('refuses catch-all sends from a domain without outbound SMTP', async (t) => {
  const { api } = t.context;
  const { user, domain } = await createTestAlias(t);
  const password = await addCatchallPassword(user, domain);
  domain.has_smtp = false;
  domain.skip_verification = true;
  await domain.save();

  const res = await sendWithCatchall(
    api,
    `sales@${domain.name}`,
    password,
    `sales@${domain.name}`
  );
  t.is(res.status, 403);
});

test('a catch-all password whose owner is not an admin sends as an admin', async (t) => {
  const { api } = t.context;
  const { user, domain } = await createTestAlias(t);
  // (generated by someone who is not, or is no longer, an admin of it)
  const other = await t.context.userFactory.create();
  const password = await addCatchallPassword(other, domain);

  const res = await sendWithCatchall(
    api,
    `sales@${domain.name}`,
    password,
    `sales@${domain.name}`
  );
  t.is(res.status, 200);
  const email = await Emails.findById(res.body.id).lean().exec();
  t.is(email.user.toString(), user._id.toString());

  // and the password now belongs to that admin
  const { Domains } = require('#models');
  const updated = await Domains.findById(domain._id)
    .select('+tokens')
    .lean()
    .exec();
  t.is(updated.tokens.at(-1).user.toString(), user._id.toString());
});

test.serial(
  'a catch-all send checks the matched password again, not every one',
  async (t) => {
    const { api } = t.context;
    const { user, domain } = await createTestAlias(t);
    let password;
    for (let i = 0; i < 10; i++)
      password = await addCatchallPassword(user, domain);

    let res;
    const count = await countVerifications(async () => {
      // (the last of the 10 matches)
      res = await sendWithCatchall(
        api,
        `sales@${domain.name}`,
        password,
        `sales@${domain.name}`
      );
    });
    t.is(res.status, 200);
    // 10 to log in, then 1 for the send (it used to be 10 more)
    t.is(count, 11);
  }
);

test.serial(
  'stops checking a catch-all password that keeps failing from one address',
  async (t) => {
    const { api } = t.context;
    const { user, domain } = await createTestAlias(t);
    const password = await addCatchallPassword(user, domain);
    for (let i = 0; i < 4; i++) await addCatchallPassword(user, domain);

    const original = config.apiCatchallAuthRepeatLimit;
    config.apiCatchallAuthRepeatLimit = 3;
    t.teardown(() => {
      config.apiCatchallAuthRepeatLimit = original;
    });

    const wrong = `${password}-wrong`;
    const statuses = [];
    const count = await countVerifications(async () => {
      // (any username on the domain, as a catch-all login allows)
      for (let i = 0; i < 6; i++) {
        const res = await sendWithCatchall(
          api,
          `user${i}@${domain.name}`,
          wrong,
          `user${i}@${domain.name}`
        );
        statuses.push(res.status);
      }
    });

    t.deepEqual(statuses, [401, 401, 401, 429, 429, 429]);
    // the 5 catch-all passwords were checked 3 times, then not at all
    t.is(count, 15);

    // the right password from the same address still works
    const res = await sendWithCatchall(
      api,
      `sales@${domain.name}`,
      password,
      `sales@${domain.name}`
    );
    t.is(res.status, 200);
  }
);

test('alias auth does not reveal an alias without a generated password', async (t) => {
  const { api } = t.context;
  const { user, domain } = await createTestAlias(t);

  // an alias that exists but has no generated password (e.g. forwarding only)
  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email],
      has_imap: true
    })
    .create();

  const existing = await api
    .get('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, 'x'));
  const missing = await api
    .get('/v1/messages')
    .set(
      'Authorization',
      createAliasAuth(`missing-${alias.name}@${domain.name}`, 'x')
    );

  t.is(existing.status, 401);
  t.is(missing.status, 401);
  t.regex(existing.body.message, /Invalid username or password/);
  t.is(existing.body.message, missing.body.message);
});

test('creates, retrieves, and deletes message with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const messageData = {
    to: [falso.randEmail()],
    subject: 'Test Message',
    text: 'This is a test message',
    folder: 'INBOX'
  };

  const res = await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(messageData);

  // Should create message successfully
  t.is(res.status, 200);
  t.is(res.body.object, 'message');
  t.is(res.body.subject, messageData.subject);

  // (one whose text is not text is refused, as an email is)
  for (const fields of [{ text: 5 }, { html: true }, { subject: 5 }]) {
    const refused = await api
      .post('/v1/messages')
      .set(
        'Authorization',
        createAliasAuth(`${alias.name}@${domain.name}`, pass)
      )
      .send({ ...messageData, ...fields });
    t.is(refused.status, 400, `${JSON.stringify(fields)} ${refused.text}`);
  }

  const retrieveRes = await api
    .get(`/v1/messages/${res.body.id}`)
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  // Should retrieve message
  t.is(retrieveRes.status, 200);
  t.is(retrieveRes.body.object, 'message');
  t.is(retrieveRes.body.subject, messageData.subject);

  // List message from folder
  const listRes = await api
    .get(`/v1/messages?folder=${messageData.folder}`)
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  // Should list messages
  t.is(listRes.status, 200);
  t.is(listRes.body.length, 1);

  const deleteRes = await api
    .delete(`/v1/messages/${res.body.id}`)
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(deleteRes.status, 200);
  t.is(deleteRes.body.id, res.body.id);

  const deletedConfirmationRes = await api
    .get(`/v1/messages/${res.body.id}`)
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  // Should not return message
  t.is(deletedConfirmationRes.status, 404);
});

test('lightweight message lists retain identity fields without raw MIME', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const from = `Sender Name <${alias.name}@${domain.name}>`;
  const to = falso.randEmail();
  const cc = falso.randEmail();
  const bcc = falso.randEmail();
  const replyTo = falso.randEmail();
  const subject = 'Lightweight Identity Metadata';
  const folder = 'INBOX';
  const raw = [
    `From: ${from}`,
    `To: ${to}`,
    `Cc: ${cc}`,
    `Bcc: ${bcc}`,
    `Reply-To: ${replyTo}`,
    `Subject: ${subject}`,
    'In-Reply-To: <parent@example.com>',
    'References: <root@example.com>',
    ' <parent@example.com>',
    '',
    'Lightweight body'
  ].join('\r\n');
  const authorization = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  const createRes = await api
    .post('/v1/messages')
    .set('Authorization', authorization)
    .send({ raw, folder });

  t.is(createRes.status, 200);

  const listRes = await api
    .get(`/v1/messages?folder=${folder}&lightweight=true`)
    .set('Authorization', authorization);

  t.is(listRes.status, 200);
  t.is(listRes.body.length, 1);
  t.deepEqual(listRes.body[0].from, [
    { address: `${alias.name}@${domain.name}`, name: 'Sender Name' }
  ]);
  t.deepEqual(listRes.body[0].to, [{ address: to, name: '' }]);
  t.deepEqual(listRes.body[0].cc, [{ address: cc, name: '' }]);
  t.deepEqual(listRes.body[0].bcc, [{ address: bcc, name: '' }]);
  t.deepEqual(listRes.body[0].reply_to, [{ address: replyTo, name: '' }]);
  t.is(listRes.body[0].subject, subject);
  // threading headers, so clients can group rows into conversations
  t.is(listRes.body[0].in_reply_to, '<parent@example.com>');
  t.is(listRes.body[0].references, '<root@example.com> <parent@example.com>');
  t.falsy(listRes.body[0].raw);
  t.falsy(listRes.body[0].nodemailer);
});

// serial: it changes the size limit for every request while it runs
test.serial(
  'full message lists fall back to lightweight past the size limit',
  async (t) => {
    const { api } = t.context;
    const { alias, domain, pass } = await createTestAlias(t);
    const authorization = createAliasAuth(`${alias.name}@${domain.name}`, pass);

    for (let i = 0; i < 3; i++) {
      const res = await api
        .post('/v1/messages')
        .set('Authorization', authorization)
        .send({
          to: [{ address: 'test@example.com' }],
          subject: `Size Limit ${i}`,
          text: `Size limit body ${i}`
        });
      t.is(res.status, 200);
    }

    const original = env.API_MESSAGES_FULL_LIST_MAX_SIZE;
    // smaller than any one message: only the first is listed in full
    env.API_MESSAGES_FULL_LIST_MAX_SIZE = '1B';
    let res;
    try {
      res = await api.get('/v1/messages').set('Authorization', authorization);
    } finally {
      env.API_MESSAGES_FULL_LIST_MAX_SIZE = original;
    }

    t.is(res.status, 200);
    t.is(res.body.length, 3);
    t.is(res.headers['x-lightweight-fallback-count'], '2');
    t.truthy(res.body[0].nodemailer);
    t.truthy(res.body[0].raw);
    for (const message of res.body.slice(1)) {
      t.falsy(message.nodemailer);
      t.falsy(message.raw);
      t.truthy(message.subject);
      t.true(Array.isArray(message.to));
    }

    // within the limit every message is listed in full
    const full = await api
      .get('/v1/messages')
      .set('Authorization', authorization);
    t.is(full.status, 200);
    t.is(full.headers['x-lightweight-fallback-count'], undefined);
    t.true(full.body.every((message) => message.nodemailer && message.raw));
  }
);

// (a message with a text body and one attachment, created through the API)
async function createMessageWithAttachment(t, authorization, options = {}) {
  const res = await t.context.api
    .post('/v1/messages')
    .set('Authorization', authorization)
    .send({
      to: [{ address: 'test@example.com' }],
      subject: options.subject || 'With Attachment',
      text: options.text || 'Body with attachment',
      attachments: [
        {
          filename: 'report.pdf',
          contentType: 'application/pdf',
          content: Buffer.alloc(bytes('200KB'), 'a').toString('base64'),
          encoding: 'base64'
        }
      ]
    });
  t.is(res.status, 200);
  return res.body;
}

//
// Attachments are read from the SQLite server one by one, so a message is
// rebuilt without them when the response returns neither the raw message nor
// the attachments (as the apps list and sync every folder), and not at all
// when it returns neither the raw message nor the parsed one
//
// serial: the spy counts the attachment reads of every request
test.serial(
  'messages are rebuilt without their attachments when the response leaves them out',
  async (t) => {
    const { api } = t.context;
    const { alias, domain, pass } = await createTestAlias(t);
    const authorization = createAliasAuth(`${alias.name}@${domain.name}`, pass);
    const message = await createMessageWithAttachment(t, authorization);

    const get = sinon.spy(AttachmentStorage.prototype, 'get');
    t.teardown(() => get.restore());

    const list = await api
      .get('/v1/messages?raw=false&attachments=false')
      .set('Authorization', authorization);
    t.is(list.status, 200);
    t.is(list.body.length, 1);
    t.is(list.body[0].nodemailer.text.trim(), 'Body with attachment');
    t.is(list.body[0].nodemailer.attachments, undefined);
    t.is(list.body[0].raw, undefined);

    const retrieved = await api
      .get(`/v1/messages/${message.id}?raw=false&attachments=false`)
      .set('Authorization', authorization);
    t.is(retrieved.status, 200);
    t.is(retrieved.body.nodemailer.text.trim(), 'Body with attachment');
    t.is(retrieved.body.nodemailer.subject, 'With Attachment');
    t.is(retrieved.body.nodemailer.attachments, undefined);

    // (e.g. a client checking the message still exists)
    const exists = await api
      .get(
        `/v1/messages/${message.id}?raw=false&nodemailer=false&attachments=false`
      )
      .set('Authorization', authorization);
    t.is(exists.status, 200);
    t.is(exists.body.id, message.id);
    t.is(exists.body.nodemailer, undefined);
    t.is(exists.body.raw, undefined);

    t.is(get.callCount, 0);

    // the raw message or the attachments still read them
    const full = await api
      .get(`/v1/messages/${message.id}`)
      .set('Authorization', authorization);
    t.is(full.status, 200);
    t.is(full.body.nodemailer.attachments.length, 1);
    t.is(full.body.nodemailer.attachments[0].size, bytes('200KB'));
    t.is(get.callCount, 1);

    const raw = await api
      .get(`/v1/messages/${message.id}?attachments=false`)
      .set('Authorization', authorization);
    t.is(raw.status, 200);
    t.true(raw.body.raw.length > bytes('200KB'));
    t.is(get.callCount, 2);
  }
);

// (text over 300KB is stored apart from the message, like an attachment)
// serial: the spy counts the attachment reads of every request
test.serial(
  'a large text body is kept when attachments are left out',
  async (t) => {
    const { alias, domain, pass } = await createTestAlias(t);
    const authorization = createAliasAuth(`${alias.name}@${domain.name}`, pass);
    const text = 'A line of a long message body.\n'.repeat(15_000);
    await createMessageWithAttachment(t, authorization, { text });

    const get = sinon.spy(AttachmentStorage.prototype, 'get');
    t.teardown(() => get.restore());

    const res = await t.context.api
      .get('/v1/messages?raw=false&attachments=false')
      .set('Authorization', authorization);
    t.is(res.status, 200);
    t.is(res.body.length, 1);
    t.is(res.body[0].nodemailer.text.trim(), text.trim());
    t.is(res.body[0].nodemailer.attachments, undefined);
    // the text is read, the attachment is not
    t.is(get.callCount, 1);
  }
);

// (an inline attached message is stored apart, and shown as text)
test('an inline forwarded message is kept when attachments are left out', async (t) => {
  const { alias, domain, pass } = await createTestAlias(t);
  const authorization = createAliasAuth(`${alias.name}@${domain.name}`, pass);
  const res = await t.context.api
    .post('/v1/messages')
    .set('Authorization', authorization)
    .send({
      to: [{ address: 'test@example.com' }],
      subject: 'Forwarded Inline',
      text: 'Outer text',
      attachments: [
        {
          contentType: 'message/rfc822',
          contentDisposition: 'inline',
          content: [
            'From: sender@example.com',
            'Subject: Inner',
            '',
            'Inner body text'
          ].join('\r\n')
        }
      ]
    });
  t.is(res.status, 200);

  const urls = [
    `/v1/messages/${res.body.id}`,
    `/v1/messages/${res.body.id}?raw=false&attachments=false`
  ];
  const [full, withoutAttachments] = await Promise.all(
    urls.map((url) =>
      t.context.api.get(url).set('Authorization', authorization)
    )
  );
  t.is(full.status, 200);
  t.is(withoutAttachments.status, 200);
  t.regex(withoutAttachments.body.nodemailer.text, /Inner body text/);
  t.is(withoutAttachments.body.nodemailer.text, full.body.nodemailer.text);
  t.is(withoutAttachments.body.nodemailer.html, full.body.nodemailer.html);
});

// serial: it changes the size limit for every request while it runs
test.serial('the full listing size counts only what is rebuilt', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const authorization = createAliasAuth(`${alias.name}@${domain.name}`, pass);
  for (let i = 0; i < 2; i++) {
    await createMessageWithAttachment(t, authorization, {
      subject: `Listing Size ${i}`
    });
  }

  const original = env.API_MESSAGES_FULL_LIST_MAX_SIZE;
  // larger than the text of both messages, smaller than one attachment
  env.API_MESSAGES_FULL_LIST_MAX_SIZE = '100KB';
  let full;
  let withoutAttachments;
  try {
    full = await api.get('/v1/messages').set('Authorization', authorization);
    withoutAttachments = await api
      .get('/v1/messages?raw=false&attachments=false')
      .set('Authorization', authorization);
  } finally {
    env.API_MESSAGES_FULL_LIST_MAX_SIZE = original;
  }

  t.is(full.status, 200);
  t.is(full.headers['x-lightweight-fallback-count'], '1');

  t.is(withoutAttachments.status, 200);
  t.is(withoutAttachments.body.length, 2);
  t.is(withoutAttachments.headers['x-lightweight-fallback-count'], undefined);
  t.true(
    withoutAttachments.body.every(
      (message) => message.nodemailer.text.trim() === 'Body with attachment'
    )
  );
});

function captureListQueries(wsp) {
  const queries = [];
  const { request } = wsp;
  wsp.request = async function (payload, ...args) {
    const [operation, query] = (payload?.action === 'stmt' &&
      payload.stmt?.[0]) || [undefined, ''];
    if (operation === 'prepare' && /order by "(uid|_id)" desc/.test(query))
      queries.push({
        session: payload.session,
        query,
        values: payload.stmt[1][1]
      });
    return request.call(this, payload, ...args);
  };

  return {
    queries,
    restore() {
      wsp.request = request;
    }
  };
}

async function getIndexes(wsp, session) {
  return wsp.request({
    action: 'stmt',
    session,
    stmt: [
      [
        'prepare',
        `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'Messages' ORDER BY name`
      ],
      ['pluck'],
      ['all', {}]
    ]
  });
}

// (the indexes of a mailbox are checked after it is opened)
async function waitForIndexes(wsp, session, check) {
  for (let i = 0; i < 300; i++) {
    const names = await getIndexes(wsp, session);
    if (check(names)) return names;
    await delay(100);
  }

  return getIndexes(wsp, session);
}

const LIST_CREATED_AT_INDEXES = [
  'Messages_created_at',
  'Messages_mailbox_created_at'
];

//
// Lists are sorted by indexes every mailbox has, (mailbox, uid, modseq) for
// a folder and the primary key for all folders, so a list never reads every
// message of a large mailbox on the SQLite server and no index has to be
// built for it (a build holds the mailbox write lock, and each write of the
// SQLite server to it meanwhile blocks that server for every mailbox).
//
test('message lists are sorted with indexes every mailbox has and keep their order, pages and counts', async (t) => {
  const { api, wsp } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  // newest first, as listed
  const all = [];
  const inbox = [];
  const unreadInbox = [];
  for (let i = 0; i < 6; i++) {
    const folder = i % 3 === 2 ? 'Archive' : 'INBOX';
    const seen = i % 2 === 1;
    const res = await api
      .post('/v1/messages')
      .set('Authorization', auth)
      .send({
        folder,
        flags: seen ? ['\\Seen'] : [],
        to: [{ address: 'test@example.com' }],
        subject: `Sorted ${i}`,
        text: `Sorted ${i}`
      });
    t.is(res.status, 200);
    all.unshift(res.body.id);
    if (folder === 'INBOX') {
      inbox.unshift(res.body.id);
      if (!seen) unreadInbox.unshift(res.body.id);
    }
  }

  const capture = captureListQueries(wsp);
  try {
    const list = async (query) => {
      const res = await api
        .get(`/v1/messages?lightweight=true&${query}`)
        .set('Authorization', auth);
      t.is(res.status, 200);
      const { session, query: sql, values } = capture.queries.at(-1);
      const plan = await wsp.request({
        action: 'stmt',
        session,
        stmt: [
          ['prepare', `EXPLAIN QUERY PLAN ${sql}`],
          ['all', values]
        ]
      });
      return {
        res,
        ids: res.body.map((message) => message.id),
        plan: plan.map((row) => row.detail).join(' | '),
        session
      };
    };

    const first = await list('limit=4');
    const indexes = await waitForIndexes(wsp, first.session, (names) =>
      names.includes('Messages_mailbox_uid_modseq')
    );
    for (const name of LIST_CREATED_AT_INDEXES)
      t.false(indexes.includes(name), `indexes: ${indexes}`);

    const page1 = await list('limit=4');
    t.deepEqual(page1.ids, all.slice(0, 4));
    t.is(page1.res.headers['x-item-count'], '6');
    t.is(page1.res.headers['x-page-count'], '2');
    t.false(page1.plan.includes('TEMP B-TREE'), `plan: ${page1.plan}`);

    const page2 = await list('limit=4&page=2');
    t.deepEqual(page2.ids, all.slice(4));
    t.is(page2.res.headers['x-item-count'], '6');
    t.false(page2.plan.includes('TEMP B-TREE'), `plan: ${page2.plan}`);

    const folder = await list('folder=INBOX');
    t.deepEqual(folder.ids, inbox);
    t.is(folder.res.headers['x-item-count'], String(inbox.length));
    t.regex(folder.plan, /USING INDEX Messages_mailbox_uid_modseq\b/);
    t.false(folder.plan.includes('TEMP B-TREE'), `plan: ${folder.plan}`);

    const unread = await list('folder=INBOX&is_unread=true');
    t.deepEqual(unread.ids, unreadInbox);
    t.is(unread.res.headers['x-item-count'], String(unreadInbox.length));

    // past the last page
    const empty = await list('limit=4&page=3');
    t.deepEqual(empty.ids, []);
    t.is(empty.res.headers['x-item-count'], '6');

    // a folder that does not exist lists nothing
    const missing = await list('folder=Missing');
    t.deepEqual(missing.ids, []);
  } finally {
    capture.restore();
  }
});

//
// The (created_at) indexes earlier lists were sorted by are dropped when the
// mailbox schema is next checked.
//
test('a mailbox drops the old message list indexes', async (t) => {
  const { api, client, wsp } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  const created = await api
    .post('/v1/messages')
    .set('Authorization', auth)
    .send({
      to: [{ address: 'test@example.com' }],
      subject: 'Old indexes',
      text: 'Old indexes'
    });
  t.is(created.status, 200);

  const capture = captureListQueries(wsp);
  let session;
  try {
    const res = await api
      .get('/v1/messages?lightweight=true')
      .set('Authorization', auth);
    t.is(res.status, 200);
    ({ session } = capture.queries.at(-1));
  } finally {
    capture.restore();
  }

  await waitForIndexes(wsp, session, (names) =>
    names.includes('Messages_mailbox_uid_modseq')
  );
  for (const sql of [
    'CREATE INDEX "Messages_mailbox_created_at" ON "Messages" ("mailbox", "created_at")',
    'CREATE INDEX "Messages_created_at" ON "Messages" ("created_at")'
  ])
    await wsp.request({
      action: 'stmt',
      session,
      stmt: [
        ['prepare', sql],
        ['run', {}]
      ]
    });

  // (the next open checks the schema again)
  await client.del(`migrate_check:${alias.id}`);
  const res = await api
    .get('/v1/messages?lightweight=true')
    .set('Authorization', auth);
  t.is(res.status, 200);
  const indexes = await waitForIndexes(
    wsp,
    session,
    (names) => !names.some((name) => LIST_CREATED_AT_INDEXES.includes(name))
  );
  for (const name of LIST_CREATED_AT_INDEXES)
    t.false(indexes.includes(name), `indexes: ${indexes}`);
});

// serial: it changes the size limit for every request while it runs
test.serial(
  'full message lists rebuild many messages at once within the size limit',
  async (t) => {
    const { api, wsp } = t.context;
    const { alias, domain, pass } = await createTestAlias(t);
    const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

    for (let i = 0; i < 20; i++) {
      const res = await api
        .post('/v1/messages')
        .set('Authorization', auth)
        .send({
          to: [{ address: 'test@example.com' }],
          subject: `Concurrency ${i}`,
          text: `Concurrency ${i}`,
          attachments: [
            {
              filename: `file-${i}.txt`,
              content: `attachment ${i} `.repeat(200)
            }
          ]
        });
      t.is(res.status, 200);
    }

    // attachment reads in flight, each held for a moment
    let inFlight = 0;
    let maxInFlight = 0;
    let reads = 0;
    const { request } = wsp;
    wsp.request = async function (payload, ...args) {
      const query = payload?.action === 'stmt' ? payload.stmt?.[0]?.[1] : '';
      if (typeof query !== 'string' || !query.includes('from "Attachments"'))
        return request.call(this, payload, ...args);
      reads++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await delay(50);
        return await request.call(this, payload, ...args);
      } finally {
        inFlight--;
      }
    };

    const original = env.API_MESSAGES_FULL_LIST_MAX_SIZE;
    try {
      const full = await api
        .get('/v1/messages?limit=20')
        .set('Authorization', auth);
      t.is(full.status, 200);
      t.is(full.body.length, 20);
      t.is(full.headers['x-lightweight-fallback-count'], undefined);
      t.true(
        full.body.every(
          (message) => message.nodemailer.attachments.length === 1
        )
      );
      t.is(reads, 20);
      t.true(maxInFlight > 4, `${maxInFlight} attachment reads at once`);
      t.true(maxInFlight <= 16, `${maxInFlight} attachment reads at once`);

      // the size limit still decides how many are rebuilt
      const sizes = full.body.map((message) => message.size);
      env.API_MESSAGES_FULL_LIST_MAX_SIZE = `${
        sizes[0] + sizes[1] + sizes[2]
      }B`;
      reads = 0;
      const limited = await api
        .get('/v1/messages?limit=20')
        .set('Authorization', auth);
      t.is(limited.status, 200);
      t.is(limited.headers['x-lightweight-fallback-count'], '17');
      t.is(reads, 3);
      t.is(limited.body.filter((message) => message.raw).length, 3);
    } finally {
      env.API_MESSAGES_FULL_LIST_MAX_SIZE = original;
      wsp.request = request;
    }
  }
);

test('browsers can read the pagination and fallback headers of the API', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .get('/v1/messages')
    .set('Origin', 'https://example.com')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );
  t.is(res.status, 200);
  t.is(res.headers['access-control-allow-origin'], 'https://example.com');
  const exposed = new Set(
    (res.headers['access-control-expose-headers'] || '')
      .split(',')
      .map((header) => header.trim().toLowerCase())
  );
  for (const header of [
    'x-page-count',
    'x-page-current',
    'x-page-size',
    'x-item-count',
    'link',
    'x-lightweight-fallback-count'
  ])
    t.true(exposed.has(header), `${header} is exposed`);
});

//
// Folders Tests
//

test('folder message counts are read with one query for the whole page', async (t) => {
  const { api, wsp } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  for (const [folder, flags] of [
    ['INBOX', ['\\Seen']],
    ['INBOX', []],
    ['INBOX', []],
    ['Archive', []],
    ['Archive', ['\\Seen']]
  ]) {
    const res = await api
      .post('/v1/messages')
      .set('Authorization', auth)
      .send({
        folder,
        flags,
        to: [{ address: 'test@example.com' }],
        subject: 'Counted',
        text: 'Counted'
      });
    t.is(res.status, 200);
  }

  const empty = await api
    .post('/v1/folders')
    .set('Authorization', auth)
    .send({ path: 'Empty' });
  t.is(empty.status, 200);

  let messageQueries = 0;
  const { request } = wsp;
  wsp.request = async function (payload, ...args) {
    const query = payload?.action === 'stmt' ? payload.stmt?.[0]?.[1] : '';
    if (typeof query === 'string' && query.includes('from "Messages"'))
      messageQueries++;
    return request.call(this, payload, ...args);
  };

  let res;
  try {
    res = await api.get('/v1/folders').set('Authorization', auth);
  } finally {
    wsp.request = request;
  }

  t.is(res.status, 200);
  const byPath = Object.fromEntries(
    res.body.map((folder) => [folder.path, folder])
  );
  t.true(res.body.length > 3);
  t.is(byPath.INBOX.total, 3);
  t.is(byPath.INBOX.unseen_count, 2);
  t.is(byPath.Archive.total, 2);
  t.is(byPath.Archive.unseen_count, 1);
  t.is(byPath.Empty.total, 0);
  t.is(byPath.Empty.unseen_count, 0);
  t.is(messageQueries, 1);
});

// Setting up the default folders of a new mailbox can break off part way.
// The mailbox was then left with INBOX alone for good.
test.serial(
  'lists the default folders once a setup that broke off is done again',
  async (t) => {
    const { api } = t.context;
    const { alias, domain, pass } = await createTestAlias(t);
    const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

    // (every folder but INBOX fails to be stored)
    const { create } = Mailboxes;
    let failing = true;
    Mailboxes.create = function (doc, ...args) {
      if (failing && doc?.path && doc.path !== 'INBOX') {
        const err = new Error('database is locked');
        err.code = 'SQLITE_BUSY';
        return Promise.reject(err);
      }

      return create.call(this, doc, ...args);
    };

    t.teardown(() => {
      Mailboxes.create = create;
    });

    let res = await api.get('/v1/folders').set('Authorization', auth);
    t.is(res.status, 200);
    t.true(res.body.length < 2);

    failing = false;
    res = await api.get('/v1/folders').set('Authorization', auth);
    t.is(res.status, 200);
    t.deepEqual(res.body.map((folder) => folder.path).sort(), [
      'Archive',
      'Drafts',
      'INBOX',
      'Sent Mail',
      'Spam',
      'Trash'
    ]);
  }
);

test('fails folders list without auth', async (t) => {
  const { api } = t.context;
  const res = await api.get('/v1/folders');
  t.is(res.status, 401);
});

test('lists folders with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .get('/v1/folders')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  // Should return 200 with array (may include default folders)
  t.is(res.status, 200);
  t.true(Array.isArray(res.body));
});

test('creates and deletes folder with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const folderData = {
    // name: 'Test Folder',
    path: 'Test Folder'
    // subscribed: true
  };

  const res = await api
    .post('/v1/folders')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(folderData);

  // Should create folder successfully
  t.is(res.status, 200);
  t.is(res.body.object, 'folder');
  t.is(res.body.path, folderData.path);

  const deleteRes = await api
    .delete(`/v1/folders/${res.body.id}`)
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(deleteRes.status, 200);
  t.is(deleteRes.body.id, res.body.id);
});

//
// Authentication Tests
//

test('rejects invalid alias credentials', async (t) => {
  const { api } = t.context;

  const res = await api
    .get('/v1/contacts')
    .set(
      'Authorization',
      createAliasAuth('invalid@example.com', 'wrong-password')
    );

  t.is(res.status, 401);
});

test('rejects malformed auth header', async (t) => {
  const { api } = t.context;

  const res = await api
    .get('/v1/contacts')
    .set('Authorization', 'Bearer invalid-token');

  t.is(res.status, 401);
});

test('rejects missing auth header', async (t) => {
  const { api } = t.context;

  const res = await api.get('/v1/contacts');

  t.is(res.status, 401);
});

//
// Pagination Tests
//

test('contacts list supports pagination', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create multiple contacts for pagination testing
  for (let i = 0; i < 4; i++) {
    t.log(`Creating contact ${i + 1}...`);
    await api
      .post('/v1/contacts')
      .set(
        'Authorization',
        createAliasAuth(`${alias.name}@${domain.name}`, pass)
      )
      .send({
        full_name: `Test Contact ${i}`,
        emails: [{ value: `test${i}@example.com`, type: 'INTERNET' }]
      });
  }

  // Test first page
  const res1 = await api
    .get('/v1/contacts?page=1&limit=10')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res1.status, 200);
  t.is(res1.body.length, 4); // All 4 contacts fit on page 1
  t.truthy(res1.headers['x-page-count']);
  t.truthy(res1.headers['x-page-current']);
  t.truthy(res1.headers['x-page-size']);
  t.truthy(res1.headers['x-item-count']);

  // Test second page
  const res2 = await api
    .get('/v1/contacts?page=2&limit=10')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res2.status, 200);
  t.is(res2.body.length, 0); // No contacts on page 2 (only 4 total)
});

test('messages list supports pagination and filtering', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create multiple messages for pagination testing
  for (let i = 0; i < 3; i++) {
    t.log(`Creating message ${i + 1}...`);
    const res = await api
      .post('/v1/messages')
      .set(
        'Authorization',
        createAliasAuth(`${alias.name}@${domain.name}`, pass)
      )
      .send({
        to: [{ address: 'test@example.com' }],
        subject: `Test Message ${i}`,
        text: `This is test message ${i}`,
        flags: i % 2 === 0 ? ['\\Seen'] : []
      });
    t.is(res.status, 200);
    t.log(res.headers['x-response-time']);
  }

  // Fetch list x-response-time
  for (let i = 0; i < 3; i++) {
    const res = await api
      .get('/v1/messages')
      .set(
        'Authorization',
        createAliasAuth(`${alias.name}@${domain.name}`, pass)
      );
    t.is(res.status, 200);
    t.log(res.headers['x-response-time']);
  }

  // Test pagination
  const res1 = await api
    .get('/v1/messages?page=1&limit=5')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res1.status, 200);
  t.is(res1.body.length, 3);
  t.truthy(res1.headers['x-page-count']);

  // Test filtering unread messages
  const res2 = await api
    .get('/v1/messages?is_unread=true')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res2.status, 200);
  t.true(res2.body.every((msg) => msg.is_unread === true));
});

test('messages have is_encrypted field in response', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create a plain (non-encrypted) message
  const res = await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'test@example.com' }],
      subject: 'Plain Message',
      text: 'This is a plain text message'
    });

  t.is(res.status, 200);
  t.is(res.body.object, 'message');
  // non-encrypted message should have is_encrypted = false
  t.is(res.body.is_encrypted, false);
});

test('messages list supports ?is_encrypted filter', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create a few plain messages
  for (let i = 0; i < 2; i++) {
    const res = await api
      .post('/v1/messages')
      .set(
        'Authorization',
        createAliasAuth(`${alias.name}@${domain.name}`, pass)
      )
      .send({
        to: [{ address: 'test@example.com' }],
        subject: `Plain Message ${i}`,
        text: `This is plain message ${i}`
      });
    t.is(res.status, 200);
  }

  // Filter for encrypted messages (should be empty since none are encrypted)
  const encryptedRes = await api
    .get('/v1/messages?is_encrypted=true')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(encryptedRes.status, 200);
  t.is(encryptedRes.body.length, 0);

  // Filter for non-encrypted messages (should return all)
  const nonEncryptedRes = await api
    .get('/v1/messages?is_encrypted=false')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(nonEncryptedRes.status, 200);
  t.is(nonEncryptedRes.body.length, 2);
  t.true(nonEncryptedRes.body.every((msg) => msg.is_encrypted === false));
});

test('calendars list supports pagination', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create multiple calendars for pagination testing
  for (let i = 0; i < 4; i++) {
    t.log(`Creating calendar ${i + 1}...`);
    await api
      .post('/v1/calendars')
      .set(
        'Authorization',
        createAliasAuth(`${alias.name}@${domain.name}`, pass)
      )
      .send({
        name: `Test Calendar ${i}`,
        description: `Description for calendar ${i}`,
        color: '#0066ff'
      });
  }

  // Test pagination
  const res = await api
    .get('/v1/calendars?page=1&limit=5')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.is(res.body.length, 4);
  t.truthy(res.headers['x-page-count']);
  t.truthy(res.headers['x-item-count']);
});

test('folders list supports pagination and filtering', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create multiple folders for pagination testing
  for (let i = 0; i < 4; i++) {
    t.log(`Creating folder ${i + 1}...`);
    await api
      .post('/v1/folders')
      .set(
        'Authorization',
        createAliasAuth(`${alias.name}@${domain.name}`, pass)
      )
      .send({
        path: `TestFolder${i}`
        // subscribed: i % 2 === 0
      });
  }

  // Test pagination
  const res1 = await api
    .get('/v1/folders?page=1&limit=5')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res1.status, 200);
  t.is(res1.body.length, 5);
  t.truthy(res1.headers['x-page-count']);

  // Test filtering subscribed folders
  const res2 = await api
    .get('/v1/folders?subscribed=true')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res2.status, 200);
  t.true(res2.body.every((folder) => folder.subscribed === true));
});

//
// Error Handling Tests
//

test('contacts create validates required fields', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .post('/v1/contacts')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({}); // Empty body

  t.is(res.status, 400);
  t.truthy(res.body.message);
});

test('messages create validates fields', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({ attachments: true });

  t.is(res.status, 400);
  t.truthy(res.body.message);
});

test('creates message with single label as string', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const messageData = {
    to: [falso.randEmail()],
    subject: 'Test Message with Label',
    text: 'This message has a single label',
    labels: 'work'
  };

  const res = await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(messageData);

  t.is(res.status, 200);
  t.is(res.body.object, 'message');
  t.true(Array.isArray(res.body.labels));
  t.is(res.body.labels.length, 1);
  t.is(res.body.labels[0], 'work');
});

test('creates message with multiple labels as array', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const messageData = {
    to: [falso.randEmail()],
    subject: 'Test Message with Multiple Labels',
    text: 'This message has multiple labels',
    labels: ['work', 'important', 'follow-up']
  };

  const res = await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(messageData);

  t.is(res.status, 200);
  t.is(res.body.object, 'message');
  t.true(Array.isArray(res.body.labels));
  t.is(res.body.labels.length, 3);
  t.deepEqual(res.body.labels, ['work', 'important', 'follow-up']);
});

test('normalizes labels to lowercase', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const messageData = {
    to: [falso.randEmail()],
    subject: 'Test Message with Mixed Case Labels',
    text: 'Labels should be normalized',
    labels: ['Work', 'IMPORTANT', 'Follow-Up']
  };

  const res = await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(messageData);

  t.is(res.status, 200);
  t.deepEqual(res.body.labels, ['work', 'important', 'follow-up']);
});

test('removes duplicate labels', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const messageData = {
    to: [falso.randEmail()],
    subject: 'Test Message with Duplicate Labels',
    text: 'Duplicates should be removed',
    labels: ['work', 'work', 'important', 'Work']
  };

  const res = await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(messageData);

  t.is(res.status, 200);
  t.is(res.body.labels.length, 2);
  t.deepEqual(res.body.labels, ['work', 'important']);
});

test('enforces max 10 labels limit', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const messageData = {
    to: [falso.randEmail()],
    subject: 'Test Message with Too Many Labels',
    text: 'Should be limited to 10 labels',
    labels: [
      'label1',
      'label2',
      'label3',
      'label4',
      'label5',
      'label6',
      'label7',
      'label8',
      'label9',
      'label10',
      'label11',
      'label12'
    ]
  };

  const res = await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(messageData);

  t.is(res.status, 200);
  t.is(res.body.labels.length, 10);
});

test('filters out invalid label keywords', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const messageData = {
    to: [falso.randEmail()],
    subject: 'Test Message with Invalid Labels',
    text: 'Invalid labels should be filtered',
    labels: [
      'valid-label',
      '',
      '   ',
      'another-valid',
      '!invalid',
      'good_label'
    ]
  };

  const res = await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send(messageData);

  t.is(res.status, 200);
  t.is(res.body.labels.length, 3);
  t.deepEqual(res.body.labels, ['valid-label', 'another-valid', 'good_label']);
});

test('updates message labels', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create message
  const createRes = await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [falso.randEmail()],
      subject: 'Test Message for Label Update',
      text: 'This message will have its labels updated',
      labels: ['initial-label']
    });

  t.is(createRes.status, 200);
  t.deepEqual(createRes.body.labels, ['initial-label']);

  // Update labels
  const updateRes = await api
    .put(`/v1/messages/${createRes.body.id}`)
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      labels: ['updated', 'new-labels']
    });

  t.is(updateRes.status, 200);
  t.is(updateRes.body.labels.length, 2);
  t.deepEqual(updateRes.body.labels, ['updated', 'new-labels']);
});

test('updates message with single label as string', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create message
  const createRes = await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [falso.randEmail()],
      subject: 'Test Message',
      text: 'Test'
    });

  t.is(createRes.status, 200);

  // Update with single label
  const updateRes = await api
    .put(`/v1/messages/${createRes.body.id}`)
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      labels: 'single-label'
    });

  t.is(updateRes.status, 200);
  t.deepEqual(updateRes.body.labels, ['single-label']);
});

test('clears message labels with empty array', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create message with labels
  const createRes = await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [falso.randEmail()],
      subject: 'Test Message',
      text: 'Test',
      labels: ['work', 'important']
    });

  t.is(createRes.status, 200);
  t.is(createRes.body.labels.length, 2);

  // Clear labels
  const updateRes = await api
    .put(`/v1/messages/${createRes.body.id}`)
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      labels: []
    });

  t.is(updateRes.status, 200);
  t.is(updateRes.body.labels.length, 0);
});

test('updates flags with the current folder without moving the message', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  const createRes = await api
    .post('/v1/messages')
    .set('Authorization', auth)
    .send({
      to: [falso.randEmail()],
      subject: 'Flag with folder',
      text: 'Test'
    });
  t.is(createRes.status, 200);

  // (over quota)
  await Aliases.findByIdAndUpdate(alias._id, {
    $set: { storage_used: bytes('1TB') }
  });

  const updateRes = await api
    .put(`/v1/messages/${createRes.body.id}`)
    .set('Authorization', auth)
    .send({ flags: ['\\Seen'], folder: createRes.body.folder_path });

  t.is(updateRes.status, 200);
  t.deepEqual(updateRes.body.flags, ['\\Seen']);
  t.is(updateRes.body.folder_path, createRes.body.folder_path);
  t.is(updateRes.body.uid, createRes.body.uid);
});

test('moves a message to Trash while over quota', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  const createRes = await api
    .post('/v1/messages')
    .set('Authorization', auth)
    .send({
      to: [falso.randEmail()],
      subject: 'Delete over quota',
      text: 'Test'
    });
  t.is(createRes.status, 200);

  await Aliases.findByIdAndUpdate(alias._id, {
    $set: { storage_used: bytes('1TB') }
  });

  const updateRes = await api
    .put(`/v1/messages/${createRes.body.id}`)
    .set('Authorization', auth)
    .send({ folder: 'Trash' });
  t.is(updateRes.status, 200);
  t.is(updateRes.body.folder_path, 'Trash');

  // a folder that does not exist is still not created
  const createFolderRes = await api
    .put(`/v1/messages/${createRes.body.id}`)
    .set('Authorization', auth)
    .send({ folder: 'New folder' });
  t.is(createFolderRes.status, 403);
});

test('update with ?lightweight=true returns metadata only', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  const createRes = await api
    .post('/v1/messages')
    .set('Authorization', auth)
    .send({
      to: [falso.randEmail()],
      subject: 'Lightweight update',
      text: 'Test'
    });
  t.is(createRes.status, 200);

  const updateRes = await api
    .put(`/v1/messages/${createRes.body.id}?lightweight=true`)
    .set('Authorization', auth)
    .send({ flags: ['\\Flagged'] });

  t.is(updateRes.status, 200);
  t.deepEqual(updateRes.body.flags, ['\\Flagged']);
  t.is(updateRes.body.subject, 'Lightweight update');
  t.is(updateRes.body.nodemailer, undefined);
  t.is(updateRes.body.raw, undefined);
});

test('calendars create validates required fields', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .post('/v1/calendars')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({}); // Empty body

  t.is(res.status, 400);
  t.truthy(res.body.message);
});

test('folders create validates required fields', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .post('/v1/folders')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({}); // Empty body

  t.is(res.status, 400);
  t.truthy(res.body.message);
});

//
// Update and Delete Tests
//

test('messages update with folder change', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create folder first
  const folderRes = await api
    .post('/v1/folders')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      path: 'TestFolder'
    });

  t.is(folderRes.status, 200);
  t.is(folderRes.body.path, 'TestFolder');

  // Update folder name
  const renameFolderRes = await api
    .put(`/v1/folders/${folderRes.body.id}`)
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      path: 'TestFolderRenamed'
    });

  t.is(renameFolderRes.status, 200);
  t.is(renameFolderRes.body.path, 'TestFolderRenamed');

  // Create message
  const createRes = await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'folder@example.com' }],
      subject: 'Folder Test Message',
      text: 'This message will be moved'
    });

  t.is(createRes.status, 200);
  t.is(createRes.body.folder_path, 'INBOX');

  // Move message to folder
  const updateRes = await api
    .put(`/v1/messages/${createRes.body.id}`)
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      folder: 'TestFolderRenamed'
    });

  t.is(updateRes.status, 200);
  t.is(updateRes.body.folder_path, 'TestFolderRenamed');
});

test('delete operations work correctly', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create and delete contact
  const contactRes = await api
    .post('/v1/contacts')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      full_name: 'Delete Test Contact',
      emails: [{ value: 'delete@example.com', type: 'INTERNET' }]
    });

  t.is(contactRes.status, 200);

  const deleteRes = await api
    .delete(`/v1/contacts/${contactRes.body.id}`)
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(deleteRes.status, 200);

  // Verify contact is deleted
  const retrieveRes = await api
    .get(`/v1/contacts/${contactRes.body.id}`)
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(retrieveRes.status, 404);
});

//
// Invalid ID Tests
//

test('invalid contact ID returns 404', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .get('/v1/contacts/invalid-id')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 404);
});

test('invalid message ID returns 400', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .get('/v1/messages/invalid-id')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 400);
});

test('non-existent contact returns 404', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .get(`/v1/contacts/${new ObjectID()}`)
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 404);
});

//
// Pagination Edge Cases
//

test('pagination handles empty results', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .get('/v1/contacts?page=1&limit=10')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.is(res.body.length, 0);
  t.is(res.headers['x-page-count'], '1');
  t.is(res.headers['x-item-count'], '0');
});

test('pagination handles large page numbers', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create one contact
  await api
    .post('/v1/contacts')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      full_name: 'Single Contact',
      emails: [{ value: 'single@example.com', type: 'INTERNET' }]
    });

  // Request page 10 (beyond available data)
  const res = await api
    .get('/v1/contacts?page=10&limit=10')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.is(res.body.length, 0);
  t.is(res.headers['x-page-count'], '1');
  t.is(res.headers['x-item-count'], '1');
});

//
// Advanced Search Tests
//

test('messages search by subject', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create messages with different subjects
  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'test@example.com' }],
      subject: 'Important Meeting Tomorrow',
      text: 'Please attend the meeting'
    });

  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'test@example.com' }],
      subject: 'Project Update',
      text: 'Status report attached'
    });

  // Search by subject
  const res = await api
    .get('/v1/messages?subject=meeting')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.is(res.body.length, 1);
  t.true(res.body[0].subject.toLowerCase().includes('meeting'));
});

test('messages search by body content', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create messages with different body content
  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'test@example.com' }],
      subject: 'Test Message 1',
      text: 'This message contains important information about the quarterly report'
    });

  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'test@example.com' }],
      subject: 'Test Message 2',
      text: 'This is just a regular update message'
    });

  // Search by body content
  const res = await api
    .get('/v1/messages?body=quarterly')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.is(res.body.length, 1);
  t.true(res.body[0].subject.includes('Test Message 1'));
});

test('messages search by sender', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create messages from different senders
  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'test@example.com' }],
      from: 'john.doe@company.com',
      subject: 'Message from John',
      text: 'Hello from John'
    });

  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'test@example.com' }],
      from: 'jane.smith@company.com',
      subject: 'Message from Jane',
      text: 'Hello from Jane'
    });

  // Search by sender
  const res = await api
    .get('/v1/messages?from=john.doe')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.is(res.body.length, 1);
  t.true(res.body[0].subject.includes('John'));
});

test('messages search by recipient', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create messages to different recipients
  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'sales@company.com' }],
      subject: 'Sales Inquiry',
      text: 'Question about pricing'
    });

  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'support@company.com' }],
      subject: 'Support Request',
      text: 'Need help with setup'
    });

  // Search by recipient
  const res = await api
    .get('/v1/messages?to=sales')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.is(res.body.length, 1);
  t.true(res.body[0].subject.includes('Sales'));
});

test('messages general search across multiple fields', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create messages with search term in different fields
  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'test@example.com' }],
      subject: 'Project Alpha Update',
      text: 'Status report for the project'
    });

  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'test@example.com' }],
      from: 'alpha.team@company.com',
      subject: 'Weekly Report',
      text: "This week's progress"
    });

  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'test@example.com' }],
      subject: 'Unrelated Message',
      text: 'Nothing to do with the search term'
    });

  // General search should find messages with "alpha" in subject or from field
  const res = await api
    .get('/v1/messages?search=alpha')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.is(res.body.length, 2);
});

test('messages search with date range', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create a message
  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'test@example.com' }],
      subject: 'Recent Message',
      text: 'This is a recent message'
    });

  // Search with date range (last 24 hours)
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

  const res = await api
    .get(`/v1/messages?since=${yesterday}&before=${tomorrow}`)
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.true(res.body.length > 0);
});

test('messages search by size range', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create messages of different sizes
  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'test@example.com' }],
      subject: 'Short',
      text: 'Hi'
    });

  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'test@example.com' }],
      subject: 'Long Message',
      text: 'This is a much longer message with lots of content that should make it larger than the minimum size filter we will apply in our test case.'
    });

  // Search by minimum size
  const res = await api
    .get('/v1/messages?min_size=100')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  // Should find the longer message
  t.true(res.body.some((msg) => msg.subject === 'Long Message'));
});

test('messages search with has_attachments filter', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create message without attachments
  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'test@example.com' }],
      subject: 'No Attachments',
      text: 'Simple text message'
    });

  // Search for messages with attachments (should be empty)
  const res = await api
    .get('/v1/messages?has_attachments=true')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.is(res.body.length, 0);

  // Search for messages without attachments
  const res2 = await api
    .get('/v1/messages?has_attachments=false')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res2.status, 200);
  t.true(res2.body.length > 0);
});

test('messages search with multiple filters combined', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create multiple messages
  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'test@example.com' }],
      from: 'important@company.com',
      subject: 'Important Project Update',
      text: 'This is an important update about the project status'
    });

  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'test@example.com' }],
      from: 'other@company.com',
      subject: 'Project Update',
      text: 'Regular update'
    });

  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'test@example.com' }],
      from: 'important@company.com',
      subject: 'Other Topic',
      text: 'Different subject matter'
    });

  // Search with multiple filters: from specific sender AND subject contains "project"
  const res = await api
    .get('/v1/messages?from=important&subject=project')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.is(res.body.length, 1);
  t.true(res.body[0].subject.includes('Important Project Update'));
});

test('messages search with q parameter (alias for search)', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create a message
  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'test@example.com' }],
      subject: 'Quarterly Report',
      text: 'Financial data for Q4'
    });

  // Search using 'q' parameter
  const res = await api
    .get('/v1/messages?q=quarterly')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.is(res.body.length, 1);
  t.true(res.body[0].subject.includes('Quarterly'));
});

test('messages search case insensitive', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create a message with mixed case
  await api
    .post('/v1/messages')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      to: [{ address: 'test@example.com' }],
      subject: 'URGENT: Action Required',
      text: 'Please respond ASAP'
    });

  // Search with lowercase should still find the message
  const res = await api
    .get('/v1/messages?subject=urgent')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.is(res.body.length, 1);
  t.true(res.body[0].subject.includes('URGENT'));
});

test('messages search with empty results', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Search for something that doesn't exist
  const res = await api
    .get('/v1/messages?subject=nonexistent')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.is(res.body.length, 0);
  t.is(res.headers['x-item-count'], '0');
  t.is(res.headers['x-page-count'], '1');
});

test('messages search with pagination', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  // Create multiple messages with same search term
  for (let i = 0; i < 4; i++) {
    t.log(`Creating message ${i + 1}...`);
    await api
      .post('/v1/messages')
      .set(
        'Authorization',
        createAliasAuth(`${alias.name}@${domain.name}`, pass)
      )
      .send({
        to: [{ address: 'test@example.com' }],
        subject: `Test Message ${i}`,
        text: 'This message contains the word searchable'
      });
  }

  // Search with pagination
  const res = await api
    .get('/v1/messages?body=searchable&page=1&limit=10')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res.status, 200);
  t.is(res.body.length, 4); // All 4 messages fit on page 1
  t.truthy(res.headers['x-page-count']);
  t.truthy(res.headers['x-item-count']);

  // Check second page
  const res2 = await api
    .get('/v1/messages?body=searchable&page=2&limit=10')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  t.is(res2.status, 200);
  t.is(res2.body.length, 0); // No remaining messages (4 total, all fit on page 1)
});

//
// Header searches match a literal term with LIKE (see
// app/controllers/api/v1/messages.js): wildcards in the term are literal,
// matching is case-insensitive for non-ASCII characters too, and a header
// that cannot be decoded to valid UTF-8 (which made the REGEXP operator fail
// every header search of the mailbox with "utf8 err") does not break them.
//
test('messages header searches are literal, case-insensitive and tolerate undecodable headers', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  const messages = [
    {
      // a truncated UTF-16 encoded-word decodes to a lone surrogate, which
      // is stored as a JSON escape and extracted by SQLite as invalid UTF-8
      subject: '=?UTF-16BE?B?2D0=?=',
      from: '=?UTF-16BE?B?2D0=?= <broken@example.com>',
      to: 'someone@example.com'
    },
    {
      subject: 'Quarterly report',
      from: `${libmime.encodeWord('Émile 100% Sûr')} <emile@example.com>`,
      to: 'team_lead@example.com',
      listId: 'Dev List <dev-list.example.com>'
    },
    {
      subject: 'Report: lunch',
      from: 'Pat <pat@example.com>',
      to: 'teamXlead@example.com'
    }
  ];

  const ids = [];
  for (const message of messages) {
    const raw = [
      'MIME-Version: 1.0',
      `Date: ${new Date().toUTCString()}`,
      `From: ${message.from}`,
      `To: ${message.to}`,
      `Subject: ${message.subject}`,
      message.listId ? `List-Id: ${message.listId}` : undefined,
      'Content-Type: text/plain; charset=UTF-8',
      '',
      'body'
    ]
      .filter(Boolean)
      .join('\r\n');
    const res = await api
      .post('/v1/messages')
      .set('Authorization', auth)
      .send({ raw, folder: 'INBOX' });
    t.is(res.status, 200, `${message.subject}: ${JSON.stringify(res.body)}`);
    ids.push(res.body.id);
  }

  const list = async (query) => {
    const res = await api
      .get(`/v1/messages?${query}`)
      .set('Authorization', auth);
    t.is(res.status, 200, `${query}: ${JSON.stringify(res.body)}`);
    return res.body.map((message) => message.id).sort();
  };

  // the mailbox holds an undecodable header: every search still works
  t.deepEqual(await list('from=broken'), [ids[0]]);

  // non-ASCII case folding, and `%` matches literally
  t.deepEqual(await list(`from=${encodeURIComponent('ÉMILE 100%')}`), [ids[1]]);
  t.deepEqual(await list(`from=${encodeURIComponent('100% sûr')}`), [ids[1]]);

  // `_` matches literally (it would match any character otherwise)
  t.deepEqual(await list(`to=${encodeURIComponent('team_lead')}`), [ids[1]]);
  t.deepEqual(await list(`to=${encodeURIComponent('teamxlead')}`), [ids[2]]);

  // key:value and value-only header searches
  t.deepEqual(
    await list(`headers=${encodeURIComponent('list-id:DEV-LIST.example.com')}`),
    [ids[1]]
  );
  // (a value with a colon)
  t.deepEqual(
    await list(`headers=${encodeURIComponent('Subject: Report: lunch')}`),
    [ids[2]]
  );
  t.deepEqual(
    await list(`headers=${encodeURIComponent('broken@example.com')}`),
    [ids[0]]
  );

  // a general search across headers and text
  t.deepEqual(await list(`search=${encodeURIComponent('pat@example.com')}`), [
    ids[2]
  ]);

  // no match yields an empty page, not an error
  t.deepEqual(await list('from=nobody'), []);
  t.deepEqual(await list(`headers=${encodeURIComponent('list-id:%')}`), []);
});

//
// The SQLite REGEXP extension rejects a query when one scanned text/header
// value is not valid UTF-8.  Every API list filter must therefore turn a
// literal user query into a separate LIKE ID lookup, never a `$regex` passed
// to json-sql-enhanced.  This test covers the exact generic-search fallback
// that previously emitted `text REGEXP $p2`, plus the other message fields.
//
test('messages literal searches never emit SQLite REGEXP statements', async (t) => {
  const { api, wsp } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);
  const messageId = 'literal-search-100-percent@example.com';

  const raw = [
    'MIME-Version: 1.0',
    `Date: ${new Date().toUTCString()}`,
    'From: sender@example.com',
    'To: recipient@example.com',
    `Message-ID: <${messageId}>`,
    'Subject: Literal Search 100% _ Marker',
    'Content-Type: text/plain; charset=UTF-8',
    '',
    'The body contains literal 100% _ marker.'
  ].join('\r\n');
  const created = await api
    .post('/v1/messages')
    .set('Authorization', auth)
    .send({ raw, folder: 'INBOX' });
  t.is(created.status, 200);

  const statements = [];
  const { request } = wsp;
  wsp.request = async function (payload, ...args) {
    if (payload?.action === 'stmt') {
      for (const operation of payload.stmt || []) {
        if (operation?.[0] === 'prepare' && typeof operation[1] === 'string')
          statements.push(operation[1]);
      }
    }

    return request.call(this, payload, ...args);
  };

  try {
    for (const query of [
      `subject=${encodeURIComponent('100% _ marker')}`,
      `body=${encodeURIComponent('100% _ marker')}`,
      `text=${encodeURIComponent('100% _ marker')}`,
      `message_id=${encodeURIComponent(messageId)}`,
      `search=${encodeURIComponent(`<${messageId}>`)}`
    ]) {
      const result = await api
        .get(`/v1/messages?${query}`)
        .set('Authorization', auth);
      t.is(result.status, 200, `${query}: ${JSON.stringify(result.body)}`);
      t.true(
        result.body.some((message) => message.id === created.body.id),
        `expected the literal query to return the created message: ${query}`
      );
    }
  } finally {
    wsp.request = request;
  }

  t.true(statements.some((statement) => statement.includes(' LIKE ')));
  t.false(statements.some((statement) => /\bregexp\b/i.test(statement)));
});

test('messages search refuses a result set larger than the query can hold', async (t) => {
  const { api, wsp } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  await api
    .post('/v1/messages')
    .set('Authorization', auth)
    .send({
      to: [{ address: 'test@example.com' }],
      from: 'someone@company.com',
      subject: 'Message',
      text: 'Hello'
    });

  //
  // every matched ID becomes a bound variable of the listing query, which
  // SQLite caps at 32766: pretend the header lookup matched more than that
  //
  const { request } = wsp;
  wsp.request = async function (payload, ...args) {
    if (
      payload?.action === 'stmt' &&
      typeof payload.stmt?.[0]?.[1] === 'string' &&
      payload.stmt[0][1].includes('json_each(Messages.headers)')
    )
      return Array.from({ length: 30001 }, () => new ObjectID().toString());
    return request.call(this, payload, ...args);
  };

  try {
    const res = await api
      .get('/v1/messages?from=someone')
      .set('Authorization', auth);
    t.is(res.status, 400);
    t.true(res.body.message.includes('too many messages'));
  } finally {
    wsp.request = request;
  }

  // a search within the limit is unaffected
  const res = await api
    .get('/v1/messages?from=someone')
    .set('Authorization', auth);
  t.is(res.status, 200);
  t.is(res.body.length, 1);
});

//
// Account Tests
//

test('retrieves alias account information with alias auth', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .get('/v1/account')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );

  // Should return 200 with alias account information
  t.is(res.status, 200);
  t.is(res.body.object, 'alias');
  t.is(res.body.name, alias.name);
  t.is(res.body.email, `${alias.name}@${domain.name}`);
  t.is(res.body.domain_id, domain.id);
  t.is(res.body.domain_name, domain.name);
  t.true(typeof res.body.storage_used === 'number');
  t.true(typeof res.body.storage_quota === 'number');
  t.true(res.body.storage_quota > 0);
  t.is(res.body.has_imap, true);
  t.true(typeof res.body.has_pgp === 'boolean');
  t.true(typeof res.body.locale === 'string');
  t.true(typeof res.body.created_at === 'string');
  t.true(typeof res.body.updated_at === 'string');
});

test('fails to retrieve account without auth', async (t) => {
  const { api } = t.context;
  const res = await api.get('/v1/account');
  t.is(res.status, 401);
});

//
// Security: query fields that reach the SQLite query builder must be strings.
// A JSON object such as `{ "$eq": { "expression": "1 OR 1" } }` as a value in
// a condition was written into the SQL text verbatim by json-sql-enhanced, so
// these endpoints now reject a non-string where they build a query from one.
//
test('calendars create rejects an object calendar_id', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  // a calendar already exists, so a vulnerable build would answer 409
  await api.post('/v1/calendars').set('Authorization', auth).send({
    name: 'Probe'
  });

  const res = await api
    .post('/v1/calendars')
    .set('Authorization', auth)
    .send({ name: 'Other', calendar_id: { $eq: { expression: '1 OR 1' } } });

  t.is(res.status, 400);
});

test('calendars create rejects an object name', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  await api.post('/v1/calendars').set('Authorization', auth).send({
    name: 'Probe'
  });

  const res = await api
    .post('/v1/calendars')
    .set('Authorization', auth)
    .send({ name: { $eq: { expression: '1 OR 1' } } });

  t.is(res.status, 400);
});

test('calendar events create rejects an object calendar_id', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  const res = await api
    .post('/v1/calendar-events')
    .set('Authorization', auth)
    .send({
      calendar_id: { $eq: { expression: '1 OR 1' } },
      ical: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:x\r\nDTSTART:20260101T000000Z\r\nEND:VEVENT\r\nEND:VCALENDAR'
    });

  t.is(res.status, 400);
});

test('calendar events create rejects an object event_id', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  const calendarRes = await api
    .post('/v1/calendars')
    .set('Authorization', auth)
    .send({ name: 'Test Calendar' });

  const res = await api
    .post('/v1/calendar-events')
    .set('Authorization', auth)
    .send({
      calendar_id: calendarRes.body.id,
      event_id: { $eq: { expression: '1 OR 1' } },
      ical: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:x\r\nDTSTART:20260101T000000Z\r\nEND:VEVENT\r\nEND:VCALENDAR'
    });

  t.is(res.status, 400);
});

test('calendar and calendar event ids sent as null are generated', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  // (as generated API clients send an optional field that was not set)
  const calendarRes = await api
    .post('/v1/calendars')
    .set('Authorization', auth)
    .send({ name: 'Null Calendar', calendar_id: null });
  t.is(calendarRes.status, 200, `${calendarRes.text}`);
  t.truthy(calendarRes.body.id);

  const res = await api
    .post('/v1/calendar-events')
    .set('Authorization', auth)
    .send({
      calendar_id: calendarRes.body.id,
      event_id: null,
      ical: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:null-id\r\nDTSTART:20260101T000000Z\r\nEND:VEVENT\r\nEND:VCALENDAR'
    });
  t.is(res.status, 200, `${res.text}`);
  t.truthy(res.body.id);
});

//
// A client sending many requests at once is refused with 429 once too many
// of its sign-ins are being verified. Each refusal used to be logged three
// times as an error (and stored), so flooding us cost far more than it cost
// the client. (Different passwords: the same one is only verified once.)
//
test.serial(
  'sign-ins refused while others are in progress are not logged as errors',
  async (t) => {
    const { api } = t.context;
    const { alias, domain, pass } = await createTestAlias(t);

    // (pre hooks run when the error is logged, before the response is sent)
    const errors = [];
    let capturing = true;
    for (const level of ['error', 'fatal'])
      logger.pre(level, (err, message, meta) => {
        const text = `${err?.message || ''} ${message || ''}`;
        if (capturing && /authentication attempts/.test(text))
          errors.push(text);
        return [err, message, meta];
      });

    const { smtpLimitAuth } = config;
    config.smtpLimitAuth = 1;
    t.teardown(() => {
      capturing = false;
      config.smtpLimitAuth = smtpLimitAuth;
    });

    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        api
          .get('/v1/contacts')
          .set(
            'Authorization',
            createAliasAuth(`${alias.name}@${domain.name}`, `${pass}-${i}`)
          )
      )
    );
    const refused = responses.filter((res) => res.status === 429);
    t.true(
      refused.length > 0,
      `${responses.map((res) => res.status).join(',')}`
    );
    // (and each says when to try again)
    for (const res of refused) t.true(Number(res.headers['retry-after']) > 0);
    t.deepEqual(errors, []);
  }
);

//
// Mail clients open several connections at once, and DAV and API clients
// send their credentials with every request, so the same login arrives many
// times before the first one is cached. Each one used to be verified, and
// once the limit of attempts in progress was taken the rest were refused.
//
test.serial(
  'parallel sign-ins with the same password are verified once and all succeed',
  async (t) => {
    const { api } = t.context;
    const { alias, domain, pass } = await createTestAlias(t);
    const username = `${alias.name}@${domain.name}`;

    const { smtpLimitAuth } = config;
    config.smtpLimitAuth = 1;
    t.teardown(() => {
      config.smtpLimitAuth = smtpLimitAuth;
    });

    const get = (password) =>
      api
        .get('/v1/contacts')
        .set('Authorization', createAliasAuth(username, password));

    let responses;
    const count = await countVerifications(async () => {
      responses = await Promise.all(Array.from({ length: 8 }, () => get(pass)));
    });
    t.deepEqual(
      responses.map((res) => res.status),
      Array.from({ length: 8 }, () => 200)
    );
    t.is(count, 1);

    // a wrong password is never cached, so it is never accepted
    responses = await Promise.all(
      Array.from({ length: 8 }, () => get(`${pass}-wrong`))
    );
    t.true(
      responses.every((res) => [401, 429].includes(res.status)),
      `${responses.map((res) => res.status).join(',')}`
    );

    // and different wrong passwords are still limited
    responses = await Promise.all(
      Array.from({ length: 8 }, (_, i) => get(`${pass}-${i}`))
    );
    t.true(
      responses.every((res) => [401, 429].includes(res.status)),
      `${responses.map((res) => res.status).join(',')}`
    );
    t.true(responses.some((res) => res.status === 429));
  }
);

// (slows down the DNS lookup of the sign-ins verified from now on; the API
// server has a resolver of its own)
function slowDownVerification(t, duration) {
  const { resolver } = t.context._api;
  const { resolveTxt } = resolver;
  resolver.resolveTxt = async function (...args) {
    await delay(duration);
    return Reflect.apply(resolveTxt, this, args);
  };

  t.teardown(() => {
    resolver.resolveTxt = resolveTxt;
  });
}

//
// The others used to wait for 5 seconds only, as long as the first one was
// marked as in progress: a slower first check (DNS, MongoDB, a busy argon2
// queue) left them to verify again one after another, past the 10 second
// WebSocket sign-in timeout.
//
test.serial(
  'parallel sign-ins wait for a first check that takes more than 5 seconds',
  async (t) => {
    t.timeout(ms('1m'));
    const { api } = t.context;
    const { alias, domain, pass } = await createTestAlias(t);
    const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);
    slowDownVerification(t, ms('6s'));

    const start = Date.now();
    let durations;
    const count = await countVerifications(async () => {
      durations = await Promise.all(
        Array.from({ length: 8 }, async () => {
          const res = await api.get('/v1/contacts').set('Authorization', auth);
          t.is(res.status, 200);
          return Date.now() - start;
        })
      );
    });
    t.is(count, 1);
    t.true(
      durations.every((duration) => duration < ms('8s')),
      `${durations.join(',')}`
    );
  }
);

test('a sign-in waiting for another one checks for its result less and less often', async (t) => {
  t.timeout(ms('1m'));
  const { api, client } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);
  slowDownVerification(t, ms('4s'));

  // (each check asks whether the first one is still in progress)
  let checks = 0;
  const { pipeline } = client;
  client.pipeline = function (...args) {
    const p = Reflect.apply(pipeline, this, args);
    const { exists } = p;
    p.exists = function (key, ...rest) {
      if (String(key).startsWith('auth_verifying_')) checks++;
      return Reflect.apply(exists, this, [key, ...rest]);
    };

    return p;
  };

  t.teardown(() => {
    client.pipeline = pipeline;
  });

  const responses = await Promise.all([
    api.get('/v1/contacts').set('Authorization', auth),
    delay(200).then(() => api.get('/v1/contacts').set('Authorization', auth))
  ]);
  t.deepEqual(
    responses.map((res) => res.status),
    [200, 200]
  );
  // (every 100ms it would be 40)
  t.true(checks > 0 && checks <= 15, `${checks}`);
});

test('a sign-in while the alias is being rekeyed is answered 503', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  await Aliases.updateOne({ _id: alias._id }, { $set: { is_rekey: true } });

  const res = await api
    .get('/v1/contacts')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );
  // (temporary: not wrong credentials, which clients ask for again)
  t.is(res.status, 503);
});

test.serial(
  'a sign-in leaves no failed-attempt count without an expiry',
  async (t) => {
    const { api, client } = t.context;
    const { alias, domain, pass } = await createTestAlias(t);
    const key = `auth_limit_${config.env}:127.0.0.1`;
    const get = () =>
      api
        .get('/v1/contacts')
        .set(
          'Authorization',
          createAliasAuth(`${alias.name}@${domain.name}`, pass)
        );

    // (the second sign-in is answered from the cache)
    let res = await get();
    t.is(res.status, 200);
    await client.del(key);
    res = await get();
    t.is(res.status, 200);
    t.not(await client.pttl(key), -1);

    // and one left without an expiry by an earlier version gets one
    await client.set(key, '0');
    res = await get();
    t.is(res.status, 200);
    t.true((await client.pttl(key)) > 0);
  }
);

test.serial(
  'a sign-in to one alias does not allow more guesses for another',
  async (t) => {
    const { api, client } = t.context;
    const victim = await createTestAlias(t);
    const own = await createTestAlias(t);
    const { smtpLimitAuth } = config;
    config.smtpLimitAuth = 3;
    t.teardown(() => {
      config.smtpLimitAuth = smtpLimitAuth;
    });
    const signIn = async ({ alias, domain }, password, tag = '') => {
      const res = await api
        .get('/v1/contacts')
        .set(
          'Authorization',
          createAliasAuth(`${alias.name}${tag}@${domain.name}`, password)
        );
      return res.status;
    };

    // (a "+" tag is neither another alias nor answered from the cache)
    t.is(await signIn(victim, 'wrong-1'), 401);
    t.is(await signIn(victim, 'wrong-2', '+a'), 401);
    // (the same wrong password is counted once)
    t.is(await signIn(victim, 'wrong-2'), 401);
    t.is(await signIn(own, own.pass, '+1'), 200);
    t.is(await signIn(victim, 'wrong-3'), 401);
    t.is(await signIn(own, own.pass, '+2'), 200);
    t.is(await signIn(victim, 'wrong-4'), 429);

    // others on the same address still sign in
    t.is(await signIn(own, own.pass, '+3'), 200);

    // and a sign-in to the alias itself forgets its failed attempts
    const { keyPrefix } = client.options;
    for (const name of ['auth_limit', 'auth_attempts']) {
      const keys = await client.keys(`${keyPrefix}${name}_${config.env}:*`);
      for (const key of keys) await client.del(key.slice(keyPrefix.length));
    }

    t.is(await signIn(victim, 'wrong-5'), 401);
    t.is(await signIn(victim, 'wrong-6'), 401);
    t.is(await signIn(victim, victim.pass), 200);
    t.is(await signIn(victim, 'wrong-7'), 401);
    t.is(await signIn(victim, victim.pass, '+b'), 200);
  }
);

test.serial(
  'every form an alias name can be written in has the same guesses',
  async (t) => {
    const { api } = t.context;
    const name = 'r\u00E9n\u00E9e';
    const victim = await createTestAlias(t, { name });
    const own = await createTestAlias(t);
    const { smtpLimitAuth } = config;
    config.smtpLimitAuth = 5;
    t.teardown(() => {
      config.smtpLimitAuth = smtpLimitAuth;
    });
    const signIn = async (username, password) => {
      const res = await api
        .get('/v1/contacts')
        .set('Authorization', createAliasAuth(username, password));
      return res.status;
    };

    const names = [
      name,
      name.normalize('NFD'),
      're\u0301n\u00E9e',
      punycode.toASCII(name),
      punycode.toASCII(name.normalize('NFD'))
    ];
    for (const [i, form] of names.entries()) {
      t.is(await signIn(`${form}@${victim.domain.name}`, `wrong-${i}`), 401);
      // (forgets the failed attempts of the address)
      t.is(
        await signIn(`${own.alias.name}+${i}@${own.domain.name}`, own.pass),
        200
      );
    }

    for (const form of names)
      t.is(await signIn(`${form}@${victim.domain.name}`, victim.pass), 429);
  }
);

test('a sign-in refused by the failed-attempt limit says when to retry', async (t) => {
  const { api, client } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  await client.set(
    `auth_limit_${config.env}:127.0.0.1`,
    config.smtpLimitAuth,
    'PX',
    ms('1m')
  );

  const res = await api
    .get('/v1/contacts')
    .set(
      'Authorization',
      createAliasAuth(`${alias.name}@${domain.name}`, pass)
    );
  t.is(res.status, 429);
  const retryAfter = Number(res.headers['retry-after']);
  t.true(retryAfter > 0 && retryAfter <= 60, `${res.headers['retry-after']}`);
});

test.serial(
  'a catch-all send reuses the login cached by the previous one',
  async (t) => {
    const { api } = t.context;
    const { user, domain } = await createTestAlias(t);
    let password;
    for (let i = 0; i < 10; i++)
      password = await addCatchallPassword(user, domain);

    const send = () =>
      sendWithCatchall(
        api,
        `sales@${domain.name}`,
        password,
        `sales@${domain.name}`
      );

    let res;
    t.is(
      await countVerifications(async () => {
        res = await send();
      }),
      11
    );
    t.is(res.status, 200);

    // only the send itself checks the password again
    t.is(
      await countVerifications(async () => {
        res = await send();
      }),
      1
    );
    t.is(res.status, 200);
  }
);

test('an update of an alias keeps the description and labels it does not send', async (t) => {
  const { user, domain, alias } = await createTestAlias(t);
  const url = `/v1/domains/${domain.name}/aliases/${alias.id}`;
  const put = (body) =>
    t.context.api.put(url).auth(user[config.userFields.apiToken]).send(body);

  let res = await put({ description: 'A description', labels: ['one', 'two'] });
  t.is(res.status, 200);
  res = await put({ is_enabled: false });
  t.is(res.status, 200);
  t.false(res.body.is_enabled);
  t.is(res.body.description, 'A description');
  t.deepEqual(res.body.labels, ['one', 'two']);

  // (and removes them when they are sent empty)
  res = await put({ description: '', labels: '' });
  t.is(res.status, 200);
  t.falsy(res.body.description);
  t.deepEqual(res.body.labels, []);
});
