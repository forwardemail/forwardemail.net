/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

/**
 * Deduplicate an array of calendar events by calendar and eventId (the same
 * eventId in two calendars is two events), keeping the most recently
 * updated copy.  This is a safety net for databases
 * that may contain duplicate rows before the unique index backfill
 * has run.
 *
 * With `acrossCalendars` one event is kept for each eventId, and one that is
 * not deleted before one that is.
 *
 * @param {Array} events - Array of CalendarEvent documents
 * @param {Object} options
 * @param {boolean} options.acrossCalendars
 * @returns {Array} Deduplicated array preserving first-seen order
 */
function deduplicateCalendarEvents(events, { acrossCalendars = false } = {}) {
  if (!Array.isArray(events) || events.length === 0) return events;

  const seen = new Map();
  for (const event of events) {
    if (!event.eventId) continue;
    const key = acrossCalendars
      ? event.eventId
      : `${event.calendar}:${event.eventId}`;
    const prev = seen.get(key);
    if (
      prev &&
      acrossCalendars &&
      Boolean(prev.deleted_at) !== Boolean(event.deleted_at)
    ) {
      if (prev.deleted_at) seen.set(key, event);
    } else if (prev) {
      // Keep the one with the latest updated_at
      const prevTime = prev.updated_at
        ? new Date(prev.updated_at).getTime()
        : 0;
      const currTime = event.updated_at
        ? new Date(event.updated_at).getTime()
        : 0;
      if (currTime > prevTime) {
        seen.set(key, event);
      }
    } else {
      seen.set(key, event);
    }
  }

  return [...seen.values()];
}

module.exports = deduplicateCalendarEvents;
