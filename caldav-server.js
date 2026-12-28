/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { randomUUID } = require('node:crypto');
const { Buffer } = require('node:buffer');
const path = require('node:path');
const { Readable } = require('node:stream');

// const getUuid = require('@forwardemail/uuid-by-string');
const API = require('@ladjs/api');
const ms = require('ms');
const rawBody = require('raw-body');
const basicAuth = require('basic-auth');
const Boom = require('@hapi/boom');
const ICAL = require('ical.js');
const caldavAdapter = require('caldav-adapter');
const etag = require('etag');
const falso = require('@ngneat/falso');

const isSANB = require('is-string-and-not-blank');
const mongoose = require('mongoose');
const uuid = require('uuid');
const { rrulestr } = require('rrule');
const sanitizeHtml = require('sanitize-html');

const deduplicateCalendarEvents = require('#helpers/deduplicate-calendar-events');
const ensureDavQuota = require('#helpers/ensure-dav-quota');
const forEachInBatches = require('#helpers/for-each-in-batches');
const Aliases = require('#models/aliases');
const CalendarEvents = require('#models/calendar-events');
const Calendars = require('#models/calendars');
const Domains = require('#models/domains');
const Emails = require('#models/emails');
const config = require('#config');
const env = require('#config/env');
const isCodeBug = require('#helpers/is-code-bug');
const isTimeoutError = require('#helpers/is-timeout-error');
const { createRecurrenceBudget } = require('#helpers/recurrence-budget');

// the XML parser of the adapter (a dependency of its own), to read a request
// as it will (see `limitXmlBody`)
const { DOMParser } = require(require.resolve('@xmldom/xmldom', {
  paths: [path.dirname(require.resolve('caldav-adapter'))]
}));
const createTangerine = require('#helpers/create-tangerine');
// eslint-disable-next-line import/no-unassigned-import
require('#helpers/polyfill-towellformed');
const i18n = require('#helpers/i18n');
const isEmail = require('#helpers/is-email');
const davApnsSubscribe = require('#helpers/dav-apns-subscribe');
const getApnTopic = require('#helpers/get-apn-topic');
const getEventEnd = require('#helpers/get-event-end');
const { sendApnCalendar } = require('#helpers/send-apn');
const sendNotification = require('#helpers/send-notification');
const { prepareICSForStorage } = require('#helpers/prepare-ics');
const setupAuthSession = require('#helpers/setup-auth-session');
const { processCalendarInvites } = require('#helpers/process-calendar-invites');
const {
  buildICS: buildICSHelper,
  detectAttendeePartstatChange,
  resetPartstatsOnSignificantChange,
  sendCalendarEmail
} = require('#helpers/send-calendar-email');
const { parseContentDispositionFilename } = require('#helpers/ical-filename');
const {
  isRecoverableRruleParseError,
  sanitizeRruleLines
} = require('#helpers/sanitize-rrule-lines');

//
// Return a DTSTART line that rrulestr can use as a recurrence anchor.
//
// Two normalisation steps are applied:
//
//   1. VALUE=DATE (all-day) → UTC datetime string.
//      rrulestr@2.8.1 silently ignores DTSTART;VALUE=DATE and falls back
//      to new Date() as the anchor, which collapses INTERVAL phase across
//      all all-day recurring events in the same request. Converting to a
//      UTC datetime preserves the correct calendar date while giving
//      rrulestr an anchor it will actually honour.
//
//   2. DUE property used as VTODO anchor → relabelled as DTSTART.
//      RFC 5545 §3.8.5.3 requires DTSTART as the RRULE anchor, but a
//      VTODO is allowed to carry only DUE (§3.6.2). When DTSTART is
//      absent we fall back to DUE; rrulestr needs it labelled DTSTART.
//
function toRruleDtstartLine(prop, propName) {
  const raw = prop.toICALString();
  // Normalise VALUE=DATE to UTC datetime (rrulestr ignores VALUE=DATE)
  if (/value=date(?!-time)/i.test(raw)) {
    const jsDate = prop.getFirstValue().toJSDate();
    const pad = (n) => String(n).padStart(2, '0');
    const utc =
      jsDate.getUTCFullYear() +
      pad(jsDate.getUTCMonth() + 1) +
      pad(jsDate.getUTCDate()) +
      'T' +
      pad(jsDate.getUTCHours()) +
      pad(jsDate.getUTCMinutes()) +
      pad(jsDate.getUTCSeconds()) +
      'Z';
    return 'DTSTART:' + utc;
  }

  // Relabel DUE → DTSTART when used as VTODO anchor
  if (propName === 'due') return raw.replace(/^DUE/, 'DTSTART');
  return raw;
}

//
// RFC 8607 Managed Attachments Constants
// <https://www.rfc-editor.org/rfc/rfc8607.html>
//
const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024; // 10 MB
const MAX_ATTACHMENTS_PER_RESOURCE = 10;
const DAV_HEADER_VALUE =
  '1, 3, calendar-access, calendar-schedule, calendar-auto-schedule, calendar-managed-attachments, calendar-managed-attachments-no-recurrence';

// an Extended MKCOL body only carries a few collection properties
const MKCOL_BODY_LIMIT = '1mb';

//
// The adapter answers a request for each thing its XML names, as often as it
// names it, and all at once: every node under "prop" (also a comment) for
// every object of a calendar (5,000 of them for 2,000 events are 10 million
// answers in the making, more than the process holds), with a copy of the
// text in it, the data of every object once more for each time it is asked
// for, what a calendar says of itself (its name, its description, its time
// zone) once more for each node that asks for it, every filter on every
// object (by a pattern made of its name, and with its text), and the hrefs
// of a calendar-multiget, which it finds with XPath in time that grows with
// the square of what the request holds (10,000 hold the process for a
// second, and the 300,000 its limit of 10 MB lets through for minutes).  Its
// parser goes on past what it cannot parse, printing each such thing, and
// reads some things at the cost of all of the body, or of the square of
// their length, without calling them an error (400 KB of space in a
// declaration took over a minute).
//
// A client names a few dozen properties, each of them once, asks for a few
// hundred objects at a time, and sets a name, a description and a time zone
// of a few KB, in XML that is well-formed: a request of more than this is
// refused, and one that is not well-formed, before the adapter reads it.
//
const XML_BODY_LIMIT = '1mb';
const MAX_XML_NODES = 256;
const MAX_XML_HREFS = 5000;
const MAX_XML_TOTAL = 4 * (MAX_XML_HREFS + MAX_XML_NODES);
const MAX_XML_DEPTH = 32;
const MAX_XML_FILTERS = 16;
const MAX_XML_PROPS = 32;
const MAX_XML_REPEATS = 4;
const MAX_XML_TEXT = 4096;
const MAX_XML_VALUE = 256;
const MAX_XML_EXTRAS = 16;
const MAX_CALENDAR_TEXT = 4 * MAX_XML_TEXT;
const XHTML = 'http://www.w3.org/1999/xhtml';

//
// Reads XML as the adapter's parser will (it is that parser, told to report
// what it reads here in place of making a document of it), and refuses it at
// the first thing that is too much, or that is not well-formed.  Returns the
// most nodes that a "prop" of it holds, the space between them aside.
//
function checkXml(text, isAnswered) {
  let reason;
  const refuse = (err) => {
    // (the parser catches what is thrown at it, and reports it as an error)
    reason ??= err;
    throw reason;
  };

  const malformed = () =>
    refuse(Boom.badRequest('The XML of the request is not well-formed'));
  const tooMuch = () =>
    refuse(
      Boom.entityTooLarge('Too many elements or too much text in the request')
    );

  // (two things the adapter's parser reads by a pattern that takes the
  // square of their length: a line that ends in a paragraph separator, and
  // the space in a declaration, as of a document type, that is neither a
  // comment nor CDATA)
  if (text.includes('\u2029')) malformed();
  for (let at = text.indexOf('<!'); at !== -1; at = text.indexOf('<!', at + 2))
    if (text[at + 2] !== '-' && !text.startsWith('CDATA[', at + 3)) malformed();

  const skip = () => {};
  const open = [];
  const names = new Set();
  let hasRoot = false;
  let isCdata = false;
  let isRead = false;
  let total = 0;
  let extras = 0;
  let warnings = 0;
  let props = 0;
  let inside = 0;
  let copied = 0;

  // A node in the element that is open: an element of a name, or text and
  // the like of a length
  function add(name, length = 0, isBlank = false) {
    if (++total > MAX_XML_TOTAL) tooMuch();
    const parent = open.at(-1);
    if (!parent) {
      // (around the request's element the adapter's parser goes through all
      // that is there again for each node: a declaration, a comment, space;
      // and the adapter looks a REPORT up by the name of its element, among
      // which it finds what every object has)
      if (
        name ? hasRoot || name in Object.prototype : ++extras > MAX_XML_EXTRAS
      )
        malformed();
      hasRoot ||= Boolean(name);
      return;
    }

    // (the space between two nodes, which costs next to nothing to answer;
    // after other text it is one more text, to put together with it)
    const isSpace = isBlank && !parent.isText;
    parent.isText = false;
    // (only a calendar-multiget is read for its hrefs alone, and for the
    // space between two of them: more of it than one text is put together
    // at the cost of all the hrefs)
    if (parent.isMultiget && name === 'href') parent.hrefs++;
    else if (!parent.isMultiget || !isSpace) parent.nodes++;
    if (parent.name === 'prop' && !isSpace)
      props = Math.max(props, ++parent.asked);
    // (the data of an object is built once more for each time it is asked
    // for, and what a calendar says of itself is copied for each: a client
    // names a property once)
    if (parent.name === 'prop' && name) {
      parent.times ??= new Map();
      const times = (parent.times.get(name) ?? 0) + 1;
      parent.times.set(name, times);
      if (times > (name === 'calendar-data' ? 1 : MAX_XML_REPEATS)) tooMuch();
    }

    // (a property is answered for each object with the text in it, which is
    // looked for in all that it holds, and a filter is matched with each
    // object by its text; what a request sets, a calendar says of itself)
    if (parent.isCopied) {
      inside++;
      if (!name) copied += length;
    }

    if (
      parent.nodes >
        (parent.name === 'comp-filter' ? MAX_XML_FILTERS : MAX_XML_NODES) ||
      parent.hrefs > MAX_XML_HREFS ||
      inside > MAX_XML_NODES ||
      copied > (isAnswered ? MAX_XML_TEXT : MAX_CALENDAR_TEXT)
    )
      tooMuch();
  }

  new DOMParser({
    domBuilder: {
      // (text after the last tag is made a node of the document itself)
      doc: { createTextNode: malformed },
      startDocument: skip,
      endDocument() {
        isRead = true;
      },
      startPrefixMapping: skip,
      endPrefixMapping: skip,
      startElement(uri, localName, qName, attributes) {
        // (an element of XHTML is read as HTML is: a script up to its end
        // tag, which is looked for in all of the body; and a prefix that
        // was not declared is looked up among what every object has)
        if (uri === XHTML || (uri !== undefined && typeof uri !== 'string'))
          malformed();
        add(localName);
        const parent = open.at(-1);
        open.push({
          name: localName,
          nodes: 0,
          hrefs: 0,
          asked: 0,
          isText: false,
          isMultiget: !parent && localName === 'calendar-multiget',
          isCopied:
            Boolean(parent) &&
            (parent.isCopied ||
              parent.name === 'prop' ||
              parent.name === 'filter')
        });
        // (the end tag of each new name is looked for in all of the body)
        names.add(qName);
        if (
          open.length > MAX_XML_DEPTH ||
          names.size > MAX_XML_NODES / 2 ||
          attributes.length > MAX_XML_NODES
        )
          tooMuch();
        // (the name of a filter, a time, a namespace)
        for (let i = 0; i < attributes.length; i++)
          if (attributes.getValue(i).length > MAX_XML_VALUE) tooMuch();
      },
      endElement() {
        open.pop();
      },
      characters(chars, start, length) {
        // (what the parser cannot read it takes for text, a "<" at a time
        // and CDATA that does not end, having looked through all of the body
        // for its end)
        if (length < 0 || (chars === '<' && length === 1)) malformed();
        const text = chars.slice(start, start + length);
        const isBlank = !text.trim();
        // (around the request's element, text other than space is not read,
        // and CDATA is an error to the adapter's parser, not to this one)
        if (open.length === 0 && (isCdata || !isBlank)) malformed();
        add(null, text.length, isBlank && !isCdata);
        if (open.length > 0) open.at(-1).isText = true;
      },
      comment(chars, start, length) {
        add(null, length);
      },
      processingInstruction(target, data) {
        add(null, data.length);
      },
      startCDATA() {
        isCdata = true;
      },
      endCDATA() {
        isCdata = false;
      }
    },
    errorHandler: {
      // (it goes on past an error, and past any number of warnings)
      warning() {
        if (++warnings > MAX_XML_EXTRAS) malformed();
      },
      error: malformed,
      fatalError: malformed
    }
  }).parseFromString(text);
  // (a parser that does not report what it reads is not the one this is for)
  if (!isRead) throw new TypeError('The XML of the request was not read');
  return props;
}

//
// The adapter answers each node under "prop" for each object that it lists,
// all at once: a client asks a few properties of the objects of a calendar
// (256 of them, of 2,000 objects, held the process for 3 seconds).
//
function limitProps(ctx) {
  if (ctx.state.props > MAX_XML_PROPS)
    throw Boom.entityTooLarge('Too many properties asked of each object');
}

//
// What a calendar says of itself (its name, its description, its color and
// its time zone, the longest of them) is answered once more for each node
// that asks for it, of each calendar that is listed: a megabyte of it, asked
// for 256 times, held the process for half a minute.  And all of it is read
// with the calendar for each request to it: the X- properties that the
// upload of a calendar took from its file, 550,000 of them in 10 MB, took a
// second each time.  So a request sets no more than a client does, an upload
// stores as much, and of what was stored before as much is answered.
//
function limitCalendar(calendar) {
  for (const key of [
    'name',
    'description',
    'color',
    'timezone',
    'prodId',
    'scale',
    'source',
    'url'
  ])
    if (
      typeof calendar?.[key] === 'string' &&
      calendar[key].length > MAX_CALENDAR_TEXT
    )
      calendar[key] = calendar[key].slice(0, MAX_CALENDAR_TEXT);
  return calendar;
}

//
// A calendar-multiget is answered with a copy of each object it names (by the
// last part of an href, in more than one spelling), and the adapter asks for
// them all at once: a thousand hrefs to one event of 1 MB were a response of
// 1 GB.  So a REPORT is answered for an object a few times at most, by its
// name before it is read and by what was found for it.
//
const MAX_REPORT_REPEATS = 4;

function countReported(ctx, key) {
  if (ctx.method !== 'REPORT') return;
  ctx.state.reported ??= new Map();
  const count = (ctx.state.reported.get(key) ?? 0) + 1;
  if (count > MAX_REPORT_REPEATS)
    throw Boom.badRequest('An object is asked for too many times');
  ctx.state.reported.set(key, count);
}

// A request to read `body` from, in place of the one it was read from (with
// what else that one carries: its headers, and what the logs know it by)
function withBody(source, body) {
  const req = Readable.from(body.length > 0 ? [body] : [], {
    objectMode: false
  });
  for (const key of Reflect.ownKeys(source))
    if (!(key in req)) req[key] = source[key];
  req.headers = source.headers;
  return req;
}

// Reads the XML of a request within those limits (once it is authenticated),
// and gives the adapter the body to read in its place
async function limitXmlBody(ctx) {
  const source = ctx.req;
  // (a request whose client has gone is the adapter's to report)
  if (!ctx.request.type.includes('xml') || !source.readable) return;
  let body;
  try {
    body = await rawBody(source, { limit: XML_BODY_LIMIT });
  } catch (err) {
    // (the rest of a body over the limit is read and dropped, so that the
    // connection can take the answer, and the next request)
    if (err.type === 'entity.too.large') source.resume();
    throw err;
  }

  // (as the adapter decodes it, and parses it unless it is empty)
  const text = body.toString('utf8').replace(/^\uFEFF/, '');
  if (text.trim())
    ctx.state.props = checkXml(
      text,
      ctx.method === 'PROPFIND' || ctx.method === 'REPORT'
    );
  ctx.req = withBody(source, body);
}

//
// RFC 5689: Extended MKCOL body -> RFC 4791 MKCALENDAR body.
// tasks.org (via dav4jvm) sends MKCOL instead of MKCALENDAR to create new
// task lists; the caldav-adapter only handles MKCALENDAR.
//
//   <D:mkcol><D:set><D:prop>...</D:prop></D:set></D:mkcol>
//   <CAL:mkcalendar><D:set><D:prop>...</D:prop></D:set></CAL:mkcalendar>
//
// The <mkcol> tags (with any namespace prefix) become <C:mkcalendar>, with
// the CalDAV namespace declared unless a prefix is already bound to it (so
// the adapter's XPath /CAL:mkcalendar/D:set/D:prop matches).
//
function rewriteMkcolBody(body) {
  const calNsMatch = body.match(
    /xmlns:(\w+)=["']urn:ietf:params:xml:ns:caldav["']/
  );
  const calPrefix = calNsMatch ? calNsMatch[1] : 'C';
  const nsDecl = calNsMatch ? '' : ' xmlns:C="urn:ietf:params:xml:ns:caldav"';
  return body
    .replace(/<([\w-]*:)?mkcol([\s>])/i, `<${calPrefix}:mkcalendar${nsDecl}$2`)
    .replace(/<\/([\w-]*:)?mkcol\s*>/i, `</${calPrefix}:mkcalendar>`);
}

//
// Reminders (DEFAULT_TASK_CALENDAR_NAME)
//
const I18N_SET_REMINDERS = new Set([
  ...Object.values({
    ar: 'تذكيرات', // (tadhkīrāt) - No capitalization in Arabic script
    cs: 'Připomínky',
    da: 'Påmindelser',
    de: 'Erinnerungen',
    en: 'Reminders',
    es: 'Recordatorios',
    fi: 'Muistutukset',
    fr: 'Rappels',
    he: 'תזכורות', // (tazkorot) - No capitalization in Hebrew script
    hu: 'Emlékeztetők',
    id: 'Pengingat',
    it: 'Promemoria',
    ja: 'リマインダー', // (rimaindā) - No capitalization in Japanese script
    ko: '리마인더', // (rimaideo) or '알림' (allim) - No capitalization in Korean script
    nl: 'Herinneringen',
    no: 'Påminnelser',
    pl: 'Przypomnienia',
    pt: 'Lembretes',
    ru: 'Напоминания', // (Napominaniya)
    sv: 'Påminnelser',
    th: 'การแจ้งเตือน', // (kān jâeng dtôn) - No capitalization in Thai script
    tr: 'Hatırlatıcılar',
    uk: 'Нагадування', // (Nahaduvannya)
    vi: 'Lời nhắc',
    zh: '提醒' // (tíxǐng) - No capitalization in Chinese script
  }),
  //
  // Alternates
  //

  // ko
  '알림' // (allim) No capitalization in Korean script
]);

//
// Tasks
//
const I18N_SET_TASKS = new Set([
  ...Object.values({
    ar: 'مهام', // (mahām) - No capitalization in Arabic script
    cs: 'Úkoly',
    da: 'Opgaver',
    de: 'Aufgaben',
    en: 'Tasks',
    es: 'Tareas',
    fi: 'Tehtävät',
    fr: 'Tâches',
    he: 'משימות', // (mesimot) - No capitalization in Hebrew script
    hu: 'Feladatok',
    id: 'Tugas',
    it: 'Attività', // or 'Compiti'
    ja: 'タスク', // (tasuku) or '任務' (ninmu) - No capitalization in Japanese script
    ko: '작업', // (jageop) or '태스크' (taeseukeu) - No capitalization in Korean script
    nl: 'Taken',
    no: 'Oppgaver',
    pl: 'Zadania',
    pt: 'Tarefas',
    ru: 'Задачи', // (Zadachi)
    sv: 'Uppgifter',
    th: 'งาน', // (ngān) - No capitalization in Thai script
    tr: 'Görevler',
    uk: 'Завдання', // (Zavdannya)
    vi: 'Nhiệm vụ',
    zh: '任务' // (rènwù) - No capitalization in Chinese script
  }),

  //
  // Alternates
  //

  // it
  'Compiti',
  // ja
  '任務', // (ninmu)
  // ko
  '태스크' // (taeseukeu)
]);

//
// Appointments
//
const I18N_SET_APPOINTMENTS = new Set([
  ...Object.values({
    ar: 'مواعيد', // (mawāʿīd) - No capitalization in Arabic script
    cs: 'Schůzky',
    da: 'Aftaler',
    de: 'Termine',
    en: 'Appointments',
    es: 'Citas',
    fi: 'Tapaamiset',
    fr: 'Rendez-vous',
    he: 'פגישות', // (pgishot) - No capitalization in Hebrew script
    hu: 'Találkozók',
    id: 'Janji temu',
    it: 'Appuntamenti',
    ja: '予定', // (yotei) or 'アポイントメント' (apointomento) - No capitalization in Japanese script
    ko: '약속', // (yaksok) or '예약' (yeyak) - No capitalization in Korean script
    nl: 'Afspraken',
    no: 'Avtaler',
    pl: 'Spotkania', // or 'Terminy'
    pt: 'Compromissos',
    ru: 'Встречи', // (Vstrechi) or 'Назначения' (Naznacheniya)
    sv: 'Möten', // or 'Bokningar'
    th: 'นัดหมาย', // (nat māi) - No capitalization in Thai script
    tr: 'Randevular',
    uk: 'Зустрічі', // (Zustrichi) or 'Призначення' (Pryznachennya)
    vi: 'Cuộc hẹn',
    zh: '预约' // (yùyuē) - No capitalization in Chinese script
  }),
  //
  // Alternates
  //
  // ja
  'アポイントメント', // (apointomento)
  // ko
  '예약', // (yeyak)
  // pl
  'Terminy',
  // ru
  'Назначения', // (Naznacheniya)
  // sv
  'Bokningar', // Already capitalized as provided, correct as is
  // uk
  'Призначення' // (Pryznachennya)
]);

// Events
const I18N_SET_EVENTS = new Set([
  ...Object.values({
    ar: 'أحداث', // (aḥdāth) - No capitalization in Arabic script
    cs: 'Události',
    da: 'Begivenheder',
    de: 'Ereignisse', // or 'Veranstaltungen'
    en: 'Events',
    es: 'Eventos',
    fi: 'Tapahtumat',
    fr: 'Événements',
    he: 'אירועים', // (irua’im) - No capitalization in Hebrew script
    hu: 'Események',
    id: 'Acara',
    it: 'Eventi',
    ja: 'イベント', // (ibento) or '行事' (gyōji) - No capitalization in Japanese script
    ko: '이벤트', // (ibenteu) or '행사' (haengsa) - No capitalization in Korean script
    nl: 'Evenementen',
    no: 'Hendelser', // or 'Arrangementer'
    pl: 'Wydarzenia',
    pt: 'Eventos',
    ru: 'События', // (Sobytiya)
    sv: 'Evenemang',
    th: 'เหตุการณ์', // (hētukān) or 'งาน' (ngān) - No capitalization in Thai script
    tr: 'Etkinlikler',
    uk: 'Події', // (Podiyi)
    vi: 'Sự kiện',
    zh: '活动' // (huódòng) or '事件' (shìjiàn) - No capitalization in Chinese script
  }),

  //
  // Alternates
  //

  // de
  'Veranstaltungen',
  // ja
  '行事', // (gyōji) - No capitalization in Japanese script
  // ko
  '행사', // (haengsa) - No capitalization in Korean script
  // no
  'Arrangementer',
  // th
  'งาน', // (ngān) - No capitalization in Thai script
  // zh
  '事件' // (shìjiàn) - No capitalization in Chinese script
]);

// Default
const I18N_SET_DEFAULT = new Set(
  Object.values({
    ar: 'افتراضي', // (iftirāḍī) - No capitalization in Arabic script
    cs: 'Výchozí',
    da: 'Standard',
    de: 'Standard',
    en: 'Default',
    es: 'Predeterminado',
    fi: 'Oletus',
    fr: 'Par défaut',
    he: 'ברירת מחדל', // (brerat machdal) - No capitalization in Hebrew script
    hu: 'Alapértelmezett',
    id: 'Bawaan',
    it: 'Predefinito',
    ja: 'デフォルト', // (deforuto) - No capitalization in Japanese script
    ko: '기본', // (gibon) - No capitalization in Korean script
    nl: 'Standaard',
    no: 'Standard',
    pl: 'Domyślny',
    pt: 'Padrão',
    ru: 'По умолчанию', // (Po umolchaniyu)
    sv: 'Standard',
    th: 'ค่าเริ่มต้น', // (khâ rûem dtôn) - No capitalization in Thai script
    tr: 'Varsayılan',
    uk: 'За замовчуванням', // (Za zamovchuvannyam)
    vi: 'Mặc định',
    zh: '默认' // (mòrèn) - No capitalization in Chinese script
  })
);

// Calendar
const I18N_CALENDAR = {
  ar: 'تقويم', // (taqwīm) - No capitalization in Arabic script
  cs: 'Kalendář',
  da: 'Kalender',
  de: 'Kalender',
  en: 'Calendar',
  es: 'Calendario',
  fi: 'Kalenteri',
  fr: 'Calendrier',
  he: 'לוח שנה', // (luach shana) - No capitalization in Hebrew script
  hu: 'Naptár',
  id: 'Kalender',
  it: 'Calendario',
  ja: 'カレンダー', // (karendā) - No capitalization in Japanese script
  ko: '달력', // (dallyeok) - No capitalization in Korean script
  nl: 'Kalender',
  no: 'Kalender',
  pl: 'Kalendarz',
  pt: 'Calendário',
  ru: 'Календарь', // (Kalendar)
  sv: 'Kalender',
  th: 'ปฏิทิน', // (patithin) - No capitalization in Thai script
  tr: 'Takvim',
  uk: 'Календар', // (Kalendar)
  vi: 'Lịch',
  zh: '日历' // (rìlì) - No capitalization in Chinese script
};
const I18N_SET_CALENDAR = new Set(Object.values(I18N_CALENDAR));

// DEFAULT_CALENDAR_NAME
const I18N_SET_DEFAULT_CALENDAR_NAME = new Set([
  ...I18N_SET_CALENDAR,
  ...I18N_SET_EVENTS,
  ...I18N_SET_DEFAULT
]);

//
// Redis key prefix and TTL for caching that default calendars have
// already been ensured for a given alias.  Mirrors the pattern used
// by `ensureDefaultMailboxes` in helpers/ensure-default-mailboxes.js.
//
const ENSURE_CALENDAR_CACHE_PREFIX = 'caldav_cal_ensured:';
const ENSURE_CALENDAR_CACHE_TTL = ms('1h');

//
// Redis negative-cache for processCalendarInvites.
// When the MongoDB query returns zero pending invites we cache that
// fact so subsequent CalDAV requests from the same alias skip the
// round-trip to MongoDB entirely.  The TTL is intentionally short
// (30 s) so newly queued invites are picked up promptly.
//
const PROCESS_INVITES_CACHE_PREFIX = 'caldav_inv_empty:';
const PROCESS_INVITES_CACHE_TTL = ms('30s');

//
// In-flight guard: prevents duplicate concurrent processCalendarInvites
// runs for the same alias.  CalDAV clients (e.g. Fantastical) send
// 5-10 requests per sync, each of which triggers authentication.
// Without this guard, every request would start its own invite
// processing, creating a thundering herd of WSP calls.
//
const _inviteProcessingInflight = new Map();

async function ensureDefaultCalendars(ctx) {
  //
  // this only gets run if there are *zero* calendars on Android/Windows/etc
  // otherwise if on Apple this ensures that there
  // is a "Calendar" (DEFAULT_CALENDAR_NAME) and "Reminders" (DEFAULT_TASK_CALENDAR_NAME) created
  //
  const calendarDefaults = {
    // db virtual helper
    instance: this,
    session: ctx.state.session,
    //
    // calendar obj
    //
    description: config.urls.web,
    prodId: `-//forwardemail.net//caldav//${ctx.locale.toUpperCase()}`,
    //
    // NOTE: instead of using timezone from IP we use
    //       their last time zone set in a browser session
    //       (this is way more accurate and faster)
    //
    //       here were some alternatives though during R&D:
    //       * <https://github.com/runk/node-maxmind>
    //       * <https://github.com/evansiroky/node-geo-tz>
    //       * <https://github.com/safing/mmdbmeld>
    //       * <https://github.com/sapics/ip-location-db>
    //
    timezone: ctx.state.session.user.timezone,
    url: config.urls.web,
    readonly: false,
    synctoken: `${config.urls.web}/ns/sync-token/1`
  };

  //
  // Performance: check Redis to see if we already ensured default
  // calendars for this alias recently.  This avoids hitting SQLite
  // with countDocuments + findOne queries on every single request.
  //
  if (this.client) {
    try {
      const cacheKey = `${ENSURE_CALENDAR_CACHE_PREFIX}${ctx.state.session.user.alias_id}`;
      const cached = await this.client.get(cacheKey);
      if (cached) {
        ctx.logger.debug('ensureDefaultCalendars: skipped (cached)');
        return;
      }
    } catch (err) {
      // Redis failure is non-fatal; fall through to the normal path
      ctx.logger.warn('ensureDefaultCalendars: Redis cache check failed', {
        err
      });
    }
  }

  const count = await Calendars.countDocuments(this, ctx.state.session, {});
  if (count > 0) {
    // Calendars exist — cache this fact so we skip the check next time
    await _setEnsureCalendarCache.call(this, ctx);
    return;
  }

  if (!ctx.state.isApple) {
    await Calendars.create({
      ...calendarDefaults,
      calendarId: randomUUID(),
      color: '#0000FF', // blue
      //
      // NOTE: Android uses "Events" and most others use "Calendar" as default calendar name
      //
      // create "Calendar" in localized string
      //
      name: I18N_CALENDAR[ctx.locale] || ctx.translate('CALENDAR'),
      has_vevent: true, // Support both events and tasks
      has_vtodo: true
    });

    await _setEnsureCalendarCache.call(this, ctx);
    return;
  }

  //
  // NOTE: we detect user-agent and if we're on macOS/iOS then ensure created:
  //       - DEFAULT_CALENDAR_NAME <-> Calendar
  //       - DEFAULT_TASK_CALENDAR_NAME <-> Reminders
  //
  //       (or similar variants that would be fetched via subsequent MKCALENDAR call)
  //

  let [defaultCalendar, defaultTaskCalendar] = await Promise.all([
    Calendars.findOne(this, ctx.state.session, {
      name: 'DEFAULT_CALENDAR_NAME'
    }),
    Calendars.findOne(this, ctx.state.session, {
      name: 'DEFAULT_TASK_CALENDAR_NAME'
    })
  ]);

  [defaultCalendar, defaultTaskCalendar] = await Promise.all([
    defaultCalendar
      ? Promise.resolve(defaultCalendar)
      : Calendars.findOne(this, ctx.state.session, {
          name: {
            $in: [...I18N_SET_CALENDAR]
          }
        }),
    defaultTaskCalendar
      ? Promise.resolve(defaultTaskCalendar)
      : Calendars.findOne(this, ctx.state.session, {
          name: {
            $in: [...I18N_SET_REMINDERS]
          }
        })
  ]);

  if (!defaultCalendar)
    defaultCalendar = await Calendars.findOne(this, ctx.state.session, {
      name: { $in: [...I18N_SET_DEFAULT_CALENDAR_NAME] }
    });

  // Create a single unified calendar that supports both events and tasks
  if (!defaultCalendar) {
    defaultCalendar = await Calendars.create({
      ...calendarDefaults,
      calendarId: randomUUID(),
      color: '#0000FF', // blue
      name: 'DEFAULT_CALENDAR_NAME', // Calendar
      has_vevent: true, // Support both events and tasks
      has_vtodo: true
    });
  }

  // For backward compatibility, if a separate task calendar exists, keep it
  // but we won't create a new one by default
  if (!defaultTaskCalendar) {
    defaultTaskCalendar = defaultCalendar; // Use the same calendar for tasks
  }

  ctx.logger.debug('defaultCalendar', { id: defaultCalendar?._id });
  ctx.logger.debug('defaultTaskCalendar', { id: defaultTaskCalendar?._id });

  await _setEnsureCalendarCache.call(this, ctx);
}

//
// Helper: set the Redis cache key that records we have already
// ensured default calendars for this alias.
//
async function _setEnsureCalendarCache(ctx) {
  if (!this.client) return;
  try {
    const cacheKey = `${ENSURE_CALENDAR_CACHE_PREFIX}${ctx.state.session.user.alias_id}`;
    await this.client.set(cacheKey, '1', 'PX', ENSURE_CALENDAR_CACHE_TTL);
  } catch (err) {
    ctx.logger.warn('ensureDefaultCalendars: Redis cache set failed', {
      err
    });
  }
}

//
// NOTE: google's implementation is available at the following link:
//       <https://developers.google.com/calendar/caldav/v2/guide>
//
// NOTE: to debug iCal on macOS see Console and run these commands
//       <https://sabre.io/dav/clients/ical/#:~:text=Technical%20information-,Debugging,-To%20enable%20the>
//

// TODO: DNS SRV records <https://sabre.io/dav/service-discovery/#dns-srv-records>

function bumpSyncToken(synctoken) {
  //
  // synctoken must be a valid URL like:
  //   https://forwardemail.net/ns/sync-token/1
  //
  // If the synctoken is corrupted (e.g. just a number, or a partial
  // path like "/7"), we reset to the default base URL to prevent
  // mongoose validation failures (isURL check).
  //
  const DEFAULT_SYNC_BASE = `${config.urls.web}/ns/sync-token`;

  if (typeof synctoken !== 'string' || synctoken.trim() === '') {
    return `${DEFAULT_SYNC_BASE}/1`;
  }

  const parts = synctoken.split('/');
  const lastPart = parts[parts.length - 1];
  const num = Number.parseInt(lastPart, 10);

  // If the last part is not a valid number, reset
  if (Number.isNaN(num)) {
    return `${DEFAULT_SYNC_BASE}/1`;
  }

  const base = parts.slice(0, -1).join('/');

  // If the base is empty or not a valid URL prefix, reset with the bumped number
  if (!base || !base.startsWith('http')) {
    return `${DEFAULT_SYNC_BASE}/${Math.max(num + 1, Date.now())}`;
  }

  // (at least the time, as two writes at once start from the same token and
  // a client that has the first one would not see the second)
  return `${base}/${Math.max(num + 1, Date.now())}`;
}

// Helper function to detect component type from ICS data
function getComponentType(icsData) {
  try {
    const parsed = ICAL.parse(icsData);
    if (!parsed || parsed.length === 0) return null;

    const comp = new ICAL.Component(parsed);
    if (!comp) return null;

    const vevent = comp.getFirstSubcomponent('vevent');
    const vtodo = comp.getFirstSubcomponent('vtodo');

    if (vevent && !vtodo) return 'VEVENT';
    if (vtodo && !vevent) return 'VTODO';
    if (vevent && vtodo) return 'VEVENT'; // Prioritize VEVENT for mixed content
    return null;
  } catch {
    return null;
  }
}

// Helper function to determine if calendar supports specific component type
function calendarSupportsComponent(calendar, componentType) {
  if (!calendar) {
    // Default behavior: support both VEVENT and VTODO
    return componentType === 'VEVENT' || componentType === 'VTODO';
  }

  if (componentType === 'VEVENT') {
    return calendar.has_vevent !== false; // Default to true if not set
  }

  if (componentType === 'VTODO') {
    return calendar.has_vtodo !== false; // Default to true if not set
  }

  return false;
}

//
// Helper function to get eventId variants for flexible lookup.
// This ensures backwards compatibility by searching for both
// eventId with and without .ics extension.
//
// For example, if eventId is "abc123", it will search for:
// - "abc123"
// - "abc123.ics"
//
// If eventId is "abc123.ics", it will search for:
// - "abc123.ics"
// - "abc123"
//
function getEventIdVariants(eventId) {
  if (typeof eventId !== 'string') return [eventId];

  // Decode for lookup (calendar-multiget sends encoded hrefs, e.g. %40 for
  // @, and what is stored came from a path that was decoded)
  let decoded = eventId;
  if (eventId.includes('%'))
    try {
      decoded = decodeURIComponent(eventId);
    } catch {
      // (an href that is not encoded as one is looked up as it is: it
      // was an error for the whole REPORT that named it)
    }

  const base = decoded.endsWith('.ics') ? decoded.slice(0, -4) : decoded;
  const variants = [base, `${base}.ics`];

  // Also try the encoded form in case it was stored that way
  if (decoded !== eventId) {
    const encodedBase = eventId.endsWith('.ics')
      ? eventId.slice(0, -4)
      : eventId;
    variants.push(encodedBase, `${encodedBase}.ics`);
  }

  return [...new Set(variants)];
}

// TODO: support SMS reminders for VALARM

//
// TODO: we should fork ical.js and merge these PR's
//       <https://github.com/kewisch/ical.js/issues/646>
//

//
// TODO: valarm duration needs to be converted to a Number or (date/string?)
//
// const dt = ICAL.Time.fromJSDate(new Date('2024-01-01T06:00:00.000Z'))
// const cp = dt.clone()
// cp.addDuration(ICAL.Duration.fromString('-P0DT0H30M0S'));
// cp.toJSDate()

/*
    const event = ctx.request.ical.find((obj) => obj.type === 'VEVENT');
    if (!event) return;

    // safeguard in case our implementation is off (?)
    if (ctx.request.ical.filter((obj) => obj.type === 'VEVENT').length > 1) {
      const err = new TypeError('Multiple VEVENT passed');
      err.ical = ctx.request.ical;
      throw err;
    }

    // safeguard in case library isn't working for some reason
    const parsed = ICAL.parse(ctx.request.body);
    if (!parsed || parsed.length === 0) {
      const err = new TypeError('ICAL.parse was not successful');
      err.parsed = parsed;
      throw err;
    }

    const comp = new ICAL.Component(parsed);
    if (!comp) throw new TypeError('ICAL.Component was not successful');

    const vevent = comp.getFirstSubcomponent('vevent');

    if (!vevent)
      throw new TypeError('comp.getFirstSubcomponent was not successful');

    const icalEvent = new ICAL.Event(vevent);

    if (!icalEvent) throw new TypeError('ICAL.Event was not successful');

    //
    // VALARM
    //
    const icalAlarms = icalEvent.component.getAllSubcomponents('valarm');
    event.alarms = [];
    for (const alarm of icalAlarms) {
      // getFirstProperty('x').getParameter('y')
      // NOTE: attendee missing from ical-generator right now
      //       (which is who the alarm correlates to, e.g. `ATTENDEE:mailto:foo@domain.com`)
      // <https://github.com/sebbo2002/ical-generator/issues/573>
      /*
  alarms.push({
    // DISPLAY (to lower case for ical-generator)
    type: 'DISPLAY', 'AUDIO', 'EMAIL' (required)
    trigger: Number or Date,
    relatesTo: 'END', 'START', or null
    repeat: {
      times: Number,
      interval: Number
    } || null,
    attach: {
      uri: String,
      mime: String || null
    } || null,
    description: String || null,
    x: [
      { key: '', value: '' }
    ]
  });
  */

/*
      let trigger;
      let relatesTo = null;
      if (alarm.getFirstProperty('trigger')) {
        const value = alarm.getFirstPropertyValue('trigger');
        if (value instanceof ICAL.Duration) {
          trigger = value.toSeconds();
        } else if (value instanceof ICAL.Time) {
          trigger = value.toJSDate();
        }

        if (alarm.getFirstProperty('trigger').getParameter('related'))
          relatesTo = alarm.getFirstProperty('trigger').getParameter('related');
      }

      let repeat = null;
      // RFC spec requires that both are set if one of them is
      if (
        alarm.getFirstProperty('repeat') &&
        alarm.getFirstProperty('duration')
      ) {
        const value = alarm.getFirstPropertyValue('duration');
        repeat = {
          times: alarm.getFirstPropertyValue('repeat'), // ical.js already parses as a number
          interval: value.toSeconds()
        };
      }

      //
      // NOTE: attachments are not added right now because ical-generator does not support them properly
      //
      // TODO: ical-generator is missing some required props used for reconstructing attachments
      //       <https://github.com/sebbo2002/ical-generator/issues/577>
      //
      // TODO: ical-generator toString() is completely broken for attachments right now
      //       <https://github.com/sebbo2002/ical-generator/blob/f27dd10e9b2d830953687eca5daa52acca1731cc/src/alarm.ts#L618-L627>
      //       (e.g. it doesn't support the value below)
      //
      // TODO: we should probably drop ical-generator and rewrite it with ical.js purely
      //
      const attach = null;
      // ATTACH;FMTTYPE=text/plain;ENCODING=BASE64;VALUE=BINARY;X-BASE64-PARAM=UGFyYW1ldGVyCg=:WW91IHJlYWxseSBzcGVudCB0aGUgdGltZSB0byBiYXNlNjQgZGVjb2RlIHRoaXM/Cg=
      event.alarms.push({
        type: alarm.getFirstPropertyValue('action'),
        trigger,
        relatesTo,
        repeat,
        attach // TODO: fix this in the future
      });
    }

    //
    // ATTENDEE
    //
    const icalAttendees = icalEvent.attendees;
    event.attendees = [];
    for (const attendee of icalAttendees) {
      //
      // NOTE: there is a bug right now with node-ical parser for attendees
      //       (only one attendee is parsed even if there are multiple)
      //       <https://github.com/jens-maus/node-ical/issues/302>
      //
      // TODO: validate attendee props in the future
      //       <https://github.com/sebbo2002/ical-generator/blob/c6d2f1f9909930743acb54003e124faea4f58cec/src/attendee.ts#L38-L74>
      //
      // <https://github.com/sebbo2002/ical-generator/blob/9190c842f4e9aa9ac8fd598983303cb95e3cf76b/src/attendee.ts#L22>
      //
      // name?: string | null;
      // email: string;
      // mailto?: string | null;
      // sentBy?: string | null;
      // status?: ICalAttendeeStatus | null;
      // role?: ICalAttendeeRole;
      // rsvp?: boolean | null;
      // type?: ICalAttendeeType | null;
      // delegatedTo?: ICalAttendee | ICalAttendeeData | string | null;
      // delegatedFrom?: ICalAttendee | ICalAttendeeData | string | null;
      // x?: {key: string, value: string}[] | [string, string][] | Record<string, string>;
      //
      const x = [];
      for (const key of Object.keys(attendee.jCal[1])) {
        if (key.startsWith('x-')) {
          x.push({
            key,
            value: attendee.jCal[1][key]
          });
        }
      }

      event.attendees.push({
        name: attendee.getParameter('cn'),
        email: attendee.getParameter('email').replace('mailto:', ''), // safeguard (?)
        mailto: attendee.getFirstValue().replace('mailto:', ''),
        sentBy: attendee.getParameter('sent-by') || null,
        status: attendee.getParameter('partstat'),
        role: attendee.getParameter('role') || null,
        rsvp: attendee.getParameter('rsvp')
          ? boolean(attendee.getParameter('rsvp'))
          : null,
        type: attendee.getParameter('cutype'),
        delegatedTo: attendee.getParameter('delegated-to'),
        delegatedFrom: attendee.getParameter('delegated-from'),
        x
      });
    }

    //
    // summary is always a string
    // (safeguard fallback in case node-ical doesn't parse it properly as a string)
    //
    event.summary =
      typeof event.summary === 'string' ? event.summary : icalEvent.summary;

    // add X- arbitrary attributes
    const x = [];
    for (const key of Object.keys(icalEvent.jCal[1])) {
      if (
        key.startsWith('x-') && //
        // NOTE: these props get auto-added by toString() of an Event in ical-generator
        //       (so we want to ignore them here so they won't get added twice to ICS output)
        //
        // X-MICROSOFT-CDO-ALLDAYEVENT
        // X-MICROSOFT-MSNCALENDAR-ALLDAYEVENT
        // X-APPLE-STRUCTURED-LOCATION
        // X-ALT-DESC
        // X-MICROSOFT-CDO-BUSYSTATUS
        ![
          'x-microsoft-cdo-alldayevent',
          'x-microsoft-msncalendar-alldayevent',
          'x-apple-structured-location',
          'x-alt-desc',
          'x-microsoft-cdo-busystatus'
        ].includes(key)
      ) {
        x.push({
          key,
          value: icalEvent.jCal[1][key]
        });
      }
    }

    // location is an object and consists of
    // - title (string)
    // - address (string)
    // - radius (number) - which is from `X-APPLE-RADIUS`
    // - geo (object - `{ lat: Num, lon: Num }`)
    // or it's a string or null
    if (typeof event.location === 'object' && event.location !== null) {
      if (_.isEmpty(event.location)) {
        if (event.geo) {
          // NOTE: pending this issue being resolved, this would actually start working
          //       <https://github.com/sebbo2002/ical-generator/issues/569>
          event.location = {
            title: undefined,
            address: undefined,
            radius: undefined,
            geo: event.geo
          };
        } else {
          event.location = undefined;
        }
      } else {
        //
        // NOTE: this ical-generator implementation is mainly geared to support Apple location
        //
        //       X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-ADDRESS=Kurfürstendamm 26\, 10719
        //         Berlin\, Deutschland;X-APPLE-RADIUS=141.1751386318387;X-TITLE=Apple Store
        //         Kurfürstendamm:geo:52.50363,13.32865
        //
        //       <https://github.com/search?q=repo%3Asebbo2002%2Fical-generator+Apple+Store+Kurf%C3%BCrstendamm&type=code>
        if (
          typeof event['APPLE-STRUCTURED-LOCATION'] === 'object' &&
          !_.isEmpty(event['APPLE-STRUCTURED-LOCATION'])
        ) {
          // "APPLE-STRUCTURED-LOCATION": {
          //   "params": {
          //     "VALUE": "URI",
          //     "X-ADDRESS": "Kurfürstendamm 26\\, 10719 Berlin\\, Deutschland",
          //     "X-APPLE-RADIUS": 141.1751386318387,
          //     "X-TITLE": "Apple Store Kurfürstendamm"
          //   },
          //   "val": "geo:52.50363,13.32865"
          // },
          event.location = {
            title: event['APPLE-STRUCTURED-LOCATION'].params['X-TITLE'],
            address: event['APPLE-STRUCTURED-LOCATION'].params['X-ADDRESS'],
            radius: event['APPLE-STRUCTURED-LOCATION'].params['X-APPLE-RADIUS'],
            geo: event.geo || undefined
          };
        } else {
          event.location = {
            title: event.location.val,
            address: undefined,
            radius: undefined,
            geo: event.geo || undefined
          };
        }
      }
    } else if (typeof event.location === 'string') {
      event.location = {
        title: event.location,
        address: undefined,
        radius: undefined,
        geo: event.geo || undefined
      };
    } else if (event.geo) {
      // NOTE: pending this issue being resolved, this would actually start working
      //       <https://github.com/sebbo2002/ical-generator/issues/569>
      event.location = {
        title: undefined,
        address: undefined,
        radius: undefined,
        geo: event.geo
      };
    } else {
      event.location = undefined;
    }

    //
    // TODO: add STYLED-DESCRIPTION to buildICS output
    // TODO: add ALTREP to buildICS object (thunderbird support)
    //
    // description is either an object, string, or null/undefined
    if (typeof event.description === 'object' && event.description !== null) {
      if (_.isEmpty(event.description)) {
        event.description = undefined;
      } else {
        // TODO: support thunderbird altrep
        event.description = {
          plain,
          html
        };
      }
    }

    //
    // TODO: use ICAL parsed organizer here
    //
    // https://github.com/jens-maus/node-ical/issues/303
    // organizer is either an object, string or null
    // if it's an object it has these props:
    //
    // - name: string;
    // - email?: string;
    // - mailto?: string;
    // - sentBy?: string;
    //
    // NOTE: there is a core bug in node-ical where it does not parse organizer properly
    //       https://github.com/jens-maus/node-ical/issues/303
    //
    //  ORGANIZER:mailto:cyrus@example.com
    //  (just a string)
    //
    // or
    //
    // ORGANIZER;CN="Bernard Desruisseaux":mailto:bernard@example.com
    //
    // <https://github.com/sebbo2002/ical-generator/blob/9190c842f4e9aa9ac8fd598983303cb95e3cf76b/src/event.ts#L1786C1-L1800C10>
    // if (this.data.organizer) {
    //     g += 'ORGANIZER;CN="' + escape(this.data.organizer.name, true) + '"';
    //     if (this.data.organizer.sentBy) {
    //         g += ';SENT-BY="mailto:' + escape(this.data.organizer.sentBy, true) + '"';
    //     }
    //     if (this.data.organizer.email && this.data.organizer.mailto) {
    //         g += ';EMAIL=' + escape(this.data.organizer.email, false);
    //     }
    //     if(this.data.organizer.email) {
    //         g += ':mailto:' + escape(this.data.organizer.mailto || this.data.organizer.email, false);
    //     }
    //     g += '\r\n';
    // }
    //
    // NOTE: the output is weird in toString() right now because of how the author designed this
    //       <https://github.com/sebbo2002/ical-generator/issues/571>
    //
    if (typeof event.organizer === 'object' && event.organizer !== null) {
      const mailto = isEmail(event.organizer.val)
        ? event.organizer.val
        : event.organizer.val.replace('mailto:', '');
      event.organizer = {
        name: event.organizer.params.CN,
        email: event.organizer.params.EMAIL
          ? event.organizer.params.EMAIL.replace('mailto:', '')
          : undefined,
        mailto,
        sentBy: event.organizer.params['SENT-BY']
          ? event.organizer.params['SENT-BY'].replace('mailto:', '')
          : undefined
      };
    }

    //
    // NOTE: services like cal.com have some pretty huge issues with calendar support
    //       <https://github.com/calcom/cal.com/issues/3457>
    //       <https://github.com/calcom/cal.com/issues/9485>
    //

    let description;

    // TODO: location and contact can have ALTREP too

    // TODO: convert this to html/plain and change the DB model too

    // TODO: we need to use `unescape()` on the HTML parsed value
    //       because when `toString()` is called by ical-generator
    //       it will automatically use `escape` on the values

    // NOTE: Thunderbird sends over description with:
    // `DESCRIPTION;ALTREP="data:text/html,yaya%3Cb%3Eyay%3C%2Fb%3Eay":yayayayay`

    // TODO: organizer is similar to attendee
  */

//
// CalDAV
// <https://www.rfc-editor.org/rfc/rfc4791>
//
// Properties of an event that change without anything new for its attendees
const PRIVATE_PROPERTIES = new Set([
  'created',
  'dtstamp',
  'last-modified',
  'x-moz-generation',
  'x-moz-lastack'
]);

//
// What the attendees of an event are told of it: without the delivery status
// we store with each attendee, the organizer's own alarms, and timestamps
//
function getInviteContent(ics) {
  try {
    const comp = new ICAL.Component(ICAL.parse(ics));
    for (const event of comp.getAllSubcomponents()) {
      event.removeAllSubcomponents('valarm');
      // (a copy, as removing one changes the list)
      const properties = [...event.getAllProperties()];
      for (const prop of properties) {
        if (PRIVATE_PROPERTIES.has(prop.name)) event.removeProperty(prop);
        else prop.removeParameter('schedule-status');
      }
    }

    return comp.toString();
  } catch {
    return ics;
  }
}

class CalDAV extends API {
  constructor(...args) {
    super(...args);

    this.resolver = createTangerine(this.client, this.logger);

    this.wsp = this.config.wsp;

    this.authenticate = this.authenticate.bind(this);
    this.createCalendar = this.createCalendar.bind(this);
    this.getCalendar = this.getCalendar.bind(this);
    this.updateCalendar = this.updateCalendar.bind(this);
    this.getCalendarsForPrincipal = this.getCalendarsForPrincipal.bind(this);
    this.getEventsForCalendar = this.getEventsForCalendar.bind(this);
    this.getEventsByDate = this.getEventsByDate.bind(this);
    this.getEvent = this.getEvent.bind(this);
    this.createEvent = this.createEvent.bind(this);
    this.updateEvent = this.updateEvent.bind(this);
    this.deleteEvent = this.deleteEvent.bind(this);
    this.deleteCalendar = this.deleteCalendar.bind(this);
    this.buildICS = this.buildICS.bind(this);
    this.getCalendarId = this.getCalendarId.bind(this);
    this.getETag = this.getETag.bind(this);

    this.sendEmailWithICS = this.sendEmailWithICS.bind(this);
    this.handleManagedAttachment = this.handleManagedAttachment.bind(this);
    this.handleAttachmentGet = this.handleAttachmentGet.bind(this);

    //
    // Wrap the caldav-adapter middleware with error handling.
    // Without this wrapper, any error thrown in CalDAV handlers
    // (createEvent, updateEvent, etc.) bubbles up to koa-better-error-handler,
    // which calls `ctx.accepts(['text', 'json', 'html'])`.  CalDAV clients
    // (Thunderbird, Apple Calendar, etc.) send Accept headers like
    // `text/xml` or `*/*` that don't match those three types, so the error
    // handler overrides the status to 406 Not Acceptable — masking the real
    // error and confusing clients.
    //
    // This wrapper catches errors and returns a proper WebDAV/CalDAV XML
    // error response so the client sees the actual HTTP status code and
    // error message, and the real error is logged server-side.
    //
    const caldavMiddleware = caldavAdapter({
      authenticate: this.authenticate,
      authRealm: 'forwardemail/caldav',
      caldavRoot: '/',
      calendarRoot: 'dav',
      principalRoot: 'principals',
      // <https://github.com/sedenardi/node-caldav-adapter/blob/bdfbe17931bf14a1803da77dbb70509db9332695/src/koa.ts#L130-L131>
      disableWellKnown: false,
      logEnabled: !env.AXE_SILENT,
      logLevel: env.NODE_ENV === 'production' ? 'warn' : 'debug',
      // Apple CalDAV push-discovery (caldav-pubsubdiscovery.txt).
      // When `pushTopicProvider` returns a topic string the adapter
      // advertises <CS:push-transports> + <CS:pushkey> on PROPFIND so
      // iOS Calendar can register a push subscription against /apns.
      pushTopicProvider: ({ ctx }) =>
        getApnTopic(ctx?.client || this.client, 'Calendar'),
      pushSubscriptionURL: env.CALDAV_HOST
        ? `https://${env.CALDAV_HOST}/apns`
        : '/apns',
      //
      // Apple's ccs-calendarserver default is 2 days (172800 seconds, see
      // twistedcaldav/stdconfig.py APNS `SubscriptionRefreshIntervalSeconds`).
      // The caldav-adapter default of 3600s causes iOS dataaccessd to
      // re-POST every registration ~48x per day per device per calendar,
      // which is a meaningful database write multiplier with no functional
      // benefit -- pushes are still delivered the moment the underlying
      // collection changes; the refresh is purely a liveness ping.
      //
      pushRefreshInterval: '172800',
      //
      // <CS:env> is the APNs environment of the certificate.  Forward
      // Email's get-apn-certs always fetches production XServer certs
      // (apn.Provider is constructed with `production: true`), so we
      // advertise PRODUCTION here to match.  iOS silently drops pushes
      // when the advertised env disagrees with the cert's env.
      //
      pushEnv: 'PRODUCTION',
      data: {
        createCalendar: this.createCalendar,
        updateCalendar: this.updateCalendar,
        getCalendar: this.getCalendar,
        getCalendarsForPrincipal: this.getCalendarsForPrincipal,
        getEventsForCalendar: this.getEventsForCalendar,
        getEventsByDate: this.getEventsByDate,
        getEvent: this.getEvent,
        createEvent: this.createEvent,
        updateEvent: this.updateEvent,
        deleteEvent: this.deleteEvent,
        deleteCalendar: this.deleteCalendar,
        buildICS: this.buildICS,
        getCalendarId: this.getCalendarId,
        getETag: this.getETag
      }
    });

    this.app.use(async (ctx, next) => {
      //
      // NOTE: the caldav-adapter middleware handles its own URL routing
      //       internally (rootRegexp, calendarRegex, principalRegex, well-known).
      //       We wrap ALL requests so the adapter can handle /, /dav, /principals,
      //       and /.well-known/caldav — and we catch errors to return proper
      //       WebDAV XML responses instead of letting them bubble up to
      //       koa-better-error-handler (which converts them to 406 due to
      //       CalDAV clients' Accept headers not matching text/json/html).
      //

      //
      // Handle OPTIONS requests before passing to caldav-adapter.
      // The adapter authenticates ALL requests (including OPTIONS) before
      // checking the HTTP method, which triggers full DB setup (onAuth,
      // refreshSession, getDatabase). This causes unnecessary 15s+ timeouts
      // and 500 errors for simple OPTIONS capability-discovery requests
      // from iOS/macOS Calendar (dataaccessd) and other CalDAV clients.
      // RFC 4791 Section 5.1.1: OPTIONS just needs DAV + Allow headers.
      //
      if (ctx.method === 'OPTIONS') {
        ctx.status = 200;
        ctx.set('DAV', DAV_HEADER_VALUE);
        ctx.set(
          'Allow',
          'OPTIONS, GET, HEAD, POST, PUT, DELETE, PROPFIND, PROPPATCH, REPORT, MKCALENDAR, MKCOL'
        );
        ctx.body = '';
        return;
      }

      //
      // The adapter decodes the path of a request before it authenticates
      // it (as does what is done here for attachments): a path that is not
      // encoded as one was an error of the server, and logged as one, for
      // anyone who sent it.
      //
      try {
        decodeURIComponent(ctx.path);
      } catch {
        ctx.status = 400;
        return;
      }

      //
      // RFC 5689: Handle Extended MKCOL requests for calendar collection creation.
      // tasks.org (via dav4jvm) sends MKCOL instead of MKCALENDAR to create
      // new task lists.  The caldav-adapter only handles MKCALENDAR, so MKCOL
      // requests would get a 404.  We rewrite MKCOL → MKCALENDAR by
      // transforming the XML body and HTTP method before the adapter sees it.
      //
      // RFC 5689 Extended MKCOL body:
      //   <D:mkcol><D:set><D:prop>...</D:prop></D:set></D:mkcol>
      // RFC 4791 MKCALENDAR body:
      //   <CAL:mkcalendar><D:set><D:prop>...</D:prop></D:set></CAL:mkcalendar>
      //
      if (ctx.method === 'MKCOL') {
        // Rewrite the HTTP method so the adapter routes to MKCALENDAR handler
        ctx.method = 'MKCALENDAR';
        ctx.req.method = 'MKCALENDAR';

        //
        // Replace the request stream with one that yields the transformed
        // body.  The original body is only read when the adapter reads the
        // new stream, which it does after it has authenticated the request:
        // an unauthenticated MKCOL is answered 401 without its body being
        // read (it used to buffer up to 10 MB first).
        //
        const source = ctx.req;
        const { logger } = ctx;
        let started = false;
        const newReq = new Readable({
          read() {
            if (started) return;
            started = true;
            rawBody(source, {
              encoding: 'utf8',
              limit: MKCOL_BODY_LIMIT
            }).then(
              (body) => {
                if (body) this.push(rewriteMkcolBody(body));
                this.push(null);
              },
              (err) => {
                logger.warn('MKCOL body read error', { err });
                // (see `limitXmlBody`, which reads this stream, not the
                // request)
                if (err.type === 'entity.too.large') source.resume();
                this.destroy(err);
              }
            );
          }
        });
        // Copy essential properties from the original request
        newReq.headers = source.headers;
        newReq.method = 'MKCALENDAR';
        newReq.url = source.url;
        newReq.httpVersion = source.httpVersion;
        ctx.req = newReq;

        ctx.logger.info('MKCOL rewritten to MKCALENDAR', { url: ctx.url });
        // Fall through to caldavMiddleware below
      }

      //
      // Apple CalDAV push-discovery: GET/POST /apns is the iOS Calendar
      // subscription endpoint advertised in our PROPFIND <CS:push-transports>
      // <CS:subscription-url>.  Handle it BEFORE handleManagedAttachment
      // (which only knows /dav/<user>/<cal>/<event> URL shapes and would
      // otherwise reject /apns with 400).
      //
      // Both GET and POST are accepted to match Apple's reference
      // `APNSubscriptionResource` (which aliases `http_GET = http_POST`) and
      // Cyrus IMAP's `http_applepush.c` (which advertises both via
      // `ALLOW_READ|ALLOW_POST`).  iOS uses POST for the initial
      // registration but periodically re-registers via GET with query
      // parameters (per <CS:refresh-interval>); rejecting GET means tokens
      // silently drift past expiry until the user toggles the account.
      //
      if (
        (ctx.method === 'POST' || ctx.method === 'GET') &&
        (ctx.path === '/apns' || ctx.path === '/dav/apns')
      ) {
        try {
          // Authenticate using the same Basic Auth flow as the rest of
          // the CalDAV stack so ctx.state.session.user.alias_id is set.
          const credentials = basicAuth(ctx.req);
          if (!credentials) throw Boom.unauthorized('Authentication required');
          await setupAuthSession.call(
            this,
            ctx,
            credentials.name,
            credentials.pass
          );
          //
          // bodyParser is disabled for the CalDAV server, so consume the
          // raw request body manually for /apns POST (form-encoded by iOS).
          //
          // We must read the raw body when ctx.request.body is unset OR is
          // an empty placeholder ({}/''), since some upstream middleware
          // assigns an empty object even though no body was actually parsed.
          // Without this, parseRequest({}) returns null fields and the
          // handler 400s on every iOS subscription POST.
          //
          // GET requests carry their fields in the query string and have no
          // body to read; attempting `rawBody` on a GET would block forever
          // waiting for bytes that never arrive.
          //
          const existing = ctx.request.body;
          const isEmptyBody =
            existing === null ||
            existing === undefined ||
            (typeof existing === 'string' && existing.length === 0) ||
            (typeof existing === 'object' &&
              !Buffer.isBuffer(existing) &&
              Object.keys(existing).length === 0);
          if (ctx.method === 'POST' && isEmptyBody) {
            try {
              ctx.request.body = await rawBody(ctx.req, {
                length: ctx.req.headers['content-length'],
                limit: '64kb',
                encoding: 'utf8'
              });
            } catch {
              ctx.request.body = '';
            }
          }

          ctx.state.davSubtopic = 'com.apple.mobilecal';

          //
          // Always pass an explicit subtopic.  The fallback
          // host-based heuristic in dav-apns-subscribe.js infers from
          // ctx.host ("carddav.*" -> mobileaddressbook else mobilecal)
          // which is brittle if the CalDAV/CardDAV server is reached
          // via a shared hostname or behind a proxy that rewrites Host.
          //
          await davApnsSubscribe(ctx, { subtopic: 'com.apple.mobilecal' });
        } catch (err) {
          const errStatus = err.isBoom
            ? err.output.statusCode
            : err.status || 500;
          ctx.status = errStatus;
          if (errStatus === 401) {
            ctx.set(
              'WWW-Authenticate',
              'Basic realm="CalDAV", charset="UTF-8"'
            );
          }

          ctx.body = '';
          ctx.logger.warn('CalDAV /apns subscribe error', {
            err,
            url: ctx.url,
            user_agent: ctx.get('User-Agent')
          });
        }

        return;
      }

      //
      // RFC 8607: Handle POST requests for managed attachment operations
      // (attachment-add, attachment-update, attachment-remove)
      // These must be intercepted before the caldav-adapter middleware
      // because the adapter does not handle POST method.
      //
      if (ctx.method === 'POST') {
        try {
          await this.handleManagedAttachment(ctx);
        } catch (err) {
          try {
            err.isCodeBug = isCodeBug(err);
            const errStatus = err.isBoom
              ? err.output.statusCode
              : err.status || 500;
            const safeMessage =
              err.isCodeBug || errStatus >= 500
                ? 'Internal Server Error'
                : sanitizeHtml(err.message || 'Internal Server Error', {
                    allowedTags: [],
                    allowedAttributes: {}
                  });
            ctx.logger.error('Managed attachment error', {
              err,
              method: ctx.method,
              url: ctx.url,
              status: errStatus,
              alias_id: ctx.state?.session?.user?.alias_id,
              alias_name: ctx.state?.session?.user?.alias_name,
              domain_name: ctx.state?.session?.user?.domain_name,
              user_agent: ctx.get('User-Agent'),
              content_type: ctx.get('Content-Type')
            });
            ctx.status = errStatus;
            ctx.set('Content-Type', 'application/xml; charset="utf-8"');
            if (errStatus === 401) {
              ctx.set(
                'WWW-Authenticate',
                'Basic realm="CalDAV", charset="UTF-8"'
              );
            }

            ctx.body = [
              '<?xml version="1.0" encoding="utf-8"?>',
              '<D:error xmlns:D="DAV:">',
              `  <D:status>HTTP/1.1 ${errStatus} ${safeMessage}</D:status>`,
              '</D:error>'
            ].join('\n');
          } catch (innerErr) {
            try {
              ctx.logger.fatal('POST error handler failed', {
                innerErr,
                originalErr: err
              });
            } catch {
              // Ignore logging failures
            }

            ctx.status = 500;
            ctx.set('Content-Type', 'application/xml; charset="utf-8"');
            ctx.body =
              '<?xml version="1.0" encoding="utf-8"?>\n<D:error xmlns:D="DAV:">\n  <D:status>HTTP/1.1 500 Internal Server Error</D:status>\n</D:error>';
          }
        }

        return;
      }

      //
      // RFC 8607: Handle GET requests for managed attachment retrieval.
      // When the URL contains a "managed-id" query parameter, extract
      // the base64-encoded attachment data from the ICS and return it.
      //
      if (
        ctx.method === 'GET' &&
        ctx.query &&
        ctx.query['managed-id'] &&
        ctx.path.startsWith('/dav/')
      ) {
        try {
          await this.handleAttachmentGet(ctx);
        } catch (err) {
          try {
            err.isCodeBug = isCodeBug(err);
            const errStatus = err.isBoom
              ? err.output.statusCode
              : err.status || 500;
            const safeMessage =
              err.isCodeBug || errStatus >= 500
                ? 'Internal Server Error'
                : sanitizeHtml(err.message || 'Internal Server Error', {
                    allowedTags: [],
                    allowedAttributes: {}
                  });
            ctx.logger.error('Attachment GET error', {
              err,
              url: ctx.url,
              status: errStatus,
              alias_id: ctx.state?.session?.user?.alias_id,
              alias_name: ctx.state?.session?.user?.alias_name,
              domain_name: ctx.state?.session?.user?.domain_name,
              user_agent: ctx.get('User-Agent')
            });
            ctx.status = errStatus;
            if (errStatus === 401) {
              ctx.set(
                'WWW-Authenticate',
                'Basic realm="CalDAV", charset="UTF-8"'
              );
            }

            ctx.body = safeMessage;
          } catch (innerErr) {
            try {
              ctx.logger.fatal('GET attachment error handler failed', {
                innerErr,
                originalErr: err
              });
            } catch {
              // Ignore logging failures
            }

            ctx.status = 500;
            ctx.body = 'Internal Server Error';
          }
        }

        return;
      }

      try {
        await caldavMiddleware(ctx, next);
      } catch (err) {
        //
        // Bulletproof error handler: wrap the entire catch block in its
        // own try/catch so that NO error can escape to koa-better-error-handler.
        // koa-better-error-handler converts ReferenceError/TypeError/etc. to
        // generic 500 "An internal server error occurred" in production, which
        // hides the real status code (e.g. 401) from CalDAV clients.
        //
        try {
          err.isCodeBug = isCodeBug(err);

          // Determine the appropriate HTTP status code
          const status = err.isBoom ? err.output.statusCode : err.status || 500;

          // Build a safe error message for the response
          const safeMessage =
            err.isCodeBug || status >= 500
              ? 'Internal Server Error'
              : sanitizeHtml(err.message || 'Internal Server Error', {
                  allowedTags: [],
                  allowedAttributes: {}
                });

          //
          // Enhanced error logging with full request context.
          // CalDAV 500 errors are difficult to debug without knowing
          // which calendar/event was being accessed, what the client
          // sent, and which data method failed.  This captures all
          // relevant context in a single structured log entry.
          //
          const errorContext = {
            err,
            method: ctx.method,
            url: ctx.url,
            status,
            // Calendar and event identifiers from URL params
            calendar_id: ctx.state?.params?.calendarId,
            event_id: ctx.state?.params?.eventId,
            principal_id: ctx.state?.params?.principalId,
            // User context (alias info for cross-referencing)
            alias_id: ctx.state?.session?.user?.alias_id,
            alias_name: ctx.state?.session?.user?.alias_name,
            domain_name: ctx.state?.session?.user?.domain_name,
            // Request headers that help identify the client and request type
            user_agent: ctx.get('User-Agent'),
            depth: ctx.get('Depth'),
            content_type: ctx.get('Content-Type'),
            // Request body for write operations (PUT, PROPPATCH, MKCALENDAR)
            // Truncate to 2KB to avoid bloating logs with large ICS payloads
            request_body:
              ctx.method !== 'GET' &&
              ctx.method !== 'PROPFIND' &&
              ctx.method !== 'DELETE'
                ? typeof ctx.request?.body === 'string'
                  ? ctx.request.body.slice(0, 2048)
                  : typeof ctx.request?.body === 'object'
                  ? JSON.stringify(ctx.request.body).slice(0, 2048)
                  : undefined
                : undefined
          };

          // Use fatal for 500 (server bugs), error for client errors
          // Skip fatal logging entirely for timeout/transient errors
          if (isTimeoutError(err)) {
            ctx.logger.debug(err, errorContext);
          } else if (!status || status >= 500) {
            ctx.logger.fatal(err, errorContext);
          } else {
            ctx.logger.error(err, errorContext);
          }

          // Set the response
          ctx.status = status;
          ctx.set('Content-Type', 'application/xml; charset="utf-8"');

          //
          // RFC 4918 Section 11: 401 responses MUST include a
          // WWW-Authenticate header so CalDAV clients can re-prompt
          // for credentials instead of showing a generic error.
          //
          if (status === 401) {
            ctx.set(
              'WWW-Authenticate',
              'Basic realm="CalDAV", charset="UTF-8"'
            );
          }

          ctx.body = [
            '<?xml version="1.0" encoding="utf-8"?>',
            '<D:error xmlns:D="DAV:">',
            `  <D:status>HTTP/1.1 ${status} ${safeMessage}</D:status>`,
            `  <D:description>${safeMessage}</D:description>`,
            '</D:error>'
          ].join('\n');
        } catch (innerErr) {
          // Last resort: if even the error handler fails, log it and
          // return a minimal 500 response.  This prevents the error
          // from reaching koa-better-error-handler entirely.
          try {
            ctx.logger.fatal('CalDAV error handler failed', {
              innerErr,
              originalErr: err
            });
          } catch {
            // Ignore logging failures
          }

          ctx.status = 500;
          ctx.set('Content-Type', 'application/xml; charset="utf-8"');
          ctx.body = [
            '<?xml version="1.0" encoding="utf-8"?>',
            '<D:error xmlns:D="DAV:">',
            '  <D:status>HTTP/1.1 500 Internal Server Error</D:status>',
            '  <D:description>Internal Server Error</D:description>',
            '</D:error>'
          ].join('\n');
        }
      }
    });
  }

  // send email calendar invite with ICS
  //
  //
  // NOTE: this uses `queue` as opposed to `await emailHelper`
  //       because we want the email to retry, use their DKIM keys,
  //       and we also want to use up the users email credits
  //
  // eslint-disable-next-line max-params
  async sendEmailWithICS(ctx, calendar, calendarEvent, method, oldCalStr) {
    return sendCalendarEmail(
      ctx,
      calendar,
      calendarEvent,
      method,
      oldCalStr,
      this
    );
  }

  async authenticate(ctx, { username, password, principalId }) {
    ctx.logger.debug('authenticate', { username, principalId });

    await setupAuthSession.call(this, ctx, username, password);

    // (the adapter reads the body next: see `limitXmlBody`)
    await limitXmlBody(ctx);

    // caldav related user properties
    ctx.state.user.principalId = ctx.state.user.username;
    ctx.state.user.principalName = ctx.state.user.username; // .toUpperCase()

    //
    // Ensure default calendar(s) exist.
    // This is now cached via Redis so it short-circuits on subsequent
    // requests within the cache TTL (see ensureDefaultCalendars above).
    //
    try {
      await ensureDefaultCalendars.call(this, ctx);
    } catch (err) {
      // Don't fail authentication if calendar setup fails —
      // the user can still use existing calendars.
      err.isCodeBug = isCodeBug(err);
      ctx.logger.error(err, 'Error ensuring default calendars');
    }

    //
    // Process any pending calendar invite responses from the MongoDB queue.
    // This merges Accept/Decline/Tentative responses into the user's calendar
    // (responses are queued by the web routes when attendees click response links).
    //
    // Performance: fire-and-forget — invite processing runs in the background
    // so it does NOT block the CalDAV response.  Previously this was awaited
    // inline with a 5 s pTimeout, but for users with many pending invites the
    // N+1 WSP calls in findEventByUid could still consume 3-5 s of the 30 s
    // request budget.  Worse, CalDAV clients send 5-10 requests per sync,
    // each re-triggering the same work, creating a thundering herd.
    //
    // An in-flight guard (Map keyed by alias_id) ensures only one background
    // run happens at a time per user.  A Redis negative-cache (30 s TTL)
    // skips the MongoDB query entirely when there are no pending invites.
    //
    {
      const aliasId = ctx.state.session.user.alias_id;
      const invCacheKey = `${PROCESS_INVITES_CACHE_PREFIX}${aliasId}`;
      let skipInvites = false;

      // Fast path: Redis negative-cache says "no pending invites"
      if (this.client) {
        try {
          const cached = await this.client.get(invCacheKey);
          if (cached) {
            ctx.logger.debug(
              'processCalendarInvites: skipped (negative-cached)'
            );
            skipInvites = true;
          }
        } catch (err) {
          ctx.logger.warn('processCalendarInvites: Redis cache check failed', {
            err
          });
        }
      }

      // Fast path: another request is already processing invites for this alias
      if (!skipInvites && _inviteProcessingInflight.has(aliasId)) {
        ctx.logger.debug('processCalendarInvites: skipped (already in-flight)');
        skipInvites = true;
      }

      if (!skipInvites) {
        // Mark as in-flight and fire-and-forget
        const instance = this;
        const promise = processCalendarInvites(instance, ctx)
          .then((inviteResults) => {
            if (inviteResults.processed > 0 || inviteResults.failed > 0) {
              ctx.logger.info(
                'Calendar invite processing results',
                inviteResults
              );
            }

            // Cache "empty" state so next request skips MongoDB
            if (
              inviteResults.processed === 0 &&
              inviteResults.failed === 0 &&
              instance.client
            ) {
              instance.client
                .set(invCacheKey, '1', 'PX', PROCESS_INVITES_CACHE_TTL)
                .catch((err) => {
                  ctx.logger.warn(
                    'processCalendarInvites: Redis cache set failed',
                    { err }
                  );
                });
            }
          })
          .catch((err) => {
            ctx.logger.error(err, 'Error processing calendar invites');
          })
          .finally(() => {
            _inviteProcessingInflight.delete(aliasId);
          });

        _inviteProcessingInflight.set(aliasId, promise);
      }
    }

    return ctx.state.user;
  }

  //
  // NOTE: Apple iOS/macOS implementation of CalDAV is different than almost all others
  //       (it has static variable calendar names that are rendered on the device)
  //
  //       DEFAULT_CALENDAR_NAME -> Calendar
  //       DEFAULT_TASK_CALENDAR_NAME -> Reminders
  //       <https://github.com/Legoless/iOS-Localization/blob/6ebb778b9e4691ec1a03cffbbe7036399936c437/7.0.4/iPhone/System/Library/Frameworks/EventKit.framework/English.lproj/Localizable.strings.xml#L37-L38>
  //
  //       this means that if the iOS version doesn't match to desktop macOS version
  //       then the macOS version will render the string as "DEFAULT_TASK_CALENDAR_NAME" which is not user-friendly
  //       (and will be that way until the user updates their macOS to the latest version that is in sync with iOS localized strings)
  //
  //       basically the client informs the server of a given UUID generated
  //       and the server is responsible for storing the mapping of client UUID's to calendars stored on server
  //       <https://stackoverflow.com/a/25605154>
  //
  //       iOS and macOS devices will attempt to MKCALENDAR on DEFAULT_TASK_CALENDAR_NAME on refresh
  //
  //       > iCal abuses MKCALENDAR since iCal 10.9.2 to create server-stored subscriptions
  //         <https://github.com/sabre-io/dav/blob/58be83aae10a244372f113b63624c48034378094/lib/CalDAV/Plugin.php#L294-L296>
  //
  //       the fennel project simply does a findOrCreate
  //       <https://github.com/LordEidi/fennel.js/blob/abfc371701fcb2581d8f1382426f0ef9e9846554/handler/calendar.js#L982>
  //       (but note they don't do any normalization)
  //

  async createCalendar(
    ctx,
    { name, description, timezone, color, order, supportedComponents }
  ) {
    // Default name to calendarId or a generated UUID when not provided
    // (e.g. Thunderbird MKCALENDAR with no XML body or no displayname)
    if (!name) {
      name = ctx.state.params?.calendarId || randomUUID();
    }

    ctx.logger.debug('createCalendar', {
      name,
      description,
      timezone,
      supportedComponents,
      principalId: ctx.state.params?.principalId,
      calendarId: ctx.state.params?.calendarId
    });

    // if calendar already exists with calendarId value then return 405
    // <https://github.com/sabre-io/dav/blob/da8c1f226f1c053849540a189262274ef6809d1c/tests/Sabre/CalDAV/PluginTest.php#L289>
    let calendar = await this.getCalendar(ctx, {
      calendarId: ctx.state.params.calendarId
    });

    if (calendar) return calendar; // return early

    //
    // TODO: if not MKCOL or resource detected (MKCALENDAR subscription)
    //       then create calendar regardless (?)

    //
    // iOS string mapping for localization:
    //
    // DEFAULT_CALENDAR_NAME <-> Calendar (and we also added "Events" and "Default" to the list)
    // DEFAULT_TASK_CALENDAR_NAME <-> Reminders
    //
    if (['DEFAULT_CALENDAR_NAME', 'DEFAULT_TASK_CALENDAR_NAME'].includes(name))
      calendar = await Calendars.findOne(this, ctx.state.session, {
        name
      });

    if (calendar) return calendar; // return early

    // "Calendar" variant (handled below in I18N_SET_DEFAULT_CALENDAR_NAME case)
    if (I18N_SET_CALENDAR.has(name))
      calendar = await Calendars.findOne(this, ctx.state.session, {
        name // exact match
      });

    if (calendar) return calendar; // return early

    //
    // "Calendar", "Events", "Default" variants map to "DEFAULT_CALENDAR_NAME"
    // + localized variants
    //
    if (I18N_SET_DEFAULT_CALENDAR_NAME.has(name)) {
      calendar = await Calendars.findOne(this, ctx.state.session, {
        name // exact match
      });
      if (calendar) return calendar; // return early
      // fallback to look up by localized name
      calendar = await Calendars.findOne(this, ctx.state.session, {
        name: { $in: [...I18N_SET_DEFAULT_CALENDAR_NAME] }
      });
      if (calendar) return calendar; // return early
      // Apple variant
      calendar = await Calendars.findOne(this, ctx.state.session, {
        name: 'DEFAULT_CALENDAR_NAME'
      });
      if (calendar) return calendar; // return early
    }

    // Reminders -> DEFAULT_TASK_CALENDAR_NAME + localized variants
    if (I18N_SET_REMINDERS.has(name)) {
      calendar = await Calendars.findOne(this, ctx.state.session, {
        name
      });
      if (calendar) return calendar; // return early
      // fallback to look up by localized name
      calendar = await Calendars.findOne(this, ctx.state.session, {
        name: { $in: [...I18N_SET_REMINDERS] }
      });
      if (calendar) return calendar; // return early
      // Apple variant
      calendar = await Calendars.findOne(this, ctx.state.session, {
        name: 'DEFAULT_TASK_CALENDAR_NAME'
      });
      if (calendar) return calendar; // return early
    }

    // "Appointments" localized variant
    if (I18N_SET_APPOINTMENTS.has(name)) {
      calendar = await Calendars.findOne(this, ctx.state.session, {
        name
      });
      if (calendar) return calendar; // return early
      // fallback to look up by localized name
      calendar = await Calendars.findOne(this, ctx.state.session, {
        name: { $in: [...I18N_SET_APPOINTMENTS] }
      });
      if (calendar) return calendar; // return early
    }

    // "Tasks" localized variant
    if (I18N_SET_TASKS.has(name)) {
      calendar = await Calendars.findOne(this, ctx.state.session, {
        name
      });
      if (calendar) return calendar; // return early
      // fallback to look up by localized name
      calendar = await Calendars.findOne(this, ctx.state.session, {
        name: { $in: [...I18N_SET_TASKS] }
      });
      if (calendar) return calendar; // return early
    }

    //
    // > iCal abuses MKCALENDAR since iCal 10.9.2 to create server-stored subscriptions
    //   <https://github.com/sabre-io/dav/blob/58be83aae10a244372f113b63624c48034378094/lib/CalDAV/Plugin.php#L294-L296>
    //
    // Basically in 10.9.2 it uses MKCALENDAR instead of MKCOL in order to get a server-stored subscription
    // <https://sabre.io/dav/clients/ical/#:~:text=In%20OS%20X%2010.9.2%20they%20changed%20to%20using%20MKCALENDAR%20instead.%20We%20suspect%20that%20this%20is%20a%20bug%2C%20but%20we%27re%20adding%20support%20for%20it%20in%20sabre/dav%20nonetheless>
    //
    // Otherwise we'd do something like this above everywhere:
    // if (calendar)
    //   throw Boom.methodNotAllowed(
    //     ctx.translateError('CALENDAR_ALREADY_EXISTS')
    //   );
    //
    if (calendar) return calendar; // safeguard

    // All calendars support both events and tasks (unified calendar approach)
    // This ensures compatibility across all CalDAV clients (Apple, Thunderbird, etc.)
    // and aligns with the default calendar creation behavior (see ensureDefaultCalendars)
    const created = await Calendars.create({
      // db virtual helper
      instance: this,
      session: ctx.state.session,

      // calendarId
      calendarId: ctx.state.params.calendarId || name || randomUUID(), // TODO: "name" should be removed (?)

      // calendar obj
      name,
      description,
      color: color || falso.randHex(),
      order,
      prodId: `-//forwardemail.net//caldav//${ctx.locale.toUpperCase()}`,
      timezone: timezone || ctx.state.session.user.timezone,
      url: config.urls.web,
      readonly: false,
      synctoken: `${config.urls.web}/ns/sync-token/1`,
      // Use supportedComponents from MKCALENDAR XML body if provided;
      // default to supporting both events and tasks when not specified
      has_vevent:
        !supportedComponents ||
        supportedComponents.length === 0 ||
        supportedComponents.includes('VEVENT'),
      has_vtodo:
        !supportedComponents ||
        supportedComponents.length === 0 ||
        supportedComponents.includes('VTODO')
    });

    // send websocket push notification
    sendNotification(this.client, ctx.state.user.alias_id, 'calendarCreated', {
      calendar: {
        id: created._id.toString(),
        calendarId: created.calendarId,
        name: created.name,
        description: created.description || '',
        color: created.color || '',
        order: created.order || 0,
        timezone: created.timezone || '',
        readonly: Boolean(created.readonly),
        synctoken: created.synctoken || '',
        object: 'calendar'
      }
    });

    // send apple push notification so iOS Calendar refreshes its
    // calendar-home listing and discovers the new collection.
    sendApnCalendar(this.client, ctx.state.user.alias_id)
      .then()
      .catch((err) => ctx.logger.fatal(err));

    return created;
  }

  // https://caldav.forwardemail.net/dav/support@forwardemail.net/default
  async getCalendar(ctx, { calendarId, principalId, _user }) {
    ctx.logger.debug('getCalendar', { calendarId, principalId });

    //
    // Performance: the caldav-adapter routing layer already fetches the
    // calendar and stores it on ctx.state.calendar.  Re-use it when the
    // requested calendarId matches, avoiding a redundant SQLite round-trip.
    //
    if (ctx.state.calendar && calendarId) {
      const cached = ctx.state.calendar;
      if (
        (cached.calendarId && cached.calendarId === calendarId) ||
        (cached._id && cached._id.toString() === calendarId)
      ) {
        ctx.logger.debug('getCalendar result (cached)', {
          calendarId: cached._id
        });
        return cached;
      }
    }

    let calendar;

    if (calendarId) {
      if (mongoose.isObjectIdOrHexString(calendarId))
        calendar = await Calendars.findOne(this, ctx.state.session, {
          _id: new mongoose.Types.ObjectId(calendarId)
        });

      if (!calendar)
        calendar = await Calendars.findOne(this, ctx.state.session, {
          calendarId
        });
    }

    ctx.logger.debug('getCalendar result', { calendarId: calendar?._id });

    return limitCalendar(calendar);
  }

  //
  // NOTE: we have added updateCalendar support
  // <https://github.com/sedenardi/node-caldav-adapter/blob/bdfbe17931bf14a1803da77dbb70509db9332695/example/server.js#L33>
  // <https://github.com/sedenardi/node-caldav-adapter/blob/bdfbe17931bf14a1803da77dbb70509db9332695/example/data.js#L111-L120>
  //
  async updateCalendar(ctx, { principalId, calendarId, user, updates }) {
    ctx.logger.debug('updateCalendar', { principalId, calendarId });

    //
    // if `updates` is specified then this is a PROPPATCH request with XML
    //
    if (updates) {
      let calendar = await this.getCalendar(ctx, {
        calendarId,
        principalId,
        user
      });

      if (!calendar)
        throw Boom.methodNotAllowed(
          ctx.translateError('CALENDAR_DOES_NOT_EXIST')
        );

      //
      // Sanitize updates to handle empty values appropriately
      // Per RFC 4918, setting a property to empty value is valid,
      // but we need to handle required fields gracefully
      //
      const sanitizedUpdates = {};

      // Handle name/displayname (required field)
      if (
        'name' in updates && // Don't update required fields with empty values
        updates.name !== ''
      ) {
        sanitizedUpdates.name = updates.name;
      }

      // Handle xml:lang for name (RFC 4791 Section 5.2.1)
      if ('nameXmlLang' in updates) {
        sanitizedUpdates.nameXmlLang = updates.nameXmlLang;
      }

      // Handle description (can be empty to clear it)
      if ('description' in updates) {
        sanitizedUpdates.description = updates.description;
      }

      // Handle xml:lang for description (RFC 4791 Section 5.2.1)
      if ('descriptionXmlLang' in updates) {
        sanitizedUpdates.descriptionXmlLang = updates.descriptionXmlLang;
      }

      // Handle timezone (required field)
      if (
        'timezone' in updates && // Don't update with empty value
        updates.timezone !== ''
      ) {
        sanitizedUpdates.timezone = updates.timezone;
      }

      // Handle color (required field with default)
      if ('color' in updates) {
        // Use default color if empty
        sanitizedUpdates.color =
          updates.color === '' ? '#0066ff' : updates.color;
      }

      // Handle order (required field with default)
      if ('order' in updates) {
        // Use 0 for order if null/empty
        sanitizedUpdates.order =
          updates.order === null || updates.order === undefined
            ? 0
            : updates.order;
      }

      // (the calendar as it is now, for what is answered and sent on: the
      // one before the update was, with all of its text)
      calendar = limitCalendar(
        await Calendars.findByIdAndUpdate(
          this,
          ctx.state.session,
          calendar._id,
          {
            $set: sanitizedUpdates
          },
          { returnDocument: 'after' }
        )
      );

      // send websocket push notification
      sendNotification(
        this.client,
        ctx.state.user.alias_id,
        'calendarUpdated',
        {
          calendar: {
            id: calendar._id.toString(),
            calendarId,
            name: calendar.name,
            description: calendar.description || '',
            color: calendar.color || '',
            order: calendar.order || 0,
            timezone: calendar.timezone || '',
            readonly: Boolean(calendar.readonly),
            synctoken: calendar.synctoken || '',
            object: 'calendar'
          }
        }
      );

      // send apple push notification so iOS Calendar picks up the
      // PROPPATCH (display-name, color, description, timezone, order).
      sendApnCalendar(this.client, ctx.state.user.alias_id)
        .then()
        .catch((err) => ctx.logger.fatal(err));

      // return early
      return calendar;
    }

    // a calendar put whole is stored in the mailbox, as an event put on its
    // own is (see `createEvent`)
    await ensureDavQuota(
      ctx,
      typeof ctx.request.body === 'string'
        ? Buffer.byteLength(ctx.request.body)
        : 0
    );

    //
    // 1) parse `ctx.request.body` for VCALENDAR and all VEVENT's
    // 2) update the calendar metadata based off VCALENDAR
    // 3) update existing VEVENTS by uid match
    // 4) create new VEVENTS for those that did not have uid match
    //
    let err;
    try {
      // parse `ctx.request.body` for VCALENDAR and all VEVENT's
      const comp = new ICAL.Component(ICAL.parse(ctx.request.body));
      if (!comp) throw new TypeError('Component not parsed');

      const vevents = [
        ...comp.getAllSubcomponents('vevent'),
        ...comp.getAllSubcomponents('vtodo')
      ];
      ctx.logger.debug('vevents found', { count: vevents.length });

      // update the calendar metadata based off VCALENDAR
      const x = [];
      let left = MAX_CALENDAR_TEXT;
      for (const prop of comp.getAllProperties()) {
        // <https://github.com/kewisch/ical.js/blob/main/lib/ical/property.js>
        // prop.name = "x-wr-calname"
        // X-WR-CALNAME:Calendar
        // if character after name is ":" then +1 otherwise include it
        // (or could we just do `getValues()` and it would set it properly?)
        // prop.toICALString()
        if (!prop.name.startsWith('x-')) continue;
        // (those that fit in what a calendar says of itself)
        const value = prop.getValues();
        const length = prop.name.length + String(value).length;
        if (length > left) continue;
        left -= length;
        x.push({
          key: prop.name.toUpperCase(),
          value
        });
      }

      let calendar = await this.getCalendar(ctx, {
        calendarId,
        principalId,
        user
      });

      //
      // Auto-create the calendar when it doesn't exist.
      // Thunderbird's "Publish" feature sends a PUT with a full VCALENDAR
      // body to a calendar-level URL (no eventId).  If the calendar doesn't
      // exist yet we create it on-the-fly using metadata from the ICS body
      // (X-WR-CALNAME for the display name, VTODO presence for component type).
      //
      if (!calendar) {
        const calName =
          comp.getFirstPropertyValue('x-wr-calname') ||
          calendarId ||
          randomUUID();

        // Detect supported component types from the ICS body
        const hasVtodo = comp.getAllSubcomponents('vtodo').length > 0;
        const hasVevent = comp.getAllSubcomponents('vevent').length > 0;
        const supportedComponents = [];
        if (hasVevent) supportedComponents.push('VEVENT');
        if (hasVtodo) supportedComponents.push('VTODO');
        // Default to VEVENT if nothing detected
        if (supportedComponents.length === 0)
          supportedComponents.push('VEVENT');

        ctx.logger.info(
          'Auto-creating calendar for PUT to non-existent calendar',
          {
            calendarId,
            calName,
            supportedComponents
          }
        );

        calendar = await this.createCalendar(
          ctx,
          limitCalendar({
            name: calName,
            description: comp.getFirstPropertyValue('description') || '',
            timezone: comp.getFirstPropertyValue('x-wr-timezone') || '',
            supportedComponents
          })
        );
      }

      const update = limitCalendar({
        name: comp.getFirstPropertyValue('name'),
        prodId: comp.getFirstPropertyValue('prodid'),

        // TODO: it could be HTML so this should be fixed
        description: comp.getFirstPropertyValue('description'),
        // TODO: timezone
        source: comp.getFirstPropertyValue('source'),
        url: comp.getFirstPropertyValue('url'),
        scale: comp.getFirstPropertyValue('calscale'),
        // TODO: refresh-interval -> calendar.ttl
        // NOTE: these are not being set yet
        // categories
        // refresh-interval -> calendar.ttl
        color: comp.getFirstPropertyValue('color'),
        order: Number.parseInt(comp.getFirstPropertyValue('order'), 10) || 0,
        // image
        // conference
        x,
        // TODO: this should probably only happen if the create was successful
        synctoken: bumpSyncToken(calendar.synctoken)
      });

      // Filter out undefined/null values to avoid empty UPDATE statements
      const filteredUpdate = {};
      for (const key of Object.keys(update)) {
        if (update[key] !== undefined && update[key] !== null) {
          filteredUpdate[key] = update[key];
        }
      }

      // Only update if there are actual changes
      if (Object.keys(filteredUpdate).length > 0) {
        calendar = await Calendars.findByIdAndUpdate(
          this,
          ctx.state.session,
          calendar._id,
          {
            $set: filteredUpdate
          }
        );
      }

      // create new VEVENTS/VTODOs
      if (vevents.length > 0) {
        const events = [];

        // we group together events by UID and build a new ICS for each
        const eventIdToEvents = {};

        //
        // Collect VTIMEZONE components from the source VCALENDAR so
        // they can be preserved when re-wrapping individual VEVENTs/VTODOs.
        // RFC 5545 Section 3.6.5 requires VTIMEZONE to be present
        // whenever a TZID parameter is referenced.
        //
        const vtimezones = comp.getAllSubcomponents('vtimezone');

        // a bit of a hack but it will get us the ical string and then rebuild it together with other occurences
        for (const vevent of vevents) {
          const eventId = vevent.getFirstPropertyValue('uid');
          if (!isSANB(eventId)) continue;

          const vc = new ICAL.Component(['vcalendar', [], []]);
          for (const vtz of vtimezones) {
            vc.addSubcomponent(vtz);
          }

          vc.addSubcomponent(vevent);

          if (!Array.isArray(eventIdToEvents[eventId]))
            eventIdToEvents[eventId] = [];
          eventIdToEvents[eventId].push({
            eventId,
            calendar: calendar._id,
            ical: prepareICSForStorage(vc.toString())
          });
        }

        for (const eventId of Object.keys(eventIdToEvents)) {
          // (one object of the calendar, not the whole of it)
          const ical = await this.buildICS(
            ctx,
            eventIdToEvents[eventId],
            calendar,
            false,
            false
          );

          // Check if the event already exists, and if so, then simply update it.
          // Search for both eventId variants (with and without .ics) for backwards compatibility.
          const eventIdVariants = getEventIdVariants(eventId);
          let existingEvent = null;

          for (const variant of eventIdVariants) {
            existingEvent = await CalendarEvents.findOne(
              this,
              ctx.state.session,
              { eventId: variant, calendar: calendar._id }
            );
            if (existingEvent) break;
          }

          // Also check for email-based eventId with @ replaced by _
          if (!existingEvent && isEmail(eventIdVariants[0])) {
            existingEvent = await CalendarEvents.findOne(
              this,
              ctx.state.session,
              {
                eventId: eventIdVariants[0].replace('@', '_'),
                calendar: calendar._id
              }
            );
          }

          if (existingEvent) {
            existingEvent.ical = prepareICSForStorage(ical);
            // Resurrect soft-deleted events during import
            existingEvent.deleted_at = null;
            existingEvent.instance = this;
            existingEvent.session = ctx.state.session;
            existingEvent.isNew = false;
            await existingEvent.save();
            continue;
          }

          events.push({
            // db virtual helper
            instance: this,
            session: ctx.state.session,

            // event obj
            eventId,
            calendar: calendar._id,
            ical,
            // Construct href for sync-collection responses
            // This matches the CalDAV URL format: /dav/{principalId}/{calendarId}/{eventId}.ics
            // Encode @ as %40 in path segments for iOS CalDAV compatibility
            href: `/dav/${principalId.replaceAll(
              '@',
              '%40'
            )}/${calendarId}/${eventId.replaceAll('@', '%40')}.ics`
          });
        }

        if (events.length > 0) {
          // NOTE: CalendarEvents.create() is NOT a restricted static,
          //       so it uses mongoose's default signature: create(doc) or create([docs]).
          //       Each event object already includes `instance` and `session` as virtual properties.
          const calendarEvents = await CalendarEvents.create(events);

          // already wrapped with try/catch
          // (a few at a time: each one reads the alias and the domain, and
          // a calendar put whole can hold thousands of events)
          await forEachInBatches(calendarEvents, (calendarEvent) =>
            this.sendEmailWithICS(ctx, calendar, calendarEvent, 'REQUEST')
          );
          ctx.logger.debug('created events', {
            count: calendarEvents.length,
            principalId,
            calendarId,
            user
          });
        }
      }

      return calendar;
    } catch (_err) {
      err = _err;
    }

    // throw error if any
    if (err) throw err;
  }

  // https://caldav.forwardemail.net/dav/support@forwardemail.net <--- both of these would do the same
  // https://caldav.forwardemail.net/dav/calendars <--- both of these would do the same
  // NOTE: in the future we could do readonly and sharing here with auth permissioning system
  async getCalendarsForPrincipal(ctx, { principalId, _user }) {
    ctx.logger.debug('getCalendarsForPrincipal', { principalId });
    const calendars = await Calendars.find(this, ctx.state.session, {});
    return calendars.map((calendar) => limitCalendar(calendar));
  }

  async getEventsForCalendar(
    ctx,
    {
      calendarId,
      principalId,
      user,
      fullData,
      showDeleted,
      syncToken,
      componentType
    }
  ) {
    ctx.logger.debug('getEventsForCalendar', {
      calendarId,
      principalId,
      fullData,
      syncToken,
      componentType
    });

    limitProps(ctx);

    let calendar;
    try {
      calendar = await this.getCalendar(ctx, {
        calendarId,
        principalId,
        user
      });
    } catch (err) {
      err.calendarId = calendarId;
      err.principalId = principalId;
      if (isTimeoutError(err)) {
        err.isCodeBug = false;
      } else {
        err.isCodeBug = true;
        ctx.logger.fatal(err);
      }

      throw err;
    }

    if (!calendar)
      throw Boom.methodNotAllowed(
        ctx.translateError('CALENDAR_DOES_NOT_EXIST')
      );

    //
    // RFC 6578 incremental sync: if the client supplies a sync-token
    // that matches the calendar's current token, nothing has changed
    // since the last sync — return an empty array immediately.
    //
    // This is the critical fast-path for iOS/macOS Calendar (dataaccessd)
    // which issues sync-collection on every calendar during each sync
    // cycle.  Without this, every request loads all events from the DB,
    // easily exceeding the 30 s request timeout for users with many
    // calendars.
    //
    // When the token does NOT match (or is null/empty for initial sync),
    // we fall through to the full query below per RFC 6578 Section 3.8.
    //
    if (syncToken && calendar.synctoken && syncToken === calendar.synctoken) {
      ctx.logger.debug('sync-token matches, returning empty (no changes)');
      return [];
    }

    //
    // RFC 6578 Section 3.4: On initial synchronization (empty sync-token),
    // the server MUST report only existing resources — tombstones (404)
    // are meaningless to a client that has no prior state.  Only include
    // deleted items when the client supplies a valid sync-token, indicating
    // an incremental sync where deletions must be communicated.
    //
    const includeDeleted = showDeleted && Boolean(syncToken);

    let events;
    try {
      //
      // Performance: filter out soft-deleted events at the SQL level
      // instead of fetching all rows and filtering in JS.
      // The composite index { calendar, deleted_at } makes this efficient.
      //
      const filter = { calendar: calendar._id };
      if (!includeDeleted) filter.deleted_at = { $exists: false };

      //
      // Performance: when the client specifies a component type filter
      // (e.g. VEVENT or VTODO from calendar-query comp-filter), restrict
      // the SQL query to only matching rows.  This avoids loading VTODO
      // rows when the client only wants VEVENTs and vice versa.
      //
      if (componentType) filter.componentType = componentType;

      //
      // Performance: when the client does not request calendar-data
      // (fullData === false), skip loading the large `ical` column.
      // For calendars with hundreds/thousands of events this avoids
      // transferring megabytes of ICS text from SQLite/WSP.
      //
      const projection = fullData
        ? {}
        : {
            eventId: true,
            href: true,
            deleted_at: true,
            componentType: true,
            updated_at: true,
            calendar: true,
            scheduleTag: true
          };
      events = await CalendarEvents.find(
        this,
        ctx.state.session,
        filter,
        projection
      );
    } catch (err) {
      err.calendarId = calendarId;
      err.principalId = principalId;
      err.calendar = calendar._id;
      if (isTimeoutError(err)) {
        err.isCodeBug = false;
      } else {
        err.isCodeBug = true;
        ctx.logger.fatal(err);
      }

      throw err;
    }

    // Safety net: also filter in JS in case the SQL filter missed edge cases
    if (!includeDeleted)
      events = events.filter(
        (e) => e.deleted_at === null || e.deleted_at === undefined
      );

    // Deduplicate by eventId, keeping the most recently updated copy
    events = deduplicateCalendarEvents(events);

    //
    // Normalize hrefs: ensure @ is encoded as %40 in path segments.
    // iOS URL parser treats bare @ in path as a userinfo separator,
    // which corrupts the URL and causes events to silently not appear.
    // This handles events created before the write-path fix was deployed,
    // and also constructs href for old events that have href=null.
    //
    const calId = this.getCalendarId(ctx, calendar);
    for (const event of events) {
      if (event.href) {
        //
        // Normalize legacy /cal/ prefix to canonical /dav/ prefix.
        // Events created before the path migration may have hrefs stored
        // with the old /cal/ prefix.  iOS uses the href from sync-collection
        // responses to construct subsequent GET/PUT/DELETE URLs, so a stale
        // /cal/ prefix causes 404s on the client side.
        //
        if (event.href.startsWith('/cal/'))
          event.href = '/dav/' + event.href.slice(5);

        // Encode bare @ in path segments — iOS URL parser treats bare @
        // in path as a userinfo separator, corrupting the URL.
        if (event.href.includes('@')) {
          event.href = event.href
            .split('/')
            .map((segment) => segment.replaceAll('@', '%40'))
            .join('/');
        }
      } else {
        // Construct href for events that don't have one stored
        event.href = `/dav/${principalId.replaceAll(
          '@',
          '%40'
        )}/${calId}/${event.eventId.replaceAll('@', '%40')}.ics`;
      }
    }

    ctx.logger.debug('events found', { count: events.length });

    return events;
  }

  async getEventsByDate(
    ctx,
    { calendarId, start, end, principalId, user, fullData, componentType }
  ) {
    const recurrenceBudget = createRecurrenceBudget();
    ctx.logger.debug('getEventsByDate', {
      calendarId,
      start,
      end,
      principalId,
      fullData,
      componentType
    });

    limitProps(ctx);

    const calendar = await this.getCalendar(ctx, {
      calendarId,
      principalId,
      user
    });

    if (!calendar)
      throw Boom.methodNotAllowed(
        ctx.translateError('CALENDAR_DOES_NOT_EXIST')
      );

    //
    // Performance optimization: split into two queries to avoid loading
    // and parsing ICS blobs for events that can be filtered at SQL level.
    //
    // 1. Non-recurring events: filter by dtstart/dtend at SQL level
    //    (no ICS parsing needed — dates were extracted on create/update)
    // 2. Recurring events: must load ICS and expand rrule to check
    //    if any occurrence falls in the requested date range
    //
    // For calendars with 200+ events where only ~20 fall in the date
    // range, this avoids parsing ~180 ICS blobs per query.
    //
    const baseFilter = {
      calendar: calendar._id,
      deleted_at: { $exists: false }
    };
    if (componentType) baseFilter.componentType = componentType;

    //
    // Query 1: Non-recurring events with SQL-level date filtering.
    // An event overlaps the range [start, end] when:
    //   event.dtstart <= end AND event.dtend >= start
    //
    // Events without dtstart/dtend (legacy rows before schema migration)
    // are handled in Query 2 as a fallback.
    //
    //
    // Non-recurring filter: require dtstart to exist (non-null) to
    // exclude legacy pre-migration rows.  Legacy rows are handled
    // separately in Query 3 below to avoid duplicates.
    //
    const nonRecurringFilter = {
      ...baseFilter,
      is_recurring: false,
      dtstart: { $exists: true }
    };

    // Only add date constraints when the client provides them.
    // Note: dtstart already has $exists:true above; we merge the
    // $lte constraint into the same object when `end` is provided.
    if (start) nonRecurringFilter.dtend = { $gte: start.toISOString() };
    if (end)
      nonRecurringFilter.dtstart = {
        ...nonRecurringFilter.dtstart,
        $lte: end.toISOString()
      };

    //
    // Performance: as in getEventsForCalendar, skip the large `ical`
    // column when the client does not request calendar-data (these rows
    // are matched by date in SQL and are not parsed below)
    //
    const nonRecurringEvents = await CalendarEvents.find(
      this,
      ctx.state.session,
      nonRecurringFilter,
      fullData
        ? {}
        : {
            eventId: true,
            href: true,
            deleted_at: true,
            componentType: true,
            updated_at: true,
            calendar: true,
            scheduleTag: true
          }
    );

    ctx.logger.debug('non-recurring events matched at SQL level', {
      count: nonRecurringEvents.length
    });

    //
    // Query 2: Recurring events — must parse ICS and expand rrule.
    // Also catches legacy events that have is_recurring=false but
    // dtstart/dtend are null (pre-migration rows).
    //
    const recurringFilter = {
      ...baseFilter,
      is_recurring: true
    };

    const recurringEvents = await CalendarEvents.find(
      this,
      ctx.state.session,
      recurringFilter
    );

    ctx.logger.debug('recurring events to expand', {
      count: recurringEvents.length
    });

    //
    // Also query for legacy events that don't have dtstart populated
    // (created before the schema migration).  These need ICS parsing.
    //
    // NOTE: we use $exists: false to find rows where dtstart IS NULL,
    // which indicates a pre-migration event that needs ICS parsing.
    //
    const legacyFilter = {
      ...baseFilter,
      is_recurring: false,
      dtstart: { $exists: false }
    };

    const legacyEvents = await CalendarEvents.find(
      this,
      ctx.state.session,
      legacyFilter
    );

    if (legacyEvents.length > 0) {
      ctx.logger.debug('legacy events without dtstart (need ICS parsing)', {
        count: legacyEvents.length
      });
    }

    //
    // Query 4: Non-recurring events with dtstart but NO dtend (VTODOs
    // without DUE, and VEVENTs without DTEND stored before their end was
    // worked out).  These cannot be filtered at SQL level because
    // Query 1 requires dtend >= start.  RFC 4791 Section 9.9 Row 2
    // says: overlap when (start <= DTSTART) AND (end > DTSTART).
    // We fetch them here and let the ICS-level filter handle them.
    //
    const noEndFilter = {
      ...baseFilter,
      is_recurring: false,
      dtstart: { $exists: true },
      dtend: { $exists: false }
    };
    // Pre-filter: dtstart must be <= end (if end is specified)
    if (end)
      noEndFilter.dtstart = {
        ...noEndFilter.dtstart,
        $lte: end.toISOString()
      };

    const noEndEvents = await CalendarEvents.find(
      this,
      ctx.state.session,
      noEndFilter
    );

    if (noEndEvents.length > 0) {
      ctx.logger.debug(
        'non-recurring events without dtend (need ICS parsing)',
        {
          count: noEndEvents.length
        }
      );
    }

    // Start with all non-recurring events that matched at SQL level
    const filtered = [...nonRecurringEvents];

    //
    // Now parse ICS only for recurring events + legacy events
    //
    // NOTE: an event can have multiple RRULE, RDATE, EXDATE values
    // NOTE: if you update this, also update the logic in /v1/calendar-events for list querying
    //
    const eventsNeedingParsing = [
      ...recurringEvents,
      ...legacyEvents,
      ...noEndEvents
    ];
    for (const event of eventsNeedingParsing) {
      let comp;
      try {
        comp = new ICAL.Component(ICAL.parse(event.ical));
      } catch (err) {
        ctx.logger.warn('Skipping calendar resource with invalid ICS', {
          err,
          event: event._id,
          calendar: calendar._id
        });
        continue;
      }

      const vevents = comp.getAllSubcomponents('vevent');
      const vtodos = comp.getAllSubcomponents('vtodo');

      if (vevents.length === 0 && vtodos.length === 0) {
        const err = new TypeError('Event missing VEVENT or VTODO component');
        ctx.logger.error(err, {
          eventId: event?.eventId,
          calendarId: calendar?._id
        });
        continue;
      }

      let match = false;

      // Process VEVENT components
      for (const vevent of vevents) {
        let lines = [];
        // start = dtstart
        // end = dtend
        let dtstart = vevent.getFirstPropertyValue('dtstart');
        if (!dtstart || !(dtstart instanceof ICAL.Time)) {
          const err = new TypeError('DTSTART missing on event');
          ctx.logger.warn(err, {
            eventId: event?.eventId,
            calendarId: calendar?._id
          });
          continue;
        }

        dtstart = dtstart.toJSDate();

        const dtend = getEventEnd(vevent)?.toJSDate() || dtstart;

        // IMPORTANT: include DTSTART in the rule-set text. Without it,
        // rrulestr defaults the anchor to `new Date()` and INTERVAL phase
        // collapses across all events parsed in this request — producing
        // false matches and false misses on time-range queries. Mirrors
        // the equivalent fix in app/controllers/api/v1/calendar-events.js.
        // toRruleDtstartLine() also normalises VALUE=DATE (all-day) to a
        // UTC datetime string, since rrulestr@2.8.1 ignores VALUE=DATE.
        const dtstartProp = vevent.getFirstProperty('dtstart');
        if (dtstartProp) lines.push(toRruleDtstartLine(dtstartProp, 'dtstart'));
        const recurrenceStartCount = lines.length;

        for (const key of ['rrule', 'exrule', 'exdate', 'rdate']) {
          const properties = vevent.getAllProperties(key);
          for (const prop of properties) {
            lines.push(prop.toICALString());
          }
        }

        const recurrenceLineCount = lines.length - recurrenceStartCount;

        if (recurrenceLineCount === 0) {
          // Non-recurring event without dtstart/dtend in DB
          if ((!start || start <= dtend) && (!end || end >= dtstart)) {
            match = true;
            break;
          }

          continue;
        }

        // Defence in depth: drop any line that isn't a recognised
        // recurrence-input property (BEGIN:STANDARD/DAYLIGHT bleed,
        // TZNAME, mis-folded continuations … see sanitizeRruleLines
        // header for the full list of producers we've observed).
        lines = sanitizeRruleLines(lines);
        if (lines.length === 0) continue;
        try {
          // (parsed here to report malformed rules; expanded by recurrenceBudget)
          rrulestr(lines.join('\n'));
        } catch (err) {
          if (isRecoverableRruleParseError(err)) {
            // The source resource is retained verbatim, but cannot be safely
            // evaluated for this time-range query.  RFC 4791 collection
            // reports must continue processing other resources.
            ctx.logger.warn('Skipping event with invalid RRULE', {
              err,
              event: event._id,
              calendar: calendar._id
            });
            continue;
          } else {
            if (isTimeoutError(err)) {
              err.isCodeBug = false;
            } else {
              err.isCodeBug = true;
              ctx.logger.fatal(err);
            }

            throw err;
          }
        }

        if (!start && !end) continue;

        // (bounded in time, see helpers/recurrence-budget.js)
        const inRange = recurrenceBudget.matches(lines.join('\n'), {
          // (an occurrence that began before the range can still run into it)
          start: start && new Date(start - Math.max(0, dtend - dtstart - 1)),
          end
        });
        if (inRange === null) {
          // too expensive to tell: include it rather than block or hide it
          ctx.logger.warn('Event recurrence too expensive to expand', {
            event: event._id,
            calendar: calendar._id
          });
          match = true;
          break;
        }

        if (inRange) {
          match = true;
          break;
        }
      }

      // Process VTODO components (tasks)
      if (!match) {
        for (const vtodo of vtodos) {
          let lines = [];
          // For tasks, we use DUE instead of DTEND, and DTSTART might not exist
          let dtstart = vtodo.getFirstPropertyValue('dtstart');
          let due = vtodo.getFirstPropertyValue('due');

          // Convert to JS dates if they exist
          dtstart =
            dtstart && dtstart instanceof ICAL.Time ? dtstart.toJSDate() : null;
          due = due && due instanceof ICAL.Time ? due.toJSDate() : null;

          // Anchor the rule with DTSTART (or DUE if DTSTART is absent).
          // Without an anchor line, rrulestr falls back to parse-time as
          // the start, which collapses INTERVAL phase across all
          // recurring tasks in the request. Mirrors the matching fix in
          // app/controllers/api/v1/calendar-events.js.
          // toRruleDtstartLine() also normalises VALUE=DATE (all-day) to a
          // UTC datetime string, since rrulestr@2.8.1 ignores VALUE=DATE.
          const dtstartProp = vtodo.getFirstProperty('dtstart');
          const dueProp = vtodo.getFirstProperty('due');
          const anchorProp = dtstartProp || dueProp;
          if (anchorProp)
            lines.push(toRruleDtstartLine(anchorProp, anchorProp.name));

          const recurrenceStartCount = lines.length;

          // Collect recurrence rules for tasks (if any)
          for (const key of ['rrule', 'exrule', 'exdate', 'rdate']) {
            const properties = vtodo.getAllProperties(key);
            for (const prop of properties) {
              lines.push(prop.toICALString());
            }
          }

          const recurrenceLineCount = lines.length - recurrenceStartCount;

          if (recurrenceLineCount === 0) {
            //
            // RFC 4791 Section 9.9 — VTODO time-range overlap table.
            // The overlap conditions depend on which combination of
            // DTSTART, DUE, DURATION, COMPLETED, and CREATED are present.
            //
            // Extract COMPLETED and CREATED for the full RFC table.
            //
            let completed = vtodo.getFirstPropertyValue('completed');
            let created = vtodo.getFirstPropertyValue('created');
            completed =
              completed && completed instanceof ICAL.Time
                ? completed.toJSDate()
                : null;
            created =
              created && created instanceof ICAL.Time
                ? created.toJSDate()
                : null;

            const taskStart = dtstart;
            const taskDue = due;

            if (taskStart && taskDue) {
              //
              // Row 1: DTSTART and DUE defined
              // Overlap: (start <= DUE) AND (end > DTSTART)
              //
              const overlaps =
                (!start || start <= taskDue) && (!end || end > taskStart);
              if (overlaps) {
                match = true;
                break;
              }
            } else if (taskStart && !taskDue) {
              //
              // Row 2: DTSTART and DURATION defined (or just DTSTART)
              // Overlap: (start <= DTSTART+DURATION) AND (end > DTSTART)
              // Since we don't parse DURATION separately, treat DTSTART as
              // both start and end (duration=0) per the RFC:
              // Overlap: (start <= DTSTART) AND (end > DTSTART)
              //
              const overlaps =
                (!start || start <= taskStart) && (!end || end > taskStart);
              if (overlaps) {
                match = true;
                break;
              }
            } else if (!taskStart && taskDue) {
              //
              // Row 3: DUE defined (no DTSTART)
              // Overlap: (start < DUE) AND (end >= DUE)
              //
              const overlaps =
                (!start || start < taskDue) && (!end || end >= taskDue);
              if (overlaps) {
                match = true;
                break;
              }
            } else if (completed && created) {
              //
              // Row 4: COMPLETED and CREATED defined (no DTSTART/DUE)
              // Overlap: (start <= COMPLETED) AND (end >= CREATED)
              //
              const overlaps =
                (!start || start <= completed) && (!end || end >= created);
              if (overlaps) {
                match = true;
                break;
              }
            } else if (completed) {
              //
              // Row 5: Only COMPLETED defined (no DTSTART/DUE/CREATED)
              // Overlap: (start <= COMPLETED) AND (end >= COMPLETED)
              //
              const overlaps =
                (!start || start <= completed) && (!end || end >= completed);
              if (overlaps) {
                match = true;
                break;
              }
            } else if (created) {
              //
              // Row 6: Only CREATED defined (no DTSTART/DUE/COMPLETED)
              // Overlap: (end > CREATED)
              //
              const overlaps = !end || end > created;
              if (overlaps) {
                match = true;
                break;
              }
            } else {
              //
              // Row 7: No DTSTART, DUE, COMPLETED, or CREATED
              // The VTODO MUST match all time-range queries.
              // This handles location-based reminders (X-APPLE-PROXIMITY)
              // that have no temporal anchor.
              //
              match = true;
              break;
            }

            continue;
          }

          // Handle recurring tasks (same logic as events)
          // Defence in depth: drop any line that isn't a recognised
          // recurrence-input property (see sanitizeRruleLines header).
          lines = sanitizeRruleLines(lines);
          if (lines.length === 0) continue;
          try {
            // (parsed here to report malformed rules; expanded by recurrenceBudget)
            rrulestr(lines.join('\n'));
          } catch (err) {
            if (isRecoverableRruleParseError(err)) {
              // The source resource is retained verbatim, but cannot be safely
              // evaluated for this time-range query.  Continue with other tasks.
              ctx.logger.warn('Skipping task with invalid RRULE', {
                err,
                event: event._id,
                calendar: calendar._id
              });
              continue;
            } else {
              if (isTimeoutError(err)) {
                err.isCodeBug = false;
              } else {
                err.isCodeBug = true;
                ctx.logger.fatal(err);
              }

              throw err;
            }
          }

          if (!start && !end) continue;

          // (bounded in time, see helpers/recurrence-budget.js)
          const inRange = recurrenceBudget.matches(lines.join('\n'), {
            start,
            end
          });
          if (inRange === null) {
            // too expensive to tell: include it rather than block or hide it
            ctx.logger.warn('Task recurrence too expensive to expand', {
              event: event._id,
              calendar: calendar._id
            });
            match = true;
            break;
          }

          if (inRange) {
            match = true;
            break;
          }
        }
      }

      if (match) filtered.push(event);
    }

    // Deduplicate by eventId, keeping the most recently updated copy
    const results = deduplicateCalendarEvents(filtered);

    // Normalize hrefs: ensure @ is encoded as %40 in path segments (iOS compat)
    const calId = this.getCalendarId(ctx, calendar);
    for (const event of results) {
      if (event.href) {
        // Normalize legacy /cal/ prefix to canonical /dav/ prefix
        if (event.href.startsWith('/cal/'))
          event.href = '/dav/' + event.href.slice(5);

        if (event.href.includes('@')) {
          event.href = event.href
            .split('/')
            .map((segment) => segment.replaceAll('@', '%40'))
            .join('/');
        }
      } else {
        event.href = `/dav/${principalId.replaceAll(
          '@',
          '%40'
        )}/${calId}/${event.eventId.replaceAll('@', '%40')}.ics`;
      }
    }

    return results;
  }

  async getEvent(ctx, { eventId, principalId, calendarId, user, fullData }) {
    ctx.logger.debug('getEvent', {
      eventId,
      principalId,
      calendarId,
      fullData
    });

    // (before anything is read: see `countReported`)
    countReported(ctx, `name:${getEventIdVariants(eventId)[0]}`);

    const calendar = await this.getCalendar(ctx, {
      calendarId,
      principalId,
      user
    });

    if (!calendar)
      throw Boom.methodNotAllowed(
        ctx.translateError('CALENDAR_DOES_NOT_EXIST')
      );

    //
    // Search for ALL matching events (including duplicates) by eventId variants.
    // If duplicates exist, return the latest by updated_at and soft-delete the rest.
    //
    const eventIdVariants = getEventIdVariants(eventId);
    let allMatches = [];

    for (const variant of eventIdVariants) {
      allMatches = await CalendarEvents.find(this, ctx.state.session, {
        eventId: variant,
        calendar: calendar._id,
        deleted_at: { $exists: false }
      });
      if (allMatches.length > 0) break;
    }

    // Also check for email-based eventId with @ replaced by _
    if (allMatches.length === 0 && isEmail(eventIdVariants[0])) {
      allMatches = await CalendarEvents.find(this, ctx.state.session, {
        eventId: eventIdVariants[0].replace('@', '_'),
        calendar: calendar._id,
        deleted_at: { $exists: false }
      });
    }

    // (the same object by another of its spellings)
    if (allMatches.length > 0) countReported(ctx, `id:${allMatches[0]._id}`);

    // Deduplicate: keep the latest by updated_at, soft-delete extras
    if (allMatches.length > 1) {
      const deduped = deduplicateCalendarEvents(allMatches);
      const keeper = deduped[0];
      for (const dup of allMatches) {
        if (dup._id.toString() !== keeper._id.toString()) {
          await CalendarEvents.findByIdAndUpdate(
            this,
            ctx.state.session,
            dup._id,
            { $set: { deleted_at: new Date() } }
          );
        }
      }

      // Normalize href: ensure @ is encoded as %40 (iOS compat)
      if (keeper.href) {
        if (keeper.href.startsWith('/cal/'))
          keeper.href = '/dav/' + keeper.href.slice(5);
        if (keeper.href.includes('@')) {
          keeper.href = keeper.href
            .split('/')
            .map((segment) => segment.replaceAll('@', '%40'))
            .join('/');
        }
      } else {
        keeper.href = `/dav/${principalId.replaceAll(
          '@',
          '%40'
        )}/${calendarId}/${keeper.eventId.replaceAll('@', '%40')}.ics`;
      }

      return keeper;
    }

    const result = allMatches[0] || null;
    if (result) {
      if (result.href) {
        if (result.href.startsWith('/cal/'))
          result.href = '/dav/' + result.href.slice(5);
        if (result.href.includes('@')) {
          result.href = result.href
            .split('/')
            .map((segment) => segment.replaceAll('@', '%40'))
            .join('/');
        }
      } else {
        result.href = `/dav/${principalId.replaceAll(
          '@',
          '%40'
        )}/${calendarId}/${result.eventId.replaceAll('@', '%40')}.ics`;
      }
    }

    return result;
  }

  // eventId: ctx.state.params.eventId,
  // principalId: ctx.state.params.principalId,
  // calendarId: ctx.state.params.calendarId,
  // user: ctx.state.user
  // NOTE: `ical` String is also ctx.request.body in this method
  async createEvent(ctx, { eventId, principalId, calendarId, user }) {
    ctx.logger.debug('createEvent', {
      eventId,
      principalId,
      calendarId
    });
    await ensureDavQuota(
      ctx,
      typeof ctx.request.body === 'string'
        ? Buffer.byteLength(ctx.request.body)
        : 0
    );
    let calendar = await this.getCalendar(ctx, {
      calendarId,
      principalId,
      user
    });

    // Auto-create calendar if it doesn't exist (e.g. Thunderbird "Publish Calendar"
    // sends PUT directly without a preceding MKCALENDAR)
    if (!calendar) {
      ctx.logger.info(
        'Auto-creating calendar for PUT on non-existent calendarId',
        { calendarId }
      );
      calendar = await this.createCalendar(ctx, {
        name: calendarId || randomUUID(),
        description: '',
        timezone: ctx.state.session?.user?.timezone,
        color: undefined,
        order: 0
      });
    }

    // Check if calendar supports the component type being created
    const componentType = getComponentType(ctx.request.body);
    if (!componentType) {
      throw Boom.badRequest('Invalid calendar component');
    }

    if (!calendarSupportsComponent(calendar, componentType)) {
      throw Boom.methodNotAllowed(
        `Calendar does not support ${componentType} components`
      );
    }

    //
    // Search for ALL existing events with the same eventId (including soft-deleted).
    // If found, update the latest one instead of creating a duplicate.
    // This handles: race conditions, re-sent invites, and resurrection of deleted events.
    //
    const eventIdVariants = getEventIdVariants(eventId);
    let existingAll = [];

    for (const variant of eventIdVariants) {
      existingAll = await CalendarEvents.find(this, ctx.state.session, {
        eventId: variant,
        calendar: calendar._id
      });
      if (existingAll.length > 0) break;
    }

    // Pick the latest by updated_at if duplicates exist
    let exists = null;
    if (existingAll.length > 0) {
      const deduped = deduplicateCalendarEvents(existingAll);
      exists = deduped[0];
      // Soft-delete all extra duplicates
      for (const dup of existingAll) {
        if (dup._id.toString() !== exists._id.toString()) {
          await CalendarEvents.findByIdAndUpdate(
            this,
            ctx.state.session,
            dup._id,
            { $set: { deleted_at: new Date() } }
          );
        }
      }
    }

    if (exists) {
      //
      // If the existing event is soft-deleted, resurrect it with the new ICS data.
      // If it's active, update it with the new ICS data (upsert behavior).
      //
      const wasSoftDeleted =
        exists.deleted_at !== null && exists.deleted_at !== undefined;

      ctx.logger.debug(
        'createEvent: existing event found, updating instead of creating',
        {
          eventId,
          calendarId,
          wasSoftDeleted
        }
      );

      const oldIcal = String(exists.ical);

      exists.ical = prepareICSForStorage(ctx.request.body);
      exists.href = ctx.url;
      exists.deleted_at = null;
      exists.instance = this;
      exists.session = ctx.state.session;
      exists.isNew = false;
      const eventUpdated = await exists.save();

      // Bump sync token AFTER the event is saved so the token
      // timestamp is always >= the event's updated_at.
      await Calendars.findByIdAndUpdate(this, ctx.state.session, calendar._id, {
        $set: {
          synctoken: bumpSyncToken(calendar.synctoken)
        }
      });

      //
      // Only send notifications when the ICS actually changed or the event
      // was resurrected from soft-delete.  Identical re-PUTs during sync
      // should not produce user-visible notifications.
      //
      const icalChanged =
        oldIcal !== String(eventUpdated.ical) || wasSoftDeleted;

      if (icalChanged) {
        // Fire-and-forget: send invite emails for the updated event
        // (not when nothing changed for its attendees)
        if (
          wasSoftDeleted ||
          getInviteContent(oldIcal) !==
            getInviteContent(String(eventUpdated.ical))
        )
          setImmediate(() => {
            this.sendEmailWithICS(ctx, calendar, eventUpdated, 'REQUEST').catch(
              (err) => {
                ctx.logger.error('sendEmailWithICS error', { err });
              }
            );
          });

        sendApnCalendar(this.client, ctx.state.user.alias_id)
          .then()
          .catch((err) => ctx.logger.fatal(err));

        sendNotification(
          this.client,
          ctx.state.user.alias_id,
          'calendarEventCreated',
          {
            calendarEvent: {
              id: eventUpdated._id.toString(),
              eventId: eventUpdated.eventId,
              calendarId,
              ical: eventUpdated.ical || ctx.request.body,
              href: eventUpdated.href || ctx.url,
              componentType:
                getComponentType(eventUpdated.ical || ctx.request.body) ||
                'VEVENT',
              object: 'calendar_event'
            }
          }
        );
      } else {
        ctx.logger.debug(
          'createEvent: ICS unchanged on upsert, skipping notification',
          {
            eventId,
            calendarId
          }
        );
      }

      return eventUpdated;
    }

    const calendarEvent = {
      // db virtual helper
      instance: this,
      session: ctx.state.session,

      // event obj
      eventId,
      calendar: calendar._id,
      ical: prepareICSForStorage(ctx.request.body),
      // Store the original request URL for sync-collection responses
      href: ctx.url
    };

    //
    // NOTE: here is Thunderbird's implementation of itip
    //       <https://github.com/mozilla/releases-comm-central/blob/0b146e856d83fc7189a6e79800871916fc00e725/calendar/base/modules/utils/calItipUtils.sys.mjs#L31>

    // TODO: ensure we have support for all these RFC's down the road
    //       <https://stackoverflow.com/a/36344164>
    //       <https://github.com/nextcloud/calendar/wiki/Developer-Resources#rfcs>

    //
    // NOTE: this is how invites get sent
    //       <https://datatracker.ietf.org/doc/html/rfc6047#section-2.5>
    //       <https://sabre.io/dav/scheduling/>
    //       <https://datatracker.ietf.org/doc/html/rfc6047>
    //
    //
    // if SCHEDULE-AGENT=CLIENT then do not send invite
    //
    // From: user1@example.com
    // To: user2@example.com
    // Subject: Phone Conference
    // Mime-Version: 1.0
    // Date: Wed, 07 May 2008 21:30:25 +0400
    // Message-ID: <4821E731.5040506@laptop1.example.com>
    // Content-Type: text/calendar; method=REQUEST; charset=UTF-8
    // Content-Transfer-Encoding: quoted-printable
    //
    // BEGIN:VCALENDAR
    // PRODID:-//Example/ExampleCalendarClient//EN
    // METHOD:REQUEST
    // VERSION:2.0
    // BEGIN:VEVENT
    // ORGANIZER:mailto:user1@example.com
    // ATTENDEE;ROLE=CHAIR;PARTSTAT=ACCEPTED:mailto:user1@example.com
    // ATTENDEE;RSVP=YES;CUTYPE=INDIVIDUAL:mailto:user2@example.com
    // DTSTAMP:20080507T170000Z
    // DTSTART:20080701T160000Z
    // DTEND:20080701T163000Z
    // SUMMARY:Phone call to discuss your last visit
    // DESCRIPTION:=D1=82=D1=8B =D0=BA=D0=B0=D0=BA - =D0=B4=D0=BE=D0=
    //  =B2=D0=BE=D0=BB=D0=B5=D0=BD =D0=BF=D0=BE=D0=B5=D0=B7=D0=B4=D0=BA=D0
    //  =BE=D0=B9?
    // UID:calsvr.example.com-8739701987387998
    // SEQUENCE:0
    // STATUS:TENTATIVE
    // END:VEVENT
    // END:VCALENDAR
    //

    //
    // NOTE: see this thread from nextcloud regarding description
    //       and the issues (and cleanup necessary) that was done to support Thunderbird and other clients
    //
    //       <https://github.com/nextcloud/calendar/issues/3863>
    //       <https://github.com/nextcloud/tasks/issues/2239>
    //       <https://github.com/nextcloud/calendar/pull/3924>
    //       <https://github.com/nextcloud/tasks/pull/2240/commits/cb87ab1b5ca3abdfa012e26fbe85827275f4cb66>
    //       <https://github.com/nextcloud/calendar/issues/3234>
    //       <https://github.com/nextcloud/server/pull/41370>
    //

    ctx.logger.debug('create calendar event', {
      eventId: calendarEvent.eventId
    });

    const eventCreated = await CalendarEvents.create(calendarEvent);

    // Bump the calendar sync token AFTER the event is successfully created.
    // This ensures CalDAV clients (e.g. iPhone Reminders) see the new token
    // only when the event actually exists in the database.
    await Calendars.findByIdAndUpdate(this, ctx.state.session, calendar._id, {
      $set: {
        synctoken: bumpSyncToken(calendar.synctoken)
      }
    });

    // Fire and forget - don't block the response waiting for email to be sent
    // Use setImmediate to completely detach from the current execution context
    // The sendEmailWithICS method is already wrapped with try/catch internally
    setImmediate(() => {
      this.sendEmailWithICS(ctx, calendar, eventCreated, 'REQUEST').catch(
        (err) => {
          ctx.logger.error('sendEmailWithICS error', { err });
        }
      );
    });

    // send apple push notification for calendar sync
    sendApnCalendar(this.client, ctx.state.user.alias_id)
      .then()
      .catch((err) => ctx.logger.fatal(err));

    // send websocket push notification
    sendNotification(
      this.client,
      ctx.state.user.alias_id,
      'calendarEventCreated',
      {
        calendarEvent: {
          id: eventCreated._id.toString(),
          eventId: eventCreated.eventId,
          calendarId,
          ical: eventCreated.ical || ctx.request.body,
          href: eventCreated.href || ctx.url,
          componentType:
            getComponentType(eventCreated.ical || ctx.request.body) || 'VEVENT',
          object: 'calendar_event'
        }
      }
    );
    return eventCreated;
  }

  // NOTE: `ical` String is also ctx.request.body in this method
  async updateEvent(ctx, { eventId, principalId, calendarId, user }) {
    //
    // TODO: caldav-adapter v7.0.0 changed in that if-none-match then it doesn't 412 anymore
    //       so we should implement this logic ourselves here, see these commits and this reference:
    //
    // if (ctx.get('if-none-match') === '*') {
    //   log.warn('if-none-match: * header present, precondition failed');
    //   ctx.status = 412;
    //   ctx.body = preconditionFail(ctx.url, 'no-uid-conflict');
    //   return;
    // }
    ctx.logger.debug('updateEvent', {
      eventId,
      principalId,
      calendarId
    });
    await ensureDavQuota(ctx);

    const calendar = await this.getCalendar(ctx, {
      calendarId,
      principalId,
      user
    });

    if (!calendar)
      throw Boom.methodNotAllowed(
        ctx.translateError('CALENDAR_DOES_NOT_EXIST')
      );

    // Check if calendar supports the component type being updated
    const componentType = getComponentType(ctx.request.body);
    if (!componentType) {
      throw Boom.badRequest('Invalid calendar component');
    }

    if (!calendarSupportsComponent(calendar, componentType)) {
      throw Boom.methodNotAllowed(
        `Calendar does not support ${componentType} components`
      );
    }

    //
    // Search for ALL matching events (including duplicates) by eventId variants.
    // If duplicates exist, keep the latest by updated_at and soft-delete the rest.
    //
    const eventIdVariants = getEventIdVariants(eventId);
    let allMatches = [];

    for (const variant of eventIdVariants) {
      allMatches = await CalendarEvents.find(this, ctx.state.session, {
        eventId: variant,
        calendar: calendar._id
      });
      if (allMatches.length > 0) break;
    }

    // Also check for email-based eventId with @ replaced by _
    if (allMatches.length === 0 && isEmail(eventIdVariants[0])) {
      allMatches = await CalendarEvents.find(this, ctx.state.session, {
        eventId: eventIdVariants[0].replace('@', '_'),
        calendar: calendar._id
      });
    }

    // Deduplicate: keep the latest by updated_at, soft-delete extras
    let e = null;
    if (allMatches.length > 1) {
      const deduped = deduplicateCalendarEvents(allMatches);
      e = deduped[0];
      // Soft-delete all extra duplicates
      for (const dup of allMatches) {
        if (dup._id.toString() !== e._id.toString()) {
          await CalendarEvents.findByIdAndUpdate(
            this,
            ctx.state.session,
            dup._id,
            { $set: { deleted_at: new Date() } }
          );
        }
      }
    } else if (allMatches.length === 1) {
      e = allMatches[0];
    }

    //
    // RFC 7232 Section 3.2: If-None-Match
    // When a client sends "If-None-Match: *", the server MUST NOT perform
    // the requested method if the target resource exists.
    // This precondition is now handled in caldav-adapter/routes/calendar/calendar/put.js
    // but we keep this check here as a safety measure for direct calls to updateEvent.
    //
    // Note: The caldav-adapter should return 412 Precondition Failed before
    // reaching this point, but if it doesn't, we log a warning.
    //
    if (ctx.get('if-none-match') === '*' && e) {
      ctx.logger.warn('If-None-Match: * received for existing event', {
        url: ctx.url,
        eventId,
        principalId,
        calendarId
      });
      // The caldav-adapter should have already returned 412, but if we get here,
      // throw a proper Boom error instead of a TypeError
      throw Boom.preconditionFailed(
        ctx.translateError('PRECONDITION_FAILED_EVENT_EXISTS')
      );
    }

    if (!e) throw Boom.badRequest(ctx.translateError('EVENT_DOES_NOT_EXIST'));

    // db virtual helper
    e.instance = this;
    e.session = ctx.state.session;

    // so we can call `save()`
    e.isNew = false;

    const oldCalStr = String(e.ical);

    //
    // Resurrect soft-deleted events: if the event was previously deleted
    // and a client sends a PUT update (e.g. re-sent invite, iOS acceptance),
    // clear deleted_at so it becomes active again.
    //
    if (e.deleted_at !== null && e.deleted_at !== undefined) {
      ctx.logger.debug('updateEvent: resurrecting soft-deleted event', {
        eventId,
        calendarId
      });
      e.deleted_at = null;
    }

    //
    // Set href if not already set (for events created before href field was added).
    // This ensures sync-collection responses use the correct URL.
    //
    if (!e.href) {
      e.href = ctx.url;
    }

    e.ical = prepareICSForStorage(ctx.request.body);

    // save event
    e = await e.save();

    // Bump the calendar sync token AFTER the event save succeeds.
    // Previously this was done before the save, which meant the token
    // could be bumped even if the save failed — creating a gap where
    // CalDAV clients (e.g. iPhone Reminders) would think they are
    // up-to-date when they are not.
    await Calendars.findByIdAndUpdate(this, ctx.state.session, calendar._id, {
      $set: {
        synctoken: bumpSyncToken(calendar.synctoken)
      }
    });

    //
    // Determine if this is an organizer update or an attendee PARTSTAT change
    // RFC 5546: If the authenticated user is an attendee (not organizer),
    // and their PARTSTAT changed, send a REPLY to the organizer instead of REQUEST
    //
    const newComp = new ICAL.Component(ICAL.parse(e.ical));
    const newVevent =
      newComp.getFirstSubcomponent('vevent') ||
      newComp.getFirstSubcomponent('vtodo');
    const organizerProp = newVevent
      ? newVevent.getFirstProperty('organizer')
      : null;
    const organizerValue = organizerProp ? organizerProp.getFirstValue() : null;
    const organizerEmail = organizerValue
      ? organizerValue
          .replace(/^mailto:/i, '')
          .toLowerCase()
          .trim()
      : null;
    const isOrganizer = organizerEmail === ctx.state.user.username;

    if (!isOrganizer && organizerEmail && oldCalStr && newVevent) {
      //
      // GAP 3: Attendee-side REPLY generation
      // Uses shared helper to detect PARTSTAT changes across all VEVENTs
      // (master + overrides with RECURRENCE-ID).
      //
      const { changed, scheduleAgent } = detectAttendeePartstatChange(
        e.ical,
        oldCalStr,
        ctx.state.user.username
      );
      //
      // RFC 6638 §8.1: Schedule-Reply: F header suppresses the REPLY.
      // RFC 6638 §7.1: SCHEDULE-AGENT=CLIENT or NONE on the attendee also suppresses it.
      //
      const scheduleReplyHeader = ctx.get('schedule-reply');
      const suppressReply =
        scheduleReplyHeader === 'F' ||
        (scheduleAgent &&
          ['CLIENT', 'NONE'].includes(scheduleAgent.toUpperCase()));
      if (changed && !suppressReply) {
        setImmediate(() => {
          this.sendEmailWithICS(ctx, calendar, e, 'REPLY', oldCalStr).catch(
            (err) => {
              ctx.logger.error('sendEmailWithICS REPLY error', { err });
            }
          );
        });
      }
    } else if (isOrganizer) {
      //
      // GAP 4 & 5: Organizer update - check for significant changes.
      // Uses shared helper to reset PARTSTATs and increment SEQUENCE
      // on time/recurrence changes across all VEVENTs.
      //
      if (oldCalStr) {
        const { updatedIcal, resetCount } = resetPartstatsOnSignificantChange(
          e.ical,
          oldCalStr,
          organizerEmail
        );

        if (resetCount > 0) {
          // Save the updated iCal with reset PARTSTATs
          e.ical = prepareICSForStorage(updatedIcal);
          e.instance = this;
          e.session = ctx.state.session;
          e.isNew = false;
          e = await e.save();
        }
      }

      // Fire and forget - send REQUEST to attendees
      // (not for an event saved again as it was, which would email everyone
      // again, and count toward the organizer's outbound threshold)
      if (getInviteContent(oldCalStr) !== getInviteContent(String(e.ical)))
        setImmediate(() => {
          this.sendEmailWithICS(ctx, calendar, e, 'REQUEST', oldCalStr).catch(
            (err) => {
              ctx.logger.error('sendEmailWithICS error', { err });
            }
          );
        });
    }

    //
    // Skip notifications when the ICS data has not actually changed.
    // CalDAV clients (e.g. Thunderbird, Apple Calendar) may re-PUT identical
    // data during sync without any meaningful edits — sending a notification
    // for these no-op updates is confusing to the user.
    //
    const newCalStr = String(e.ical);
    const icalChanged = oldCalStr !== newCalStr;

    if (icalChanged) {
      // send apple push notification for calendar sync
      sendApnCalendar(this.client, ctx.state.user.alias_id)
        .then()
        .catch((err) => ctx.logger.fatal(err));

      // send websocket push notification
      sendNotification(
        this.client,
        ctx.state.user.alias_id,
        'calendarEventUpdated',
        {
          calendarEvent: {
            id: e._id.toString(),
            eventId,
            calendarId,
            ical: e.ical || ctx.request.body,
            href: e.href || ctx.url,
            componentType:
              getComponentType(e.ical || ctx.request.body) || 'VEVENT',
            object: 'calendar_event'
          }
        }
      );
    } else {
      ctx.logger.debug('updateEvent: ICS unchanged, skipping notification', {
        eventId,
        calendarId
      });
    }

    return e;
  }

  async deleteCalendar(ctx, { principalId, calendarId, user }) {
    // , calendar
    ctx.logger.debug('deleteCalendar', { principalId, calendarId });
    const calendar = await this.getCalendar(ctx, {
      calendarId,
      principalId,
      user
    });
    if (!calendar)
      throw Boom.methodNotAllowed(
        ctx.translateError('CALENDAR_DOES_NOT_EXIST')
      );

    //
    // email the user a backup of the calendar and its events
    // (e.g. in case user accidentally deleted it)
    //
    const calendarEvents = await CalendarEvents.find(this, ctx.state.session, {
      calendar: calendar._id,
      deleted_at: { $exists: false }
    });

    if (calendarEvents.length > 0) {
      const ics = await this.buildICS(ctx, calendarEvents, calendar);

      const [alias, domain] = await Promise.all([
        // get alias (and populate user, which is required for Emails.queue method)
        Aliases.findOne({ id: ctx.state.user.alias_id })
          .populate('user')
          .lean()
          .exec(),
        // get domain (and populate members, which is required for Emails.queue method)
        Domains.findOne({ id: ctx.state.user.domain_id })
          .populate(
            'members.user',
            `id plan ${config.userFields.isBanned} ${config.userFields.hasVerifiedEmail} ${config.userFields.planExpiresAt} ${config.userFields.stripeSubscriptionID} ${config.userFields.paypalSubscriptionID}`
          )
          .lean()
          .exec()
      ]);

      //
      // NOTE: a backup that cannot be mailed (one too large for an email, or
      //       past what the alias may send) does not keep the calendar from
      //       being deleted, as when it is deleted over the API (see
      //       `sendCalendarDeletedBackup`): the request failed as an error
      //       of the server, each time, and the calendar stayed
      //
      await Emails.queue({
        message: {
          from: ctx.state.user.username,
          to: ctx.state.user.username,
          subject: i18n.translate(
            'CALENDAR_DELETED_BACKUP',
            ctx.locale,
            calendar.name,
            calendarEvents.length
          ),
          icalEvent: {
            filename: 'calendar.ics',
            content: ics
          }
        },
        alias,
        domain,
        user: alias ? alias.user : undefined,
        date: new Date()
      }).catch((err) => ctx.logger.fatal(err));
    }

    // delete all events for this calendar
    await CalendarEvents.deleteMany(this, ctx.state.session, {
      calendar: calendar._id
    });

    // delete the calendar itself
    await Calendars.deleteOne(this, ctx.state.session, {
      _id: calendar._id
    });

    // send websocket push notification
    sendNotification(this.client, ctx.state.user.alias_id, 'calendarDeleted', {
      calendar: {
        id: calendar._id.toString(),
        calendarId,
        name: calendar.name,
        object: 'calendar'
      }
    });

    // send apple push notification so iOS Calendar removes the deleted
    // collection from its calendar-home listing on the next refresh.
    sendApnCalendar(this.client, ctx.state.user.alias_id)
      .then()
      .catch((err) => ctx.logger.fatal(err));
  }

  async deleteEvent(ctx, { eventId, principalId, calendarId, user }) {
    // , calendar
    ctx.logger.debug('deleteEvent', { eventId, principalId, calendarId });

    const calendar = await this.getCalendar(ctx, {
      calendarId,
      principalId,
      user
    });

    if (!calendar)
      throw Boom.methodNotAllowed(
        ctx.translateError('CALENDAR_DOES_NOT_EXIST')
      );

    //
    // Search for ALL matching events (including duplicates) and soft-delete them all.
    // Use find() instead of findOne() to handle duplicate rows.
    // (not those already deleted: a DELETE sent again would mail the
    // attendees or the organizer again)
    //
    const eventIdVariants = getEventIdVariants(eventId);
    let events = [];

    for (const variant of eventIdVariants) {
      const found = await CalendarEvents.find(this, ctx.state.session, {
        eventId: variant,
        calendar: calendar._id,
        deleted_at: { $exists: false }
      });
      if (found.length > 0) {
        events = found;
        break;
      }
    }

    // Also check for email-based eventId with @ replaced by _
    if (events.length === 0 && isEmail(eventIdVariants[0])) {
      events = await CalendarEvents.find(this, ctx.state.session, {
        eventId: eventIdVariants[0].replace('@', '_'),
        calendar: calendar._id,
        deleted_at: { $exists: false }
      });
    }

    // Use the first (most complete) event for notification purposes
    const event = events[0];

    if (event) {
      //
      // NOTE: we can't simply delete the calendar, we need to also store changes made
      //       <https://github.com/sabre-io/dav/blob/58be83aae10a244372f113b63624c48034378094/lib/CalDAV/Backend/PDO.php#L944-L958>
      //       (e.g. added, modified, and deleted are the different types of changes made)
      //
      //       then when REPORT method is invoked, e.g. for sync-collection or sync-token
      //       it will return with 404 for events deleted, etc
      //       <https://github.com/sabre-io/dav/blob/58be83aae10a244372f113b63624c48034378094/lib/DAV/Sync/Plugin.php#L166-L174>
      //
      //       <https://www.rfc-editor.org/rfc/rfc6578.html#page-14:~:text=The%20content%20of%20each%20DAV%3Aresponse%20element%20differs%20depending%20on%20how%0A%20%20%20%20%20%20the%20member%20was%20altered%3A>
      //
      //       > For members that have changed (i.e., are new or have had their
      //       mapped resource modified), the DAV:response MUST contain at
      //       least one DAV:propstat element and MUST NOT contain any
      //       DAV:status element.
      //
      //       > For members that have been removed, the DAV:response MUST
      //       contain one DAV:status with a value set to '404 Not Found' and
      //       MUST NOT contain any DAV:propstat element.
      //

      //
      // Soft-delete ALL duplicate events with this eventId.
      // This ensures no orphaned duplicates remain active.
      //
      for (const ev of events) {
        const updateFields = {
          deleted_at: new Date()
        };
        if (!ev.href) {
          updateFields.href = ctx.url;
        }

        await CalendarEvents.findByIdAndUpdate(
          this,
          ctx.state.session,
          ev._id,
          {
            $set: updateFields
          }
        );
      }

      // Bump the calendar sync token AFTER the soft-delete succeeds.
      // This ensures CalDAV clients (e.g. iPhone Reminders) see the new
      // token only when the deletion has actually been persisted.
      await Calendars.findByIdAndUpdate(this, ctx.state.session, calendar._id, {
        $set: {
          synctoken: bumpSyncToken(calendar.synctoken)
        }
      });

      //
      // Determine if the user is the organizer or an attendee
      // If organizer: send CANCEL to all attendees
      // If attendee: send DECLINED REPLY to organizer (RFC 5546 Section 3.2.3)
      //
      {
        const delComp = new ICAL.Component(ICAL.parse(event.ical));
        const delVevent =
          delComp.getFirstSubcomponent('vevent') ||
          delComp.getFirstSubcomponent('vtodo');
        const delOrgProp = delVevent
          ? delVevent.getFirstProperty('organizer')
          : null;
        const delOrgValue = delOrgProp ? delOrgProp.getFirstValue() : null;
        const delOrgEmail = delOrgValue
          ? delOrgValue
              .replace(/^mailto:/i, '')
              .toLowerCase()
              .trim()
          : null;
        const isDelOrganizer = delOrgEmail === ctx.state.user.username;

        if (isDelOrganizer) {
          // Organizer deleting - send CANCEL to attendees
          setImmediate(() => {
            this.sendEmailWithICS(ctx, calendar, event, 'CANCEL').catch(
              (err) => {
                ctx.logger.error('sendEmailWithICS CANCEL error', { err });
              }
            );
          });
        } else if (delOrgEmail && delVevent) {
          // Check if event is already cancelled by organizer
          // If so, don't send DECLINED reply (organizer already knows event is cancelled)
          const statusProp = delVevent.getFirstPropertyValue('status');
          if (statusProp && statusProp.toUpperCase() === 'CANCELLED') {
            ctx.logger.debug(
              'Event already cancelled, skipping DECLINED reply',
              {
                eventId: event.eventId,
                status: statusProp
              }
            );
          } else {
            // Attendee deleting - send DECLINED REPLY to organizer
            // RFC 6638 §8.1: Schedule-Reply: F header suppresses the REPLY.
            // RFC 6638 §7.1: SCHEDULE-AGENT=CLIENT or NONE also suppresses it.
            const delScheduleReplyHeader = ctx.get('schedule-reply');
            const attProps = delVevent.getAllProperties('attendee');
            let shouldSendReply = delScheduleReplyHeader !== 'F';
            for (const att of attProps) {
              const email = (att.getFirstValue() || '')
                .replace(/^mailto:/i, '')
                .toLowerCase()
                .trim();
              if (email === ctx.state.user.username) {
                const sa = att.getParameter('schedule-agent');
                if (sa && ['CLIENT', 'NONE'].includes(sa.toUpperCase())) {
                  shouldSendReply = false;
                }

                // Set PARTSTAT to DECLINED before sending
                att.setParameter('partstat', 'DECLINED');
                break;
              }
            }

            if (shouldSendReply) {
              // Update the event ical with DECLINED status for the REPLY
              const declinedEvent = {
                ...event,
                ical: delComp.toString()
              };
              setImmediate(() => {
                this.sendEmailWithICS(
                  ctx,
                  calendar,
                  declinedEvent,
                  'REPLY'
                ).catch((err) => {
                  ctx.logger.error('sendEmailWithICS REPLY error', { err });
                });
              });
            }
          }
        }
      }

      // send apple push notification for calendar sync
      sendApnCalendar(this.client, ctx.state.user.alias_id)
        .then()
        .catch((err) => ctx.logger.fatal(err));

      // send websocket push notification
      sendNotification(
        this.client,
        ctx.state.user.alias_id,
        'calendarEventDeleted',
        {
          calendarEvent: {
            id: event._id.toString(),
            eventId: event.eventId,
            calendarId,
            ical: event.ical || '',
            componentType: getComponentType(event.ical || '') || 'VEVENT',
            object: 'calendar_event'
          }
        }
      );
    }

    return event;
  }

  //
  // NOTE: originally we used ical-generator to rebuild the ICS file
  //       however it wasn't in conformity with the RFC specification
  //       and after finding numerous issues we decided to simply re-use the existing ICS file
  //
  // (the adapter asks for the calendar whole with all of its events, and
  // for one of its objects with that one)
  // eslint-disable-next-line max-params
  async buildICS(
    ctx,
    events,
    calendar,
    method = false,
    isWhole = Array.isArray(events)
  ) {
    return buildICSHelper(ctx, events, calendar, method, isWhole);
  }

  //
  // RFC 8607: Managed Attachments
  // <https://www.rfc-editor.org/rfc/rfc8607.html>
  //
  // Handle POST requests for attachment-add, attachment-update, attachment-remove.
  // Attachment binary data is stored inline in the ICS as base64-encoded
  // ATTACH properties with MANAGED-ID, FMTTYPE, SIZE, FILENAME parameters.
  //
  async handleManagedAttachment(ctx) {
    //
    // 1. Authenticate the request using Basic Auth
    //
    const credentials = basicAuth(ctx.req);
    if (!credentials) throw Boom.unauthorized('Authentication required');
    await setupAuthSession.call(this, ctx, credentials.name, credentials.pass);
    // Set CalDAV-specific user properties (same as this.authenticate)
    ctx.state.user.principalId = ctx.state.user.username;
    ctx.state.user.principalName = ctx.state.user.username;
    await ensureDefaultCalendars.call(this, ctx);

    //
    // 2. Parse URL to extract principalId, calendarId, eventId
    //    URL pattern: /dav/:principalId/:calendarId/:eventId
    //
    const urlPath = ctx.path.replace(/^\/dav\//, '');
    const parts = urlPath.split('/');
    if (parts.length < 3) {
      throw Boom.badRequest(
        'Invalid CalDAV resource URL for managed attachment'
      );
    }

    const principalId = decodeURIComponent(parts[0]);
    const calendarId = decodeURIComponent(parts[1]);
    const eventId = decodeURIComponent(parts.slice(2).join('/'));

    //
    // 3. Parse query parameters
    //
    const { action } = ctx.query;
    const managedId = ctx.query['managed-id'];

    if (
      !action ||
      !['attachment-add', 'attachment-update', 'attachment-remove'].includes(
        action
      )
    ) {
      throw Boom.badRequest(
        `Invalid or missing action parameter: ${action || '(none)'}`
      );
    }

    if (
      (action === 'attachment-update' || action === 'attachment-remove') &&
      !managedId
    ) {
      throw Boom.badRequest(`managed-id parameter is required for ${action}`);
    }

    //
    // 4. Find the calendar and event
    //
    const calendar = await this.getCalendar(ctx, {
      calendarId,
      principalId,
      user: ctx.state.user
    });

    if (!calendar) {
      throw Boom.notFound('Calendar not found');
    }

    const eventIdVariants = getEventIdVariants(eventId);
    let event = null;
    for (const variant of eventIdVariants) {
      event = await CalendarEvents.findOne(this, ctx.state.session, {
        eventId: variant,
        calendar: calendar._id
      });
      if (event) break;
    }

    if (!event) {
      throw Boom.notFound('Calendar event not found');
    }

    //
    // 5. Parse the existing ICS
    //
    const parsed = ICAL.parse(event.ical);
    const comp = new ICAL.Component(parsed);
    const vevent =
      comp.getFirstSubcomponent('vevent') || comp.getFirstSubcomponent('vtodo');
    if (!vevent) {
      throw Boom.badRequest('No VEVENT or VTODO found in calendar object');
    }

    let newManagedId;

    switch (action) {
      case 'attachment-add': {
        //
        // RFC 8607 Section 3.1: Adding Attachments
        //
        const existingAttachments = vevent
          .getAllProperties('attach')
          .filter((p) => p.getParameter('managed-id'));
        if (existingAttachments.length >= MAX_ATTACHMENTS_PER_RESOURCE) {
          throw Boom.badRequest(
            `Maximum number of attachments (${MAX_ATTACHMENTS_PER_RESOURCE}) reached`
          );
        }

        // Read the raw binary body with streaming size enforcement
        // to prevent memory exhaustion from oversized uploads.
        const contentLength = Number.parseInt(
          ctx.req.headers['content-length'],
          10
        );
        if (contentLength > MAX_ATTACHMENT_SIZE) {
          throw Boom.entityTooLarge(
            `Attachment exceeds maximum size of ${MAX_ATTACHMENT_SIZE} bytes`
          );
        }

        await ensureDavQuota(ctx, contentLength || 0);

        const chunks = [];
        let totalBytes = 0;
        for await (const chunk of ctx.req) {
          totalBytes += chunk.length;
          if (totalBytes > MAX_ATTACHMENT_SIZE) {
            ctx.req.destroy();
            throw Boom.entityTooLarge(
              `Attachment exceeds maximum size of ${MAX_ATTACHMENT_SIZE} bytes`
            );
          }

          chunks.push(chunk);
        }

        const bodyBuffer = Buffer.concat(chunks);

        if (bodyBuffer.length === 0) {
          throw Boom.badRequest('Attachment body is empty');
        }

        // Generate a unique MANAGED-ID
        newManagedId = randomUUID();

        // Get content type and filename from headers
        const contentType =
          ctx.get('Content-Type') || 'application/octet-stream';
        const contentDisposition = ctx.get('Content-Disposition') || '';
        const filename = parseContentDispositionFilename(contentDisposition);

        // Encode attachment data as base64
        const base64Data = bodyBuffer.toString('base64');

        // Build the ATTACH property with managed-id parameters
        const attachProp = new ICAL.Property('attach', vevent);
        attachProp.setParameter('managed-id', newManagedId);
        attachProp.setParameter('fmttype', contentType);
        attachProp.setParameter('size', String(bodyBuffer.length));
        attachProp.setParameter('filename', filename);
        attachProp.setParameter('encoding', 'BASE64');
        attachProp.resetType('binary');
        attachProp.setValue(base64Data);
        vevent.addProperty(attachProp);

        break;
      }

      case 'attachment-update': {
        //
        // RFC 8607 Section 3.2: Updating Attachments
        //
        const attachProps = vevent.getAllProperties('attach');
        const target = attachProps.find(
          (p) => p.getParameter('managed-id') === managedId
        );
        if (!target) {
          throw Boom.notFound(
            `Attachment with managed-id "${managedId}" not found`
          );
        }

        // Read the raw binary body with streaming size enforcement
        // to prevent memory exhaustion from oversized uploads.
        const contentLength = Number.parseInt(
          ctx.req.headers['content-length'],
          10
        );
        if (contentLength > MAX_ATTACHMENT_SIZE) {
          throw Boom.entityTooLarge(
            `Attachment exceeds maximum size of ${MAX_ATTACHMENT_SIZE} bytes`
          );
        }

        // (as attachment-add: it stores up to as much)
        await ensureDavQuota(ctx, contentLength || 0);

        const chunks = [];
        let totalBytes = 0;
        for await (const chunk of ctx.req) {
          totalBytes += chunk.length;
          if (totalBytes > MAX_ATTACHMENT_SIZE) {
            ctx.req.destroy();
            throw Boom.entityTooLarge(
              `Attachment exceeds maximum size of ${MAX_ATTACHMENT_SIZE} bytes`
            );
          }

          chunks.push(chunk);
        }

        const bodyBuffer = Buffer.concat(chunks);

        if (bodyBuffer.length === 0) {
          throw Boom.badRequest('Attachment body is empty');
        }

        // Generate a new MANAGED-ID for the updated attachment
        newManagedId = randomUUID();

        const contentType =
          ctx.get('Content-Type') || 'application/octet-stream';
        const contentDisposition = ctx.get('Content-Disposition') || '';
        const filename = contentDisposition
          ? parseContentDispositionFilename(contentDisposition)
          : target.getParameter('filename') || 'attachment';

        const base64Data = bodyBuffer.toString('base64');

        // Update the existing ATTACH property in-place
        target.setParameter('managed-id', newManagedId);
        target.setParameter('fmttype', contentType);
        target.setParameter('size', String(bodyBuffer.length));
        target.setParameter('filename', filename);
        target.setParameter('encoding', 'BASE64');
        target.resetType('binary');
        target.setValue(base64Data);

        break;
      }

      case 'attachment-remove': {
        //
        // RFC 8607 Section 3.3: Removing Attachments
        //
        const attachProps = vevent.getAllProperties('attach');
        const target = attachProps.find(
          (p) => p.getParameter('managed-id') === managedId
        );
        if (!target) {
          throw Boom.notFound(
            `Attachment with managed-id "${managedId}" not found`
          );
        }

        vevent.removeProperty(target);

        break;
      }
      // No default
    }

    //
    // 6. Save the updated ICS back to the event
    //
    // Post-process to quote FILENAME values containing spaces
    // (ical.js does not auto-quote parameter values per RFC 5545 Section 3.2)
    event.instance = this;
    event.session = ctx.state.session;
    event.isNew = false;
    event.ical = prepareICSForStorage(comp.toString());
    event = await event.save();
    // Bump the calendar sync token
    await Calendars.findByIdAndUpdate(this, ctx.state.session, calendar._id, {
      $set: {
        synctoken: bumpSyncToken(calendar.synctoken)
      }
    });

    //
    // 7. Return the appropriate response per RFC 8607
    //
    if (action === 'attachment-remove') {
      // Check Prefer header for return=representation
      const prefer = ctx.get('Prefer') || '';
      if (prefer.includes('return=representation')) {
        ctx.status = 200;
        ctx.set('Content-Type', 'text/calendar; charset=utf-8');
        ctx.set('ETag', etag(event.updated_at.toISOString()));
        ctx.body = event.ical;
      } else {
        ctx.status = 204;
        ctx.body = '';
      }
    } else {
      // attachment-add returns 201, attachment-update returns 200
      ctx.status = action === 'attachment-add' ? 201 : 200;
      ctx.set('Cal-Managed-ID', newManagedId);
      ctx.set('ETag', etag(event.updated_at.toISOString()));

      // Return updated ICS if Prefer: return=representation
      const prefer = ctx.get('Prefer') || '';
      if (prefer.includes('return=representation')) {
        ctx.set('Content-Type', 'text/calendar; charset=utf-8');
        ctx.body = event.ical;
      } else {
        ctx.body = '';
      }
    }

    ctx.set('DAV', DAV_HEADER_VALUE);

    ctx.logger.info('Managed attachment operation completed', {
      action,
      managedId: newManagedId || managedId,
      eventId,
      calendarId
    });
  }

  //
  // RFC 8607: Retrieve a managed attachment by managed-id.
  // The client sends GET to the event URL with ?managed-id=XXX.
  // We extract the base64-encoded attachment from the ICS and return it.
  //
  async handleAttachmentGet(ctx) {
    //
    // 1. Authenticate
    //
    const credentials = basicAuth(ctx.req);
    if (!credentials) throw Boom.unauthorized('Authentication required');
    await setupAuthSession.call(this, ctx, credentials.name, credentials.pass);
    ctx.state.user.principalId = ctx.state.user.username;
    ctx.state.user.principalName = ctx.state.user.username;

    //
    // 2. Parse URL
    //
    const urlPath = ctx.path.replace(/^\/dav\//, '');
    const parts = urlPath.split('/');
    if (parts.length < 3) {
      throw Boom.badRequest('Invalid CalDAV resource URL');
    }

    const principalId = decodeURIComponent(parts[0]);
    const calendarId = decodeURIComponent(parts[1]);
    const eventId = decodeURIComponent(parts.slice(2).join('/'));
    const managedId = ctx.query['managed-id'];

    //
    // 3. Find the calendar and event
    //
    const calendar = await this.getCalendar(ctx, {
      calendarId,
      principalId,
      user: ctx.state.user
    });

    if (!calendar) {
      throw Boom.notFound('Calendar not found');
    }

    const eventIdVariants = getEventIdVariants(eventId);
    let event = null;
    for (const variant of eventIdVariants) {
      event = await CalendarEvents.findOne(this, ctx.state.session, {
        eventId: variant,
        calendar: calendar._id
      });
      if (event) break;
    }

    if (!event) {
      throw Boom.notFound('Calendar event not found');
    }

    //
    // 4. Parse ICS and find the attachment
    //
    const parsed = ICAL.parse(event.ical);
    const comp = new ICAL.Component(parsed);
    const vevent =
      comp.getFirstSubcomponent('vevent') || comp.getFirstSubcomponent('vtodo');
    if (!vevent) {
      throw Boom.notFound('No VEVENT or VTODO in calendar object');
    }

    const attachProps = vevent.getAllProperties('attach');
    const target = attachProps.find(
      (p) => p.getParameter('managed-id') === managedId
    );
    if (!target) {
      throw Boom.notFound(
        `Attachment with managed-id "${managedId}" not found`
      );
    }

    //
    // 5. Decode and return the attachment
    //
    const base64Value = target.getFirstValue();
    // ical.js returns a Binary object for VALUE=BINARY; extract the raw string
    const base64Str =
      typeof base64Value === 'object' && base64Value.value
        ? base64Value.value
        : String(base64Value);
    const binaryData = Buffer.from(base64Str, 'base64');
    const contentType =
      target.getParameter('fmttype') || 'application/octet-stream';
    const filename = target.getParameter('filename') || 'attachment';

    ctx.status = 200;
    // (sets a type by the name of the file, so before Content-Type)
    ctx.attachment(filename);
    ctx.set('Content-Type', contentType);
    ctx.set('Content-Length', String(binaryData.length));
    ctx.body = binaryData;
  }

  // we need to return UUID of a calendar here
  getCalendarId(ctx, calendar) {
    return uuid.validate(calendar.calendarId)
      ? calendar.calendarId
      : calendar._id.toString(); // getUuid(...)
  }

  getETag(ctx, event) {
    return etag(event.updated_at.toISOString());
  }

  /**
   * Wait for any in-flight processCalendarInvites to complete.
   * Used by tests to avoid race conditions with the fire-and-forget
   * invite processing triggered by authenticate().
   *
   * @param {string} aliasId - The alias ID to wait for
   * @returns {Promise<void>}
   */
  static async waitForInflightInvites(aliasId) {
    const promise = _inviteProcessingInflight.get(aliasId);
    if (promise) {
      try {
        await promise;
      } catch {
        // Ignore errors - we just need to wait for completion
      }
    }
  }
}

module.exports = CalDAV;
module.exports.getComponentType = getComponentType;
