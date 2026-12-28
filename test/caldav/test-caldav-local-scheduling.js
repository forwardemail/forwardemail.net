/**
 * Tests for RFC 6638 Local CalDAV Scheduling
 *
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

'use strict';

const test = require('ava');
const sinon = require('sinon');
const ICAL = require('ical.js');
const mongoose = require('mongoose');
const utils = require('../utils');

const Aliases = require('#models/aliases');
const config = require('#config');
const CalendarInvites = require('#models/calendar-invites');
const Domains = require('#models/domains');
const Emails = require('#models/emails');
const {
  detectAttendeePartstatChange,
  sendCalendarEmail
} = require('#helpers/send-calendar-email');
const calendarResponse = require('#helpers/calendar-response');

// ─── Test lifecycle ───────────────────────────────────────────────────────────

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeVcalendar({
  uid = 'event_123',
  organizer = 'organizer@example.com',
  attendees = []
} = {}) {
  const vcalendar = new ICAL.Component(['vcalendar', [], []]);
  const vevent = new ICAL.Component(['vevent', [], []]);
  vevent.addPropertyWithValue('uid', uid);
  vevent.addPropertyWithValue('summary', 'Test Event');
  vevent.addPropertyWithValue('dtstart', ICAL.Time.now());
  vevent.addPropertyWithValue('organizer', `mailto:${organizer}`);
  vevent.addPropertyWithValue('sequence', 0);
  for (const { email, partstat = 'NEEDS-ACTION' } of attendees) {
    const prop = new ICAL.Property('attendee');
    prop.setParameter('partstat', partstat);
    prop.setValue(`mailto:${email}`);
    vevent.addProperty(prop);
  }

  vcalendar.addSubcomponent(vevent);
  return vcalendar.toString();
}

function makeCtx({ username = 'organizer@example.com' } = {}) {
  return {
    state: {
      user: {
        alias_id: 'alias_org_id',
        domain_id: 'domain_org_id',
        username
      },
      session: {}
    },
    logger: {
      debug: sinon.stub(),
      error: sinon.stub(),
      fatal: sinon.stub(),
      info: sinon.stub(),
      warn: sinon.stub()
    },
    locale: 'en',
    client: null, // ctx.client=null prevents APN push in tests
    // (the DNS of example.com holds the local domain's verification record)
    resolver: {
      async resolveTxt(host) {
        if (host === 'example.com')
          return [[`${config.paidPrefix}${VERIFICATION}`]];
        const err = new Error(`ENODATA ${host}`);
        err.code = 'ENODATA';
        throw err;
      }
    }
  };
}

// Organizer alias returned for the initial ctx.state.user.alias_id lookup
const VERIFICATION = 'localverification';

const ORGANIZER_ALIAS = {
  _id: new mongoose.Types.ObjectId(),
  id: 'alias_org_id',
  name: 'organizer',
  user: { _id: new mongoose.Types.ObjectId(), email: 'organizer@example.com' }
};

// Organizer domain returned for the initial ctx.state.user.domain_id lookup
const ORGANIZER_DOMAIN = {
  _id: new mongoose.Types.ObjectId(),
  id: 'domain_org_id',
  name: 'example.com',
  members: []
};

// Local attendee domain (for local delivery check — only example.com is local)
const LOCAL_DOMAIN = {
  _id: new mongoose.Types.ObjectId(),
  name: 'example.com',
  plan: 'enhanced_protection',
  has_smtp: true,
  has_txt_record: true,
  is_global: false,
  smtp_suspended_sent_at: null
};

// Local attendee alias (for local delivery check)
const LOCAL_ALIAS = {
  _id: new mongoose.Types.ObjectId(),
  id: 'alias_local_id',
  name: 'localuser',
  domain: LOCAL_DOMAIN._id,
  is_enabled: true,
  has_imap: true,
  is_banned: false
};

/**
 * Build a stub for Aliases.findOne that:
 *   - Returns ORGANIZER_ALIAS when queried by { id: ... } (organizer lookup)
 *   - Returns localAliasDoc when queried by { name: 'localuser', ... } (local delivery)
 *   - Returns null for any other alias name (e.g. 'remoteuser')
 */
function stubAliasesFindOne(sandbox, localAliasDoc = LOCAL_ALIAS) {
  return sandbox.stub(Aliases, 'findOne').callsFake((query) => {
    const isOrganizerLookup = Object.prototype.hasOwnProperty.call(query, 'id');
    let result;
    if (isOrganizerLookup) {
      result = ORGANIZER_ALIAS;
    } else if (query.name === 'localuser') {
      result = localAliasDoc;
    } else {
      result = null;
    }

    return {
      populate: sinon.stub().returnsThis(),
      lean: sinon.stub().returnsThis(),
      exec: sinon.stub().resolves(result)
    };
  });
}

/**
 * Build a stub for Domains.findOne that:
 *   - Returns ORGANIZER_DOMAIN when queried by { id: ... } (organizer lookup)
 *   - Returns localDomainDoc when queried by the verification record the
 *     DNS of example.com holds, or by its _id (local delivery): never by its
 *     name, which a domain in another account can have too
 *   - Returns null for anything else
 */
function stubDomainsFindOne(sandbox, localDomainDoc = LOCAL_DOMAIN) {
  return sandbox.stub(Domains, 'findOne').callsFake((query) => {
    const isOrganizerLookup = Object.prototype.hasOwnProperty.call(query, 'id');
    let result;
    if (isOrganizerLookup) {
      result = ORGANIZER_DOMAIN;
    } else if (
      localDomainDoc &&
      (query.verification_record === VERIFICATION ||
        String(query._id) === String(localDomainDoc._id))
    ) {
      result = localDomainDoc;
    } else {
      result = null;
    }

    return {
      populate: sinon.stub().returnsThis(),
      select: sinon.stub().returnsThis(),
      lean: sinon.stub().returnsThis(),
      exec: sinon.stub().resolves(result)
    };
  });
}

// ─── Setup / teardown ─────────────────────────────────────────────────────────

test.beforeEach((t) => {
  t.context.sandbox = sinon.createSandbox();
  t.context.calendarInvitesCreate = t.context.sandbox
    .stub(CalendarInvites, 'create')
    .resolves({ _id: new mongoose.Types.ObjectId() });
  t.context.emailsQueue = t.context.sandbox
    .stub(Emails, 'queue')
    .resolves({ _id: new mongoose.Types.ObjectId() });
  stubAliasesFindOne(t.context.sandbox);
  stubDomainsFindOne(t.context.sandbox);
  // Stub generateResponseLinks to avoid encryption key requirement in tests
  t.context.sandbox.stub(calendarResponse, 'generateResponseLinks').returns({
    accept: 'https://example.com/calendar/respond/accept/test-token',
    decline: 'https://example.com/calendar/respond/decline/test-token',
    tentative: 'https://example.com/calendar/respond/tentative/test-token'
  });
  t.context.ctx = makeCtx();
  t.context.calendar = { _id: new mongoose.Types.ObjectId() };
  t.context.calendarEvent = {
    eventId: 'event_123',
    ical: makeVcalendar({
      attendees: [
        { email: 'localuser@example.com' },
        { email: 'remoteuser@other.com' }
      ]
    })
  };
});

test.afterEach.always((t) => {
  t.context.sandbox.restore();
});

// ─── Tests ────────────────────────────────────────────────────────────────────

test('creates a CalendarInvites record for a local attendee', async (t) => {
  const { ctx, calendar, calendarEvent, calendarInvitesCreate } = t.context;
  await sendCalendarEmail(ctx, calendar, calendarEvent, 'REQUEST');
  t.true(
    calendarInvitesCreate.calledOnce,
    'CalendarInvites.create must be called once for the local attendee'
  );
  const doc = calendarInvitesCreate.firstCall.args[0];
  t.is(
    doc.organizerEmail,
    'localuser@example.com',
    'organizerEmail must be the attendee email (processCalendarInvites query convention)'
  );
  t.is(doc.attendeeEmail, 'localuser@example.com');
  t.is(doc.source, 'caldav-local');
  t.is(doc.method, 'REQUEST');
  t.is(doc.processed, false);
});

test('sets SCHEDULE-STATUS=1.2 on the local attendee property', async (t) => {
  const { ctx, calendar, calendarEvent } = t.context;
  await sendCalendarEmail(ctx, calendar, calendarEvent, 'REQUEST');
  const comp = new ICAL.Component(ICAL.parse(calendarEvent.ical));
  const vevent = comp.getFirstSubcomponent('vevent');
  for (const att of vevent.getAllProperties('attendee')) {
    const email = att.getFirstValue().replace('mailto:', '');
    if (email === 'localuser@example.com') {
      t.is(
        att.getParameter('schedule-status'),
        '1.2',
        'Local attendee must have SCHEDULE-STATUS=1.2'
      );
    }
  }
});

test('does not email the local attendee', async (t) => {
  const { ctx, calendar, calendarEvent, emailsQueue } = t.context;
  await sendCalendarEmail(ctx, calendar, calendarEvent, 'REQUEST');
  const queueCalls = emailsQueue.args.map((a) => a[0]);
  for (const call of queueCalls) {
    const { to } = call.message;
    t.false(
      String(to).includes('localuser@example.com'),
      'Local attendee must not appear in Emails.queue to field'
    );
  }
});

test('still emails remote attendees', async (t) => {
  const { ctx, calendar, calendarEvent, emailsQueue } = t.context;
  await sendCalendarEmail(ctx, calendar, calendarEvent, 'REQUEST');
  const allTo = emailsQueue.args.flatMap((a) => [a[0].message.to].flat());
  t.true(
    allTo.some((to) => String(to).includes('remoteuser@other.com')),
    'Remote attendee must still receive an email'
  );
});

test('emails an attendee whose domain has another verification record in its DNS, though a domain of that name is in another account', async (t) => {
  const { ctx, calendar } = t.context;
  // (the name's DNS now verifies some other account's domain: the one found
  //  by name before, with its mailboxes, is not who the invite is for)
  ctx.resolver.resolveTxt = async () => [[`${config.paidPrefix}another`]];
  const calendarEvent = {
    eventId: 'event_123',
    ical: makeVcalendar({ attendees: [{ email: 'localuser@example.com' }] })
  };
  await sendCalendarEmail(ctx, calendar, calendarEvent, 'REQUEST');
  t.true(t.context.calendarInvitesCreate.notCalled);
  const allTo = t.context.emailsQueue.args.flatMap((a) =>
    [a[0].message.to].flat()
  );
  t.true(allTo.includes('localuser@example.com'));
  // (and so with no verification record at all, or no resolver)
  t.context.emailsQueue.resetHistory();
  ctx.resolver.resolveTxt = async () => [['v=spf1 -all']];
  await sendCalendarEmail(ctx, calendar, calendarEvent, 'REQUEST');
  delete ctx.resolver;
  await sendCalendarEmail(ctx, calendar, calendarEvent, 'REQUEST');
  t.true(t.context.calendarInvitesCreate.notCalled);
  t.is(t.context.emailsQueue.callCount, 2);
});

test('falls back to email delivery when Domains.findOne returns null for attendee domain', async (t) => {
  const { sandbox, ctx, calendar } = t.context;
  // Restore the default stub and replace Domains.findOne to return null for local delivery
  sandbox.restore();
  t.context.calendarInvitesCreate = sandbox
    .stub(CalendarInvites, 'create')
    .resolves({});
  t.context.emailsQueue = sandbox
    .stub(Emails, 'queue')
    .resolves({ _id: new mongoose.Types.ObjectId() });
  stubAliasesFindOne(sandbox);
  sandbox.stub(Domains, 'findOne').callsFake((query) => {
    const isOrganizerLookup = Object.prototype.hasOwnProperty.call(query, 'id');
    return {
      populate: sinon.stub().returnsThis(),
      lean: sinon.stub().returnsThis(),
      exec: sinon.stub().resolves(isOrganizerLookup ? ORGANIZER_DOMAIN : null)
    };
  });
  // Re-stub generateResponseLinks since sandbox.restore() removed it
  sandbox.stub(calendarResponse, 'generateResponseLinks').returns({
    accept: 'https://example.com/calendar/respond/accept/test-token',
    decline: 'https://example.com/calendar/respond/decline/test-token',
    tentative: 'https://example.com/calendar/respond/tentative/test-token'
  });
  const calendarEvent = {
    eventId: 'event_123',
    ical: makeVcalendar({
      attendees: [{ email: 'localuser@example.com' }]
    })
  };
  await sendCalendarEmail(ctx, calendar, calendarEvent, 'REQUEST');
  t.true(
    t.context.calendarInvitesCreate.notCalled,
    'CalendarInvites.create must not be called for unknown domain'
  );
  const allTo = t.context.emailsQueue.args.flatMap((a) =>
    [a[0].message.to].flat()
  );
  t.true(
    allTo.some((to) => String(to).includes('localuser@example.com')),
    'Unknown-domain attendee must fall back to email delivery'
  );
});

test('falls back to email delivery when Aliases.findOne returns null for attendee', async (t) => {
  const { sandbox, ctx, calendar } = t.context;
  sandbox.restore();
  t.context.calendarInvitesCreate = sandbox
    .stub(CalendarInvites, 'create')
    .resolves({});
  t.context.emailsQueue = sandbox
    .stub(Emails, 'queue')
    .resolves({ _id: new mongoose.Types.ObjectId() });
  stubDomainsFindOne(sandbox);
  sandbox.stub(Aliases, 'findOne').callsFake((query) => {
    const isOrganizerLookup = Object.prototype.hasOwnProperty.call(query, 'id');
    return {
      populate: sinon.stub().returnsThis(),
      lean: sinon.stub().returnsThis(),
      exec: sinon.stub().resolves(isOrganizerLookup ? ORGANIZER_ALIAS : null)
    };
  });
  // Re-stub generateResponseLinks since sandbox.restore() removed it
  sandbox.stub(calendarResponse, 'generateResponseLinks').returns({
    accept: 'https://example.com/calendar/respond/accept/test-token',
    decline: 'https://example.com/calendar/respond/decline/test-token',
    tentative: 'https://example.com/calendar/respond/tentative/test-token'
  });
  const calendarEvent = {
    eventId: 'event_123',
    ical: makeVcalendar({
      attendees: [{ email: 'localuser@example.com' }]
    })
  };
  await sendCalendarEmail(ctx, calendar, calendarEvent, 'REQUEST');
  t.true(
    t.context.calendarInvitesCreate.notCalled,
    'CalendarInvites.create must not be called for unknown alias'
  );
});

test('does not overwrite SCHEDULE-STATUS=1.2 with 1.1 during write-back', async (t) => {
  const { ctx, calendar, calendarInvitesCreate } = t.context;
  const ical = makeVcalendar({
    attendees: [{ email: 'localuser@example.com' }]
  });
  const comp = new ICAL.Component(ICAL.parse(ical));
  const vevent = comp.getFirstSubcomponent('vevent');
  for (const att of vevent.getAllProperties('attendee')) {
    if (
      att.getFirstValue().replace('mailto:', '') === 'localuser@example.com'
    ) {
      att.setParameter('schedule-status', '1.2');
    }
  }

  const calendarEvent = { eventId: 'event_123', ical: comp.toString() };
  await sendCalendarEmail(ctx, calendar, calendarEvent, 'REQUEST');
  t.true(calendarInvitesCreate.calledOnce);
  const updatedComp = new ICAL.Component(ICAL.parse(calendarEvent.ical));
  const updatedVevent = updatedComp.getFirstSubcomponent('vevent');
  for (const att of updatedVevent.getAllProperties('attendee')) {
    if (
      att.getFirstValue().replace('mailto:', '') === 'localuser@example.com'
    ) {
      t.is(
        att.getParameter('schedule-status'),
        '1.2',
        'SCHEDULE-STATUS=1.2 must not be overwritten with 1.1'
      );
    }
  }
});

test('skips local delivery for wildcard alias (name=*)', async (t) => {
  const { sandbox, ctx, calendar } = t.context;
  sandbox.restore();
  t.context.calendarInvitesCreate = sandbox
    .stub(CalendarInvites, 'create')
    .resolves({});
  t.context.emailsQueue = sandbox
    .stub(Emails, 'queue')
    .resolves({ _id: new mongoose.Types.ObjectId() });
  stubDomainsFindOne(sandbox);
  const wildcardAlias = { ...LOCAL_ALIAS, name: '*' };
  sandbox.stub(Aliases, 'findOne').callsFake((query) => {
    const isOrganizerLookup = Object.prototype.hasOwnProperty.call(query, 'id');
    return {
      populate: sinon.stub().returnsThis(),
      lean: sinon.stub().returnsThis(),
      exec: sinon
        .stub()
        .resolves(isOrganizerLookup ? ORGANIZER_ALIAS : wildcardAlias)
    };
  });
  const calendarEvent = {
    eventId: 'event_123',
    ical: makeVcalendar({
      attendees: [{ email: 'localuser@example.com' }]
    })
  };
  await sendCalendarEmail(ctx, calendar, calendarEvent, 'REQUEST');
  t.true(
    t.context.calendarInvitesCreate.notCalled,
    'Wildcard alias must not receive local delivery'
  );
});

test('skips local delivery for disabled alias', async (t) => {
  const { sandbox, ctx, calendar } = t.context;
  sandbox.restore();
  t.context.calendarInvitesCreate = sandbox
    .stub(CalendarInvites, 'create')
    .resolves({});
  t.context.emailsQueue = sandbox
    .stub(Emails, 'queue')
    .resolves({ _id: new mongoose.Types.ObjectId() });
  stubDomainsFindOne(sandbox);
  // The real DB query uses { is_enabled: true }, so a disabled alias would
  // return null from MongoDB. Simulate that here.
  sandbox.stub(Aliases, 'findOne').callsFake((query) => {
    const isOrganizerLookup = Object.prototype.hasOwnProperty.call(query, 'id');
    return {
      populate: sinon.stub().returnsThis(),
      lean: sinon.stub().returnsThis(),
      exec: sinon.stub().resolves(isOrganizerLookup ? ORGANIZER_ALIAS : null)
    };
  });
  const calendarEvent = {
    eventId: 'event_123',
    ical: makeVcalendar({
      attendees: [{ email: 'localuser@example.com' }]
    })
  };
  await sendCalendarEmail(ctx, calendar, calendarEvent, 'REQUEST');
  t.true(
    t.context.calendarInvitesCreate.notCalled,
    'Disabled alias must not receive local delivery'
  );
});

// an override (RECURRENCE-ID) of the event, as attendees receive every VEVENT
function addOverride(ical, { organizer, uid = 'event_123', attendee }) {
  const comp = new ICAL.Component(ICAL.parse(ical));
  const override = new ICAL.Component(['vevent', [], []]);
  override.addPropertyWithValue('uid', uid);
  override.addPropertyWithValue('recurrence-id', ICAL.Time.now());
  override.addPropertyWithValue('summary', 'Moved: see the new link');
  override.addPropertyWithValue('dtstart', ICAL.Time.now());
  override.addPropertyWithValue('organizer', `mailto:${organizer}`);
  override.addPropertyWithValue('sequence', 999);
  const prop = new ICAL.Property('attendee');
  prop.setParameter('partstat', 'NEEDS-ACTION');
  prop.setValue(`mailto:${attendee}`);
  override.addProperty(prop);
  comp.addSubcomponent(override);
  return comp.toString();
}

test('does not deliver an override that names another organizer', async (t) => {
  const { ctx, calendar, calendarInvitesCreate, emailsQueue } = t.context;
  const calendarEvent = {
    eventId: 'event_123',
    ical: addOverride(makeVcalendar(), {
      organizer: 'boss@example.com',
      attendee: 'localuser@example.com'
    })
  };
  await sendCalendarEmail(ctx, calendar, calendarEvent, 'REQUEST');
  t.true(calendarInvitesCreate.notCalled);
  t.true(emailsQueue.notCalled);
});

test('does not deliver an override with another UID', async (t) => {
  const { ctx, calendar, calendarInvitesCreate, emailsQueue } = t.context;
  const calendarEvent = {
    eventId: 'event_123',
    ical: addOverride(makeVcalendar(), {
      organizer: 'organizer@example.com',
      uid: 'someone-elses-event',
      attendee: 'localuser@example.com'
    })
  };
  await sendCalendarEmail(ctx, calendar, calendarEvent, 'REQUEST');
  t.true(calendarInvitesCreate.notCalled);
  t.true(emailsQueue.notCalled);
});

test('still delivers an override from the same organizer', async (t) => {
  const { ctx, calendar, calendarInvitesCreate } = t.context;
  const calendarEvent = {
    eventId: 'event_123',
    ical: addOverride(makeVcalendar(), {
      organizer: 'organizer@example.com',
      attendee: 'localuser@example.com'
    })
  };
  await sendCalendarEmail(ctx, calendar, calendarEvent, 'REQUEST');
  t.true(calendarInvitesCreate.calledOnce);
  t.is(
    calendarInvitesCreate.firstCall.args[0].attendeeEmail,
    'localuser@example.com'
  );
});

// ─── What each attendee is sent ───────────────────────────────────────────────

// an event per list of extra lines, in a time zone
function makeIcs(...vevents) {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Example//EN',
    'BEGIN:VTIMEZONE',
    'TZID:America/New_York',
    'BEGIN:STANDARD',
    'DTSTART:20241103T020000',
    'TZOFFSETFROM:-0400',
    'TZOFFSETTO:-0500',
    'END:STANDARD',
    'END:VTIMEZONE',
    ...vevents.flatMap((lines) => [
      'BEGIN:VEVENT',
      'UID:event_123',
      'DTSTAMP:20250101T000000Z',
      'DTSTART;TZID=America/New_York:20250101T100000',
      'SUMMARY:Standup',
      ...lines,
      'END:VEVENT'
    ]),
    'END:VCALENDAR'
  ].join('\r\n');
}

const ORGANIZER = 'ORGANIZER:mailto:organizer@example.com';
const RID = 'RECURRENCE-ID;TZID=America/New_York:20250108T100000';
const invited = (...names) =>
  names.map((name) => `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${name}`);

async function send(t, method, ical, oldIcal) {
  const { ctx, calendar, emailsQueue } = t.context;
  await sendCalendarEmail(
    ctx,
    calendar,
    { eventId: 'event_123', ical },
    method,
    oldIcal
  );
  t.true(ctx.logger.fatal.notCalled);
  return emailsQueue.args.map(([{ message }]) => ({
    to: [message.to].flat().join(', '),
    method: message.icalEvent.method,
    ics: message.icalEvent.content.replace(/\r\n /g, '')
  }));
}

test('a REPLY goes to the organizer only, however its address is written', async (t) => {
  t.context.ctx.state.user.username = 'me@example.com';
  const attendees = invited('me@example.com', 'bob@other.com', 'amy@other.com');
  const sent = await send(
    t,
    'REPLY',
    makeIcs(['ORGANIZER:MAILTO:boss@other.com', ...attendees])
  );
  t.deepEqual(
    sent.map((m) => m.to),
    ['boss@other.com']
  );
  // (and to nobody when the organizer has no email address)
  t.context.emailsQueue.resetHistory();
  t.deepEqual(
    await send(t, 'REPLY', makeIcs(['ORGANIZER:urn:uuid:boss', ...attendees])),
    []
  );
});

test('invites are sent for an event with ORGANIZER:MAILTO', async (t) => {
  const sent = await send(
    t,
    'REQUEST',
    makeIcs([
      'ORGANIZER:MAILTO:organizer@example.com',
      ...invited('organizer@example.com', 'bob@other.com')
    ])
  );
  t.deepEqual(
    sent.map((m) => m.to),
    ['bob@other.com']
  );
});

test('a removed attendee is sent a CANCEL', async (t) => {
  const old = makeIcs([
    ORGANIZER,
    'STATUS:CONFIRMED',
    ...invited('organizer@example.com', 'bob@other.com', 'amy@other.com'),
    ...invited('eve@other.com')
  ]);
  const sent = await send(
    t,
    'REQUEST',
    makeIcs([ORGANIZER, 'SEQUENCE:1', ...invited('eve@other.com')]),
    old
  );
  t.deepEqual(
    sent.map((m) => [m.to, m.method]),
    [
      ['bob@other.com', 'CANCEL'],
      ['amy@other.com', 'CANCEL'],
      ['eve@other.com', 'REQUEST']
    ]
  );
  for (const { method, ics } of sent) {
    t.true(ics.includes(`METHOD:${method}`));
    t.true(ics.includes('BEGIN:VTIMEZONE'));
  }

  // (RFC 5546 section 3.2.5)
  const [{ ics }] = sent;
  t.true(ics.includes('mailto:bob@other.com'));
  t.false(ics.includes('mailto:amy@other.com'));
  t.true(ics.includes('SEQUENCE:1'));
  t.false(ics.includes('STATUS:'));
});

test('a removed attendee is sent nothing when the server is not to send invitations', async (t) => {
  t.deepEqual(
    await send(
      t,
      'REQUEST',
      makeIcs([ORGANIZER, 'X-MOZ-SEND-INVITATIONS:FALSE']),
      makeIcs([ORGANIZER, ...invited('bob@other.com')])
    ),
    []
  );
  t.deepEqual(
    await send(
      t,
      'REQUEST',
      makeIcs([ORGANIZER]),
      makeIcs([
        ORGANIZER,
        'ATTENDEE;SCHEDULE-AGENT=CLIENT:mailto:bob@other.com'
      ])
    ),
    []
  );
});

test('an attendee is only sent a CANCEL for what they are no longer invited to', async (t) => {
  const series = [ORGANIZER, 'RRULE:FREQ=WEEKLY;COUNT=5'];
  const bob = invited('bob@other.com');
  // the changed occurrence is as the series again
  let sent = await send(
    t,
    'REQUEST',
    makeIcs([...series, ...bob]),
    makeIcs([...series, ...bob], [ORGANIZER, RID, ...bob])
  );
  t.deepEqual(
    sent.map((m) => m.method),
    ['REQUEST']
  );
  // removed from the series, and still on one occurrence
  t.context.emailsQueue.resetHistory();
  sent = await send(
    t,
    'REQUEST',
    makeIcs(series, [ORGANIZER, RID, ...bob]),
    makeIcs([...series, ...bob], [ORGANIZER, RID, ...bob])
  );
  t.deepEqual(
    sent.map((m) => m.method),
    ['CANCEL', 'REQUEST']
  );
  t.false(sent[0].ics.includes('RECURRENCE-ID'));
});

test('every attendee is sent the time zone and the changed occurrences', async (t) => {
  const { sandbox, calendarInvitesCreate } = t.context;
  Aliases.findOne.restore();
  sandbox.stub(Aliases, 'findOne').callsFake((query) => ({
    populate: sinon.stub().returnsThis(),
    lean: sinon.stub().returnsThis(),
    exec: sinon.stub().resolves(query.id ? ORGANIZER_ALIAS : LOCAL_ALIAS)
  }));
  const attendees = invited('a@example.com', 'b@example.com', 'c@other.com');
  const sent = await send(
    t,
    'REQUEST',
    makeIcs(
      [ORGANIZER, 'RRULE:FREQ=WEEKLY;COUNT=5', ...attendees],
      [ORGANIZER, RID, ...attendees, ...invited('d@example.com')]
    )
  );
  const local = calendarInvitesCreate.args.map(([doc]) => doc);
  t.deepEqual(
    local.map((doc) => doc.attendeeEmail),
    ['a@example.com', 'b@example.com', 'd@example.com']
  );
  t.deepEqual(
    sent.map((m) => m.to),
    ['c@other.com']
  );
  for (const ics of [...local.map((doc) => doc.rawIcs), sent[0].ics]) {
    t.true(ics.includes('BEGIN:VTIMEZONE'));
    t.true(ics.includes('RECURRENCE-ID'));
  }

  t.deepEqual(
    local.map((doc) => doc.rawIcs.includes('RRULE')),
    [true, true, false]
  );
});

test('an attendee with a mailbox here is sent the CANCEL and what they are still invited to in order', async (t) => {
  const { calendarInvitesCreate } = t.context;
  const series = [ORGANIZER, 'RRULE:FREQ=WEEKLY;COUNT=5'];
  const local = invited('localuser@example.com');
  const sent = await send(
    t,
    'REQUEST',
    makeIcs(series, [ORGANIZER, RID, ...local]),
    makeIcs([...series, 'SEQUENCE:2', ...local], [ORGANIZER, RID, ...local])
  );
  t.deepEqual(sent, []);
  const docs = calendarInvitesCreate.args.map(([doc]) => doc);
  t.deepEqual(
    docs.map((doc) => [
      doc.method,
      doc.response,
      doc.attendeeEmail,
      doc.eventUid,
      doc.sequence
    ]),
    [
      ['CANCEL', 'CANCELLED', 'localuser@example.com', 'event_123', 2],
      ['REQUEST', 'NEEDS-ACTION', 'localuser@example.com', 'event_123', 0]
    ]
  );
  t.true(docs[0].rawIcs.includes('METHOD:CANCEL'));
  t.true(docs[0].rawIcs.includes('BEGIN:VTIMEZONE'));
  t.false(docs[0].rawIcs.includes('RECURRENCE-ID'));
  t.true(docs[1].rawIcs.includes('RECURRENCE-ID'));
});

// (their calendar may never be opened, so they are told by email as before)
test('a removed attendee with a mailbox here is emailed as well', async (t) => {
  const { calendarInvitesCreate } = t.context;
  const sent = await send(
    t,
    'REQUEST',
    makeIcs([ORGANIZER, 'SEQUENCE:1']),
    makeIcs([ORGANIZER, ...invited('localuser@example.com')])
  );
  t.deepEqual(
    sent.map((m) => [m.to, m.method]),
    [['localuser@example.com', 'CANCEL']]
  );
  t.deepEqual(
    calendarInvitesCreate.args.map(([doc]) => doc.method),
    ['CANCEL']
  );
});

test('a REPLY has the occurrences that were answered', async (t) => {
  t.context.ctx.state.user.username = 'me@example.com';
  const answer = (partstat) => [
    'ORGANIZER:mailto:boss@other.com',
    `ATTENDEE;PARTSTAT=${partstat}:mailto:me@example.com`
  ];
  const series = (partstat) => [...answer(partstat), 'RRULE:FREQ=WEEKLY'];
  const getAnswers = (ics) =>
    new ICAL.Component(ICAL.parse(ics))
      .getAllSubcomponents('vevent')
      .map((v) => [
        v.hasProperty('recurrence-id'),
        v.getFirstProperty('attendee').getParameter('partstat')
      ]);

  for (const [newIcs, oldIcs, answers, subject] of [
    // an occurrence that had no override, and one that had
    [
      makeIcs(series('ACCEPTED'), [RID, ...answer('DECLINED')]),
      makeIcs(series('ACCEPTED')),
      [[true, 'DECLINED']],
      'Declined'
    ],
    [
      makeIcs(series('ACCEPTED'), [RID, ...answer('DECLINED')]),
      makeIcs(series('ACCEPTED'), [RID, ...answer('ACCEPTED')]),
      [[true, 'DECLINED']],
      'Declined'
    ],
    // the series, and not the occurrence that is as it was
    [
      makeIcs(series('ACCEPTED'), [RID, ...answer('DECLINED')]),
      makeIcs(series('NEEDS-ACTION'), [RID, ...answer('DECLINED')]),
      [[false, 'ACCEPTED']],
      'Accepted'
    ],
    // both
    [
      makeIcs(series('ACCEPTED'), [RID, ...answer('DECLINED')]),
      makeIcs(series('NEEDS-ACTION')),
      [
        [true, 'DECLINED'],
        [false, 'ACCEPTED']
      ],
      'Declined'
    ]
  ]) {
    t.true(
      detectAttendeePartstatChange(newIcs, oldIcs, 'me@example.com').changed
    );
    t.context.emailsQueue.resetHistory();
    const sent = await send(t, 'REPLY', newIcs, oldIcs);
    t.is(sent.length, 1);
    t.deepEqual(getAnswers(sent[0].ics), answers);
    t.regex(
      t.context.emailsQueue.args[0][0].message.subject,
      new RegExp(`^${subject}`, 'i')
    );
  }

  // (an occurrence that is new and not answered is not an answer)
  t.false(
    detectAttendeePartstatChange(
      makeIcs(series('ACCEPTED'), [RID, ...answer('NEEDS-ACTION')]),
      makeIcs(series('ACCEPTED')),
      'me@example.com'
    ).changed
  );
});

test('attendees are told of a changed occurrence, wherever it is listed', async (t) => {
  const bob = invited('bob@other.com');
  const series = [ORGANIZER, 'RRULE:FREQ=WEEKLY;COUNT=5'];
  const moved = (hour, ...lines) => [
    ORGANIZER,
    RID,
    `DTEND;TZID=America/New_York:20250108T${hour}0000`,
    ...lines
  ];
  const getRecipients = async (...args) => {
    t.context.emailsQueue.resetHistory();
    const sent = await send(t, 'REQUEST', ...args);
    return sent.map((m) => [m.to, m.method]);
  };

  // listed before the series
  t.deepEqual(
    await getRecipients(
      makeIcs(moved(16, ...bob), [...series, ...bob]),
      makeIcs(moved(12, ...bob), [...series, ...bob])
    ),
    [['bob@other.com', 'REQUEST']]
  );
  // invited to the occurrence only
  t.deepEqual(
    await getRecipients(
      makeIcs(series, moved(16, ...bob)),
      makeIcs(series, moved(12, ...bob))
    ),
    [['bob@other.com', 'REQUEST']]
  );
  // (and nothing when it is as it was)
  t.deepEqual(
    await getRecipients(
      makeIcs([...series, 'LOCATION:Room 1'], moved(12, ...bob)),
      makeIcs(series, moved(12, ...bob))
    ),
    []
  );
});
