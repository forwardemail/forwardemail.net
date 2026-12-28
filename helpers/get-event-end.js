/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const ICAL = require('ical.js');

/**
 * When a VEVENT ends: its DTEND, or DTSTART plus DURATION, or without either
 * one day after an all-day DTSTART and DTSTART itself for one with a time
 * (RFC 5545 Section 3.6.1).
 *
 * @param {ICAL.Component} vevent
 * @returns {ICAL.Time|null}
 */
function getEventEnd(vevent) {
  const dtend = vevent.getFirstPropertyValue('dtend');
  if (dtend) return dtend instanceof ICAL.Time ? dtend : null;

  const dtstart = vevent.getFirstPropertyValue('dtstart');
  if (!(dtstart instanceof ICAL.Time)) return null;

  const end = dtstart.clone();
  let duration;
  try {
    duration = vevent.getFirstPropertyValue('duration');
  } catch {
    // (a DURATION that is not one is read as if there were none)
  }

  if (duration instanceof ICAL.Duration) end.addDuration(duration);
  else if (end.isDate) end.adjust(1, 0, 0, 0);

  return end;
}

module.exports = getEventEnd;
