/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const fs = require('node:fs');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');

const ICAL = require('ical.js');

//
// rrule expands a recurrence one candidate at a time from DTSTART and cannot
// be interrupted, and how long that takes cannot be told from the rule:
//
//  - `DTSTART:19700101T000000Z` + `RRULE:FREQ=SECONDLY` walks every second
//    since 1970 before it reaches the queried range
//  - a rule whose BY* parts never match (`FREQ=DAILY;BYMONTH=2;
//    BYMONTHDAY=30`) walks every day up to the year 9999 (~8 s), whatever
//    range was asked for, because rrule only checks the range (and UNTIL)
//    against occurrences it finds
//
// Such an event can be stored by PUT or arrive by email as an invite, and
// then blocked the process on every time-range query that read it.
//
// Recurrences are therefore expanded in a separate V8 context (the same
// rrule code, loaded once) with a time limit per event and per request.
// A recurrence that runs out of time counts as matching the range:
// returning an event the client then expands itself is harmless, hiding
// one would lose it.
//

// time one event's recurrence may take (legitimate rules with a TZID take
// tens of milliseconds, since every candidate is converted through Intl)
const MAX_EVENT_MS = 250;

// and all events of one request together
const MAX_REQUEST_MS = 2000;

const TIMEOUT_CODE = 'ERR_SCRIPT_EXECUTION_TIMEOUT';

let sandbox;

function getSandbox() {
  if (sandbox) return sandbox;

  const context = vm.createContext({});
  // rrule's browser build (UMD, no dependencies) defines `rrule` globally
  new vm.Script(fs.readFileSync(require.resolve('rrule'), 'utf8'), {
    filename: 'rrule.js'
  }).runInContext(context);
  new vm.Script(`
    globalThis.matchRange = function (text, start, end) {
      const set = rrule.rrulestr(text);
      if (start !== null && end !== null) {
        let found = false;
        // stop at the first occurrence
        set.between(new Date(start), new Date(end), true, () => {
          found = true;
          return false;
        });
        return found;
      }

      if (start !== null) return set.after(new Date(start), true) !== null;
      return set.before(new Date(end), true) !== null;
    };
  `).runInContext(context);

  sandbox = {
    context,
    script: new vm.Script('matchRange(args.text, args.start, args.end)')
  };
  return sandbox;
}

function toTime(date) {
  if (date instanceof Date && !Number.isNaN(date.getTime()))
    return date.getTime();
  return null;
}

/**
 * A budget of recurrence expansion for one request.
 *
 * `matches(text, { start, end })` takes the recurrence lines (DTSTART,
 * RRULE, EXRULE, RDATE, EXDATE) as parsed by `rrulestr` and returns whether
 * an occurrence falls in the range (`start` and/or `end`, inclusive), or
 * `null` when that could not be told in the time left.
 *
 * @param {Object} [options]
 * @param {number} [options.maxEventMs]
 * @param {number} [options.maxRequestMs]
 * @returns {{ matches: Function, spent: number }}
 */
function createRecurrenceBudget({
  maxEventMs = MAX_EVENT_MS,
  maxRequestMs = MAX_REQUEST_MS
} = {}) {
  const budget = {
    spent: 0,
    matches(text, { start, end } = {}) {
      const startTime = toTime(start);
      const endTime = toTime(end);
      // (no valid range to test against)
      if (startTime === null && endTime === null) return null;

      const remaining = maxRequestMs - budget.spent;
      if (remaining < 1) return null;

      const { context, script } = getSandbox();
      context.args = { text, start: startTime, end: endTime };
      const timeout = Math.max(1, Math.floor(Math.min(maxEventMs, remaining)));
      const began = performance.now();
      let timedOut = false;
      try {
        return script.runInContext(context, { timeout }) === true;
      } catch (err) {
        if (err?.code !== TIMEOUT_CODE) throw err;
        timedOut = true;
        return null;
      } finally {
        context.args = null;
        //
        // (a rule that timed out spent all it was given: the timer can fire
        // a little before its time has passed by the clock here, which left
        // a millisecond or so of the request's time for more rules)
        //
        const elapsed = performance.now() - began;
        budget.spent += timedOut ? Math.max(elapsed, timeout) : elapsed;
      }
    }
  };
  return budget;
}

//
// ical.js expands the rules of a VTIMEZONE itself, when a time in that zone is
// converted or compared, and that cannot be interrupted either
// (`FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30` never returns).  It does so again for
// a time in a later year, and for every time if the zone has no changes, and
// then walks the changes near each time.  An event with such zones can be
// stored by PUT or arrive by email as an invite, and it is read by any code
// that has its dates, so all of that is bounded here.
//
// The zones of one calendar object share a number of steps.  This is not a time
// limit, as the dates are stored: they must not depend on how busy the server
// is.  Once the steps are spent no rule is expanded: a zone keeps the changes
// that it has, or else has its standard offset all year.  So does a zone with a
// rule that ical.js cannot read, as the error would fail every query of the
// calendar with the event.
//
// (the app counts the same steps, see src/utils/ical.ts there)
//
const MAX_ZONE_STEPS = 250_000;

// steps taken for the zones of each calendar object
const zoneSteps = new WeakMap();

const outOfSteps = new Error('Time zones take too many steps');

// the zones being expanded: `steps` left, and the `weight` of each step
let expansion = null;

function countSteps(steps) {
  if (!expansion) return;
  expansion.steps -= steps * expansion.weight;
  if (expansion.steps < 0) throw outOfSteps;
}

// every loop of an expansion goes through one of these
for (const [target, name] of [
  [ICAL.Time, 'daysInMonth'],
  [ICAL.Time.prototype, 'dayOfYear'],
  [ICAL.RecurIterator.prototype, 'ruleDayOfWeek'],
  [ICAL.Timezone, 'adjust_change']
]) {
  const original = target[name];
  target[name] = function (...args) {
    countSteps(1);
    return original.apply(this, args);
  };
}

const { _ensureCoverage, _expandComponent } = ICAL.Timezone.prototype;

//
// Outlook has its yearly rules start in 1601.  For dates from 1970 they are
// expanded from 1968 (a leap year, for a start on 29 February).
//
const FIRST_YEAR = 1968;

function getStart(dtstart, rule) {
  if (
    dtstart.year >= FIRST_YEAR ||
    rule?.freq !== 'YEARLY' ||
    rule.interval !== 1 ||
    rule.count ||
    rule.parts.BYWEEKNO ||
    rule.until?.year < 1970
  )
    return dtstart;
  const start = dtstart.clone();
  start.year = FIRST_YEAR;
  return start;
}

ICAL.Timezone.prototype._expandComponent = function (
  observance,
  year,
  changes
) {
  const { length } = observance.jCal[1];
  expansion.weight = 1;
  countSteps(1 + length);

  const rule = observance.getFirstPropertyValue('rrule');
  const values = Object.values(rule?.parts || {}).flat().length;
  // (each value and each property is gone through again at every step)
  expansion.weight += Math.floor(values / 10) + Math.floor(length / 100);

  let dtstart = observance.getFirstProperty('dtstart');
  if (dtstart && !this.expandsFromStart) {
    const start = getStart(dtstart.getFirstValue(), rule);
    dtstart = { getFirstValue: () => start };
  }

  return _expandComponent.call(
    this,
    {
      name: observance.name,
      hasProperty: (name) => observance.hasProperty(name),
      getAllProperties: (name) => observance.getAllProperties(name),
      getFirstProperty: (name) =>
        name === 'dtstart' ? dtstart : observance.getFirstProperty(name)
    },
    year,
    changes
  );
};

// a number that sorts times as they are written
function toSortable({ year, month, day, hour, minute, second }) {
  return (
    ((((year * 100 + month) * 100 + day) * 100 + hour) * 100 + minute) * 100 +
    second
  );
}

// order the changes by the local time that ical.js compares them by
function sortChanges(zone) {
  for (const change of zone.changes) {
    const local = { ...change };
    ICAL.Timezone.adjust_change(
      local,
      0,
      0,
      0,
      Math.min(change.utcOffset, change.prevUtcOffset)
    );
    change.start = toSortable(local);
  }

  zone.changes.sort((a, b) => a.start - b.start);
}

// the standard offset of the zone as its only change
function setStandardOffset(zone) {
  let utcOffset = 0;
  try {
    utcOffset = zone.component
      .getFirstSubcomponent('standard')
      .getFirstPropertyValue('tzoffsetto')
      .toSeconds();
  } catch {}

  zone.changes = [
    {
      year: -1,
      month: 1,
      day: 1,
      hour: 0,
      minute: 0,
      second: 0,
      is_daylight: false,
      utcOffset,
      prevUtcOffset: utcOffset,
      start: Number.NEGATIVE_INFINITY
    }
  ];
}

ICAL.Timezone.prototype._ensureCoverage = function (year) {
  const fromStart = this.expandsFromStart || year < 1970;
  if (
    this.expandedUntilYear > 0 &&
    this.expandedUntilYear >= year &&
    this.expandsFromStart === fromStart
  )
    return;

  const owner = this.component.parent || this.component;
  const { changes, expandedUntilYear } = this;
  const outer = expansion;
  expansion = {
    steps: outer?.steps ?? zoneSteps.get(owner) ?? MAX_ZONE_STEPS,
    weight: 1
  };
  // (each expansion has all changes since the start)
  this.changes = [];
  this.expandsFromStart = fromStart;
  // (a rule can start at a time in its own zone)
  this.expandedUntilYear = Number.POSITIVE_INFINITY;

  try {
    countSteps(1);
    // (further ahead the second time, so dates years apart need few of them)
    _ensureCoverage.call(
      this,
      changes.length > 0 ? Math.max(year + 30, expandedUntilYear) : year
    );
    sortChanges(this);
  } catch {
    if (changes.length > 0) this.changes = changes;
    else setStandardOffset(this);
    this.expandedUntilYear = Number.POSITIVE_INFINITY;
  } finally {
    // (a rule can start at a time in another zone)
    if (outer) outer.steps = expansion.steps;
    else zoneSteps.set(owner, expansion.steps);
    expansion = outer;
  }
};

// the last change before a time, so that ical.js has none to walk
ICAL.Timezone.prototype._findNearbyChange = function (time) {
  const start = toSortable(time);
  let low = 0;
  let high = this.changes.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (this.changes[middle].start <= start) low = middle + 1;
    else high = middle;
  }

  return Math.max(0, low - 1);
};

//
// The zone of a date is looked up here once per name: ical.js goes through all
// components again for each date with a TZID that has no VTIMEZONE, and throws
// at a VTIMEZONE without a TZID.
//
const zoneComponents = new WeakMap();
const { getTimeZoneByID } = ICAL.Component.prototype;

ICAL.Component.prototype.getTimeZoneByID = function (tzid) {
  if (this.parent || !this._timezoneCache || this._timezoneCache.has(tzid))
    return getTimeZoneByID.call(this, tzid);

  const { length } = this.jCal[2];
  let zones = zoneComponents.get(this);
  // (one can be added later)
  if (zones?.length !== length) {
    zones = { length, byId: new Map() };
    for (const component of this.getAllSubcomponents('vtimezone')) {
      const id = component.getFirstPropertyValue('tzid');
      if (id && !zones.byId.has(id)) zones.byId.set(id, component);
    }

    zoneComponents.set(this, zones);
  }

  const component = zones.byId.get(tzid);
  if (!component) return null;

  const zone = new ICAL.Timezone({ component, tzid });
  this._timezoneCache.set(tzid, zone);
  return zone;
};

//
// It also normalizes a time month by month, which does not end in any useful
// time for `DURATION:P999999999999999D`: the days are first brought within a
// year or so of the date they lead to.
//
const SECONDS_PER_DAY = 86_400;

// (JavaScript has no dates past 100 million days from 1970)
const MAX_DAYS = 1e9;
const MAX_YEAR = 1e6;

// days from the year 0 (ical.js has the Gregorian leap years from 1753)
function getDaysBefore(year) {
  const last = Math.max(year, 1753) - 1;
  const skipped = Math.floor(last / 100) - Math.floor(last / 400) - 13;
  return year * 365 + Math.ceil(year / 4) - skipped;
}

const { adjust } = ICAL.Time.prototype;

ICAL.Time.prototype.adjust = function (days, hours, minutes, seconds, other) {
  const time = other || this._time;
  let total = time.day + days;
  if (!time.isDate)
    total +=
      ((time.hour + hours) * 3600 +
        (time.minute + minutes) * 60 +
        time.second +
        seconds) /
      SECONDS_PER_DAY;

  if (Math.abs(total) > MAX_DAYS) {
    // (still an invalid date once it is converted)
    Object.assign(time, {
      year: Math.sign(total) * MAX_YEAR,
      month: 1,
      day: 1,
      hour: 0,
      minute: 0,
      second: 0
    });
    this._cachedUnixTime = null;
    return this;
  }

  if (Math.abs(total) > 1000) {
    const year = time.year + Math.floor((time.month - 1) / 12);
    const month = time.month - (year - time.year) * 12;
    const before =
      getDaysBefore(year) +
      ICAL.Time.daysInYearPassedMonth[ICAL.Time.isLeapYear(year) ? 1 : 0][
        month - 1
      ];
    time.year = Math.floor((before + total) / 365.2425);
    time.month = 1;
    time.day += before - getDaysBefore(time.year);
  }

  return adjust.call(this, days, hours, minutes, seconds, other);
};

module.exports = {
  createRecurrenceBudget,
  MAX_EVENT_MS,
  MAX_REQUEST_MS
};
