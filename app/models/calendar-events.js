/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const ICAL = require('ical.js');
const isSANB = require('is-string-and-not-blank');
const mongoose = require('mongoose');
const validationErrorTransform = require('mongoose-validation-error-transform');

// <https://github.com/Automattic/mongoose/issues/5534>
mongoose.Error.messages = require('@ladjs/mongoose-error-messages');

const Calendars = require('#models/calendars');
const getEventEnd = require('#helpers/get-event-end');
const {
  dummyProofModel,
  dummySchemaOptions,
  sqliteVirtualDB
} = require('#helpers/mongoose-to-sqlite');
// (bounds the time that ical.js takes for the time zones of an event)
// eslint-disable-next-line import/no-unassigned-import
require('#helpers/recurrence-budget');

// TODO: note that there is a bug with timezone for recurring events
// <https://github.com/jens-maus/node-ical/pull/231>
const CalendarEvents = new mongoose.Schema(
  {
    /*
    // <https://github.com/jens-maus/node-ical/blob/228ee19ed8af5177ab5139c82c32a15d5179f228/node-ical.d.ts#L153>
    method: {
      type: String,
      enum: [
        null,
        'PUBLISH',
        'REQUEST',
        'REPLY',
        'ADD',
        'CANCEL',
        'REFRESH',
        'COUNTER',
        'DECLINECOUNTER'
      ]
    },
    */

    // via `ctx.state.params.eventId` from `caldav-adapter`
    eventId: {
      type: String,
      required: true,
      index: true
    },

    // for sync-collection
    // TODO: delete after 30d if set
    deleted_at: {
      type: Date,
      index: true
    },

    //
    // Original resource path (href) for CalDAV sync-collection responses.
    // This ensures the URL in responses matches what clients originally used.
    // See: https://www.rfc-editor.org/rfc/rfc6578.html (sync-collection)
    //
    // For backwards compatibility with existing events that don't have this field,
    // the caldav-adapter will fall back to constructing the URL from eventId.
    //
    href: {
      type: String,
      index: true
    },

    /*
    // <https://github.com/jens-maus/node-ical/blob/228ee19ed8af5177ab5139c82c32a15d5179f228/node-ical.d.ts#L65-L94>
    dtstamp: Date,
    uid: {
      type: String,
      required: true
    },
    */
    calendar: {
      type: mongoose.Schema.ObjectId,
      ref: Calendars,
      required: true,
      index: true
    },

    // Component type to differentiate between events and tasks
    componentType: {
      type: String,
      // enum: ['VEVENT', 'VTODO'],
      default: 'VEVENT',
      index: true
    },
    /*
    sequence: String,
    transparency: {
      type: String,
      enum: [null, 'TRANSPARENT', 'OPAQUE']
    },
    class: {
      type: String,
      enum: [null, 'PUBLIC', 'PRIVATE', 'CONFIDENTIAL']
    },
    summary: mongoose.Schema.Types.Mixed,
    start: Date,
    datetype: {
      type: String,
      enum: [null, 'date-time', 'date']
    },
    end: Date,
    location: mongoose.Schema.Types.Mixed,
    description: mongoose.Schema.Types.Mixed,
    url: {
      type: String,
      validator: (v) =>
        v === null ||
        v === undefined ||
        isURL(v, { require_tld: false, require_valid_protocol: false })
    },

    // TODO: PERCENT-COMPLETE is Number between 0 and 100
    completion: mongoose.Schema.Types.Mixed,

    created: Date,
    lastmodified: Date,

    attendee: mongoose.Schema.Types.Mixed,
    recurrences: mongoose.Schema.Types.Mixed,
    status: {
      type: String,
      // VEVENT: TENTATIVE, CONFIRMED, CANCELLED
      // VTODO: NEEDS-ACTION, IN-PROCESS, COMPLETED, CANCELLED
      enum: [null, 'TENTATIVE', 'CONFIRMED', 'CANCELLED', 'NEEDS-ACTION', 'IN-PROCESS', 'COMPLETED']
    },

    //
    // > "I am not entirely sure about these, leave them as any for now.."
    //
    // <https://github.com/jens-maus/node-ical/blob/228ee19ed8af5177ab5139c82c32a15d5179f228/node-ical.d.ts#L89>
    // <https://github.com/sebbo2002/ical-generator/blob/fd502c537bf1a1e2bb5ae3579815921715fac190/src/types.ts#L34-L39>
    //
    organizer: mongoose.Schema.Types.Mixed,
    geo: mongoose.Schema.Types.Mixed,
    recurrenceid: mongoose.Schema.Types.Mixed,
    */

    //
    // RFC 6638 Scheduling Extensions fields
    // @see https://tools.ietf.org/html/rfc6638
    //

    // Schedule tag for tracking scheduling changes (RFC 6638 Section 3.2.10)
    scheduleTag: {
      type: String,
      index: true
    },

    // iTIP method used for this event (RFC 5546)
    itipMethod: {
      type: String,
      enum: [
        null,
        'PUBLISH',
        'REQUEST',
        'REPLY',
        'ADD',
        'CANCEL',
        'REFRESH',
        'COUNTER',
        'DECLINECOUNTER'
      ]
    },

    // Organizer email for scheduling
    organizerEmail: {
      type: String,
      lowercase: true,
      trim: true,
      index: true
    },

    // Attendees with their participation status
    attendees: [
      {
        email: {
          type: String,
          lowercase: true,
          trim: true
        },
        cn: String,
        partstat: {
          type: String,
          enum: [
            'NEEDS-ACTION',
            'ACCEPTED',
            'DECLINED',
            'TENTATIVE',
            'DELEGATED'
          ],
          default: 'NEEDS-ACTION'
        },
        role: {
          type: String,
          enum: [
            'CHAIR',
            'REQ-PARTICIPANT',
            'OPT-PARTICIPANT',
            'NON-PARTICIPANT'
          ],
          default: 'REQ-PARTICIPANT'
        }
      }
    ],

    // Sequence number for tracking event updates
    sequence: {
      type: Number,
      default: 0
    },

    ical: {
      type: String,
      async validate(ics) {
        // > ical.sync.parseICS('BEGIN:VCALENDAR\nBEGIN:VEVENT\nEND:VEVENT\nEND:VCALENDAR')
        // {
        //   '770bc7b3-d4ec-4306-bbb0-a773e8206487': { type: 'VEVENT', params: [], end: 2024-01-27T20:43:19.700Z },
        //   vcalendar: { type: 'VCALENDAR' }
        // }
        // Also supports VTODO components for task management
        if (!isSANB(ics)) return false;

        // safeguard in case library isn't working for some reason
        const parsed = ICAL.parse(ics);
        if (!parsed || parsed.length === 0) {
          const err = new TypeError('ICAL.parse was not successful');
          err.parsed = parsed;
          throw err;
        }

        const comp = new ICAL.Component(parsed);
        if (!comp) throw new TypeError('ICAL.Component was not successful');

        const vevent = comp.getFirstSubcomponent('vevent');
        const vtodo = comp.getFirstSubcomponent('vtodo');

        if (!vevent && !vtodo)
          throw new TypeError('No valid VEVENT or VTODO component found');

        // Auto-detect and set component type
        if (vevent && !vtodo) {
          this.componentType = 'VEVENT';
        } else if (vtodo && !vevent) {
          this.componentType = 'VTODO';
        } else if (vevent && vtodo) {
          // If both exist, prioritize VEVENT for backward compatibility
          this.componentType = 'VEVENT';
        } else {
          this.componentType = 'VEVENT';
        }

        //
        // Performance: extract date fields and recurrence flag from the
        // ICS so that getEventsByDate can filter at the SQL level instead
        // of loading every event and parsing ICS in memory.
        //
        const primary = vevent || vtodo;
        if (primary) {
          // (`null` clears the date of an update that no longer has one)
          const dtstart = primary.getFirstPropertyValue('dtstart');
          this.dtstart =
            dtstart instanceof ICAL.Time ? dtstart.toJSDate() : null;

          // VEVENT uses DTEND (or DURATION), VTODO uses DUE
          const dtend = vevent
            ? getEventEnd(vevent)
            : primary.getFirstPropertyValue('due');
          this.dtend = dtend instanceof ICAL.Time ? dtend.toJSDate() : null;

          // Check for recurrence rules
          const hasRrule = primary.getFirstProperty('rrule');
          const hasRdate = primary.getFirstProperty('rdate');
          this.is_recurring = Boolean(hasRrule || hasRdate);
        }

        return true;
      }
    },

    //
    // Performance: denormalized date fields extracted from ICS on
    // create/update so getEventsByDate can filter at the SQL level.
    // For non-recurring events this eliminates ICS parsing entirely.
    //
    dtstart: {
      type: Date,
      index: true
    },
    dtend: {
      type: Date,
      index: true
    },
    is_recurring: {
      type: Boolean,
      default: false,
      index: true
    }

    // TODO: output the data types below and enforce them stricter

    /*
    // COMPLETED
    completed: mongoose.Schema.Types.Mixed,

    freebusy: {
      type: String,
      enum: [null, 'FREE', 'TENTATIVE', 'BUSY', 'OOF']
    },

    categories: [String],

    // TODO: `alarms` is not yet implemented (?)
    // <https://github.com/jens-maus/node-ical/issues/298>

    // x = [
    //   { key: 'X-SOMETHING', value: 'SOMEVALUE' },
    //   ...
    // ]
    x: mongoose.Schema.Types.Mixed
    */
  },
  dummySchemaOptions
);

// TODO: test that timezone in VCALENDAR works properly

// Composite index for efficient querying of non-deleted events per calendar
CalendarEvents.index({ calendar: 1, deleted_at: 1 });

// Composite index for date-range queries (getEventsByDate)
// Covers: WHERE calendar = ? AND deleted_at IS NULL AND dtstart <= ? AND dtend >= ?
CalendarEvents.index({ calendar: 1, deleted_at: 1, dtstart: 1, dtend: 1 });

// Composite index for component type filtering
CalendarEvents.index({ calendar: 1, deleted_at: 1, componentType: 1 });

CalendarEvents.plugin(sqliteVirtualDB);
CalendarEvents.plugin(validationErrorTransform);

module.exports = dummyProofModel(
  mongoose.model('CalendarEvents', CalendarEvents)
);
