/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// A calendar object naming many TZIDs (as many distinct strings for one zone,
// or many zones) is handled quickly: missing VTIMEZONEs are generated for a
// bounded number of TZIDs, and each zone is only worked out once.
//

const ICAL = require('ical.js');
const test = require('ava');

const {
  ensureVTimezones,
  MAX_GENERATED_VTIMEZONES
} = require('#helpers/generate-vtimezone');

function ics(tzids) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN'];
  for (const [i, tzid] of tzids.entries()) {
    lines.push(
      'BEGIN:VEVENT',
      `UID:event-${i}`,
      'DTSTAMP:20250101T000000Z',
      `DTSTART;TZID=${tzid}:20250301T090000`,
      'END:VEVENT'
    );
  }

  lines.push('END:VCALENDAR');
  return lines.join('\r\n');
}

test('many TZIDs for one zone are handled quickly', (t) => {
  const tzids = Array.from(
    { length: 500 },
    (_, i) => `/citrix.com/${i}/America/Chicago`
  );
  const start = Date.now();
  const out = ensureVTimezones(ics(tzids));
  t.true(Date.now() - start < 2000);
  const count = out.split('BEGIN:VTIMEZONE').length - 1;
  t.is(count, MAX_GENERATED_VTIMEZONES);
});

test('the VTIMEZONEs an ordinary event needs are still added', (t) => {
  const out = ensureVTimezones(ics(['America/New_York', 'Europe/Berlin']));
  t.true(out.includes('TZID:America/New_York'));
  t.true(out.includes('TZID:Europe/Berlin'));
  t.true(out.includes('BEGIN:DAYLIGHT'));
});

test('a generated VTIMEZONE gives the right time in later years', (t) => {
  const toUTC = (tzid, local) => {
    const comp = new ICAL.Component(ICAL.parse(ensureVTimezones(ics([tzid]))));
    const zone = new ICAL.Timezone(comp.getFirstSubcomponent('vtimezone'));
    const time = ICAL.Time.fromDateTimeString(local);
    time.zone = zone;
    return time.toJSDate().toISOString();
  };

  for (const [tzid, local, expected] of [
    ['America/New_York', '2026-07-15T12:00:00', '2026-07-15T16:00:00.000Z'],
    ['America/New_York', '2030-01-15T12:00:00', '2030-01-15T17:00:00.000Z'],
    ['Europe/Berlin', '2026-07-15T12:00:00', '2026-07-15T10:00:00.000Z'],
    ['Europe/Berlin', '2027-12-15T12:00:00', '2027-12-15T11:00:00.000Z'],
    ['Australia/Sydney', '2026-07-15T12:00:00', '2026-07-15T02:00:00.000Z'],
    ['Australia/Sydney', '2027-01-15T12:00:00', '2027-01-15T01:00:00.000Z'],
    // (no weekday of a month tells when Ramadan is)
    ['Africa/Casablanca', '2026-03-01T12:00:00', '2026-03-01T12:00:00.000Z'],
    ['Africa/Casablanca', '2026-07-15T12:00:00', '2026-07-15T11:00:00.000Z']
  ])
    t.is(toUTC(tzid, local), expected, `${tzid} ${local}`);
});

test('a transition is given in the local time before it', (t) => {
  const out = ensureVTimezones(ics(['America/New_York']));
  t.true(out.includes('DTSTART:20250309T020000\r\nRRULE:FREQ=YEARLY'));
  t.true(out.includes('DTSTART:20251102T020000\r\nRRULE:FREQ=YEARLY'));
});
