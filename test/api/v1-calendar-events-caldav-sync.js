/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

/**
 * Regression test: events created via the v1 REST API must be visible to a
 * subsequent CalDAV sync (REPORT / PROPFIND / GET) issued by clients such as
 * the iOS Calendar app.  The two write paths (REST API and CalDAV PUT) target
 * the same per-alias SQLite database via the same `wsp` socket; this test
 * pins that contract so future refactors cannot regress it silently.
 *
 * The reported symptom was: events created via the website / REST API never
 * showed up in iOS Calendar even after pull-to-refresh.  The expected fix is
 * a no-op for clients already working correctly, but this regression test
 * proves end-to-end visibility for the next iOS-shaped client.
 */

const { Buffer } = require('node:buffer');
const { randomUUID } = require('node:crypto');

const Redis = require('ioredis-mock');
const dayjs = require('dayjs-with-plugins');
const ip = require('ip');
const ms = require('ms');
const pWaitFor = require('p-wait-for');
const request = require('supertest');
const sinon = require('sinon');
const test = require('ava');
const tsdav = require('tsdav');
const undici = require('undici');
const { listen } = require('async-listen');
const { simpleParser } = require('mailparser');

const utils = require('../utils');
const API = require('../../api-server');
const CalDAV = require('../../caldav-server');
const SQLite = require('../../sqlite-server');
const ApiWebSocketHandler = require('#helpers/api-websocket-handler');
const CalendarEvents = require('#models/calendar-events');
const Emails = require('#models/emails');
const Users = require('#models/users');
const apiConfig = require('#config/api');
const calDAVConfig = require('#config/caldav');
const config = require('#config');
const createTangerine = require('#helpers/create-tangerine');
const createWebSocketAsPromised = require('#helpers/create-websocket-as-promised');
const env = require('#config/env');
const logger = require('#helpers/logger');

const {
  getBasicAuthHeaders,
  createAccount,
  fetchCalendars,
  fetchCalendarObjects
} = tsdav;

let getPort;
import('get-port').then((obj) => {
  getPort = obj.default;
});

const IP_ADDRESS = ip.address();

function createAliasAuth(username, pass) {
  return `Basic ${Buffer.from(`${username}:${pass}`).toString('base64')}`;
}

function buildIcs({ uid, summary, organizer }) {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Forward Email//API->CalDAV Sync Test//EN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    'DTSTAMP:20260214T100000Z',
    'DTSTART:20260601T100000Z',
    'DTEND:20260601T110000Z',
    `SUMMARY:${summary}`,
    'SEQUENCE:0',
    `ORGANIZER:mailto:${organizer}`,
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
}

test.before(utils.setupMongoose);

test.before(async (t) => {
  if (!getPort) await pWaitFor(() => Boolean(getPort), { timeout: ms('30s') });

  // Shared infra: redis, sqlite-server (via wsp), api-server, caldav-server.
  const keyPrefix = randomUUID();
  const client = new Redis({ keyPrefix });
  const subscriber = new Redis({ keyPrefix });
  client.setMaxListeners(0);
  subscriber.setMaxListeners(0);
  subscriber.channels.setMaxListeners(0);
  t.context.client = client;
  t.context.subscriber = subscriber;

  const sqlitePort = await getPort();
  const sqlite = new SQLite({ client, subscriber });
  await sqlite.listen(sqlitePort);
  t.context.sqlite = sqlite;

  const wsp = createWebSocketAsPromised({ port: sqlitePort });
  t.context.wsp = wsp;

  // API server (HTTP)
  const api = new API(
    {
      ...apiConfig,
      client,
      wsp,
      resolver: sqlite.resolver
    },
    Users
  );
  const apiPort = await getPort();
  t.context.apiURL = await listen(api.server, {
    host: '127.0.0.1',
    port: apiPort
  });
  t.context.apiURL = t.context.apiURL.toString().slice(0, -1);
  t.context.api = request.agent(api.server);
  t.context._api = api;
  t.context.wsHandler = new ApiWebSocketHandler({ server: api.server, client });

  // CalDAV server (HTTP)
  const calDAVPort = await getPort();
  const calDAV = new CalDAV(
    { ...calDAVConfig, wsp, port: calDAVPort, client },
    Users
  );
  calDAV.app.server = calDAV.server;
  await calDAV.listen();
  t.context.calDAV = calDAV;
  t.context.calDAVURL = `http://${IP_ADDRESS}:${calDAVPort}/`;

  // Alias setup (paid plan + DKIM/SPF spoof so create flows succeed).
  utils.setupFactories(t);
  t.context.resolver = sqlite.resolver;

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
  t.context.user = user;

  const resolver = createTangerine(client, logger);
  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: user._id, group: 'admin' }],
      plan: user.plan,
      resolver,
      has_smtp: true,
      ignore_mx_check: true
    })
    .create();
  t.context.domain = domain;

  const alias = await t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email],
      has_imap: true
    })
    .create();
  const pass = await alias.createToken();
  await alias.save();
  t.context.alias = alias;
  t.context.pass = pass;
  t.context.username = `${alias.name}@${domain.name}`;

  // DNS spoofing so paid-plan checks succeed
  const map = new Map();
  map.set(
    `txt:${domain.name}`,
    resolver.spoofPacket(
      domain.name,
      'TXT',
      [`${config.paidPrefix}${domain.verification_record}`],
      true,
      ms('5m')
    )
  );
  map.set(
    `txt:${env.WEB_HOST}`,
    resolver.spoofPacket(
      env.WEB_HOST,
      'TXT',
      [`v=spf1 ip4:${IP_ADDRESS} -all`],
      true,
      ms('5m')
    )
  );
  await resolver.options.cache.mset(map);
  await t.context.resolver.options.cache.mset(map);
});

test.after.always(utils.teardownMongoose);
test.after.always(async (t) => {
  const closeServerWithTimeout = (server, timeout = 3000) =>
    new Promise((resolve) => {
      if (!server) {
        resolve();
        return;
      }

      const timer = setTimeout(resolve, timeout);
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });

  if (t.context.calDAV) await closeServerWithTimeout(t.context.calDAV.server);
  if (t.context._api) await closeServerWithTimeout(t.context._api.server);
  if (t.context.wsp) {
    try {
      await t.context.wsp.close();
    } catch {}
  }

  if (t.context.sqlite) {
    try {
      await t.context.sqlite.close();
    } catch {}
  }

  if (t.context.client) t.context.client.disconnect();
  if (t.context.subscriber) t.context.subscriber.disconnect();
});

test.serial(
  'event created via v1 API is returned by CalDAV fetchCalendarObjects (iOS read path)',
  async (t) => {
    const { api, username, pass } = t.context;
    const auth = createAliasAuth(username, pass);

    // 1) Create a calendar via the API
    const calendarRes = await api
      .post('/v1/calendars')
      .set('Authorization', auth)
      .send({ name: 'Test Calendar', description: 'API->CalDAV sync test' });
    t.is(calendarRes.status, 200);
    const calendarId = calendarRes.body.id;

    // 2) Create the event via the API
    const uid = `api-caldav-sync-${Date.now()}@example.com`;
    const ical = buildIcs({
      uid,
      summary: 'API->CalDAV Sync Regression',
      organizer: username
    });
    const createRes = await api
      .post('/v1/calendar-events')
      .set('Authorization', auth)
      .send({ calendar_id: calendarId, event_id: uid, ical });
    t.is(createRes.status, 200);
    t.is(createRes.body.object, 'calendar_event');

    // 3) Discover and fetch via CalDAV (the same path iOS uses)
    const headers = getBasicAuthHeaders({ username, password: pass });
    const account = await createAccount({
      account: { serverUrl: t.context.calDAVURL, accountType: 'caldav' },
      headers
    });
    const calendars = await fetchCalendars({ account, headers });
    // find the calendar we just created (by displayname or by calendarId path)
    const cal = calendars.find(
      (c) => c.url.includes(calendarId) || c.displayName === 'Test Calendar'
    );
    t.truthy(cal, 'CalDAV must list the API-created calendar');

    const objects = await fetchCalendarObjects({ calendar: cal, headers });
    const found = objects.find(
      (o) => (o.url && o.url.includes(uid)) || (o.data && o.data.includes(uid))
    );

    t.truthy(
      found,
      'CalDAV fetchCalendarObjects MUST return the event created via the v1 API'
    );
    if (found) {
      t.true(
        found.data.includes('API->CalDAV Sync Regression'),
        'returned ICS must contain the original SUMMARY'
      );
    }
  }
);

//
// Regression test: simulate the iOS sync-collection sequence that follows
// an APNs push.  iOS receives a Calendar background push (apns-push-type:
// background, content-available: 1, key=<calendar-uuid>) after webmail/
// API event creation, then immediately issues:
//
//   REPORT /dav/<user>/<calendarId>/  (Depth: 1)
//   <D:sync-collection xmlns:D="DAV:">
//     <D:sync-token>https://forwardemail.net/ns/sync-token/N</D:sync-token>
//     <D:sync-level>1</D:sync-level>
//     <D:prop><D:getetag/></D:prop>
//   </D:sync-collection>
//
// The server MUST return a 207 multistatus that:
//   1. Includes the API-created event's <D:href> in the response set
//   2. Carries a NEW <D:sync-token> strictly greater than the client's
//      previous token (so iOS knows further state was committed)
//
// Without (1) iOS would never fetch the new VEVENT.  Without (2) iOS
// would not advance its local sync cursor and the event would be
// re-discovered on every sync forever.  Both invariants are required
// for "create event in webmail -> appears on iOS Calendar" to work.
//
test.serial(
  'event created via v1 API surfaces in iOS sync-collection REPORT with bumped sync-token',
  async (t) => {
    const { api, calDAVURL, username, pass } = t.context;
    const auth = createAliasAuth(username, pass);
    const headers = getBasicAuthHeaders({ username, password: pass });

    // 1) Create a fresh calendar via the API
    const calendarRes = await api
      .post('/v1/calendars')
      .set('Authorization', auth)
      .send({ name: 'Sync Cal', description: 'sync-collection test' });
    t.is(calendarRes.status, 200);
    const calendarId = calendarRes.body.id;
    // 2) Discover the calendar via CalDAV PROPFIND and capture the
    //    initial sync-token (the "previous" token iOS would have cached)
    const account = await createAccount({
      account: { serverUrl: calDAVURL, accountType: 'caldav' },
      headers
    });
    const calendars = await fetchCalendars({ account, headers });
    const cal = calendars.find(
      (c) => c.url.includes(calendarId) || c.displayName === 'Sync Cal'
    );
    t.truthy(cal, 'CalDAV must list the API-created calendar');
    const initialSyncToken = cal.syncToken || cal.ctag || '';
    t.true(
      typeof initialSyncToken === 'string' && initialSyncToken.length > 0,
      'CalDAV PROPFIND must expose an initial sync-token'
    );

    // 3) Create an event via the API (the webmail write path)
    const uid = `ios-sync-${Date.now()}@example.com`;
    const ical = buildIcs({
      uid,
      summary: 'iOS Sync Push Regression',
      organizer: username
    });
    const createRes = await api
      .post('/v1/calendar-events')
      .set('Authorization', auth)
      .send({ calendar_id: calendarId, event_id: uid, ical });
    t.is(createRes.status, 200);

    // 4) Issue the same sync-collection REPORT that iOS would issue
    //    on push receipt, carrying the previously-cached sync-token.
    const calendarUrl = cal.url; // e.g. /dav/<user>/<calendarId>/
    const syncReportBody = [
      '<?xml version="1.0" encoding="utf-8" ?>',
      '<D:sync-collection xmlns:D="DAV:">',
      `  <D:sync-token>${initialSyncToken}</D:sync-token>`,
      '  <D:sync-level>1</D:sync-level>',
      '  <D:prop><D:getetag/></D:prop>',
      '</D:sync-collection>'
    ].join('\n');

    const reportRes = await new Promise((resolve, reject) => {
      const url = new URL(calendarUrl, calDAVURL);
      const http = require('node:http');
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'REPORT',
          headers: {
            ...headers,
            'Content-Type': 'application/xml; charset=utf-8',
            Depth: '1',
            'Content-Length': Buffer.byteLength(syncReportBody)
          }
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              body: Buffer.concat(chunks).toString('utf8')
            })
          );
        }
      );
      req.on('error', reject);
      req.write(syncReportBody);
      req.end();
    });

    t.is(
      reportRes.status,
      207,
      'sync-collection REPORT must return 207 Multi-Status'
    );

    // Invariant 1: the API-created event MUST appear in the response set
    t.true(
      reportRes.body.includes(uid + '.ics') ||
        reportRes.body.includes(encodeURIComponent(uid)),
      'sync-collection multistatus must include the API-created event href'
    );

    // Invariant 2: the response MUST carry a sync-token strictly greater
    //              than the client's previous token (so iOS advances)
    const tokenMatch = reportRes.body.match(
      /<(?:d:)?sync-token>([^<]+)<\/(?:d:)?sync-token>/i
    );
    t.truthy(tokenMatch, 'response must include <D:sync-token>');
    const newSyncToken = tokenMatch[1].trim();
    t.not(
      newSyncToken,
      initialSyncToken,
      'sync-collection must return a new sync-token after API write'
    );
  }
);

test.serial(
  'calendar events API rejects SQL-expression sort fields',
  async (t) => {
    const { api, username, pass } = t.context;
    const auth = createAliasAuth(username, pass);

    const response = await api
      .get('/v1/calendar-events')
      .set('Authorization', auth)
      .query({ sort: 'created_at,random()' });

    t.is(response.status, 400);
    t.regex(response.body.message, /invalid calendar event sort field/i);
  }
);

/* eslint-disable unicorn/no-await-expression-member */

//
// Helpers of the tests below: requests over the API and over CalDAV as one user
//
function getClients(t) {
  const { api, username, pass, calDAVURL } = t.context;
  const auth = createAliasAuth(username, pass);
  const home = `${calDAVURL}dav/${encodeURIComponent(username)}/`;

  const dav = async (method, url, body, headers = {}) => {
    const res = await undici.fetch(new URL(url, home), {
      method,
      headers: { Authorization: auth, ...headers },
      body
    });
    return { status: res.status, text: await res.text() };
  };

  const report = (calendarId, body) =>
    dav('REPORT', `${calendarId}/`, body, {
      'Content-Type': 'application/xml; charset=utf-8',
      Depth: '1'
    });

  return {
    async v1(method, path, data) {
      const res = await api[method](path).set('Authorization', auth).send(data);
      return res;
    },
    async createCalendar(name) {
      const res = await api
        .post('/v1/calendars')
        .set('Authorization', auth)
        .send({ name });
      return res.body.id;
    },
    dav,
    put: (url, lines) =>
      dav('PUT', url, toCalendar(lines), {
        'Content-Type': 'text/calendar; charset=utf-8'
      }),
    async sync(calendarId, token = '') {
      const { status, text } = await report(
        calendarId,
        `<D:sync-collection xmlns:D="DAV:"><D:sync-token>${token}</D:sync-token><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`
      );
      return {
        status,
        token: text.match(/sync-token>([^<]+)</i)[1].trim(),
        // href -> whether it is there, or reported as deleted
        hrefs: Object.fromEntries(
          text
            .split(/<(?:\w+:)?response>/i)
            .slice(1)
            .map((part) => [
              part.match(/href>([^<]+)</i)[1],
              !/<\/(?:\w+:)?href>\s*<(?:\w+:)?status>[^<]*404/i.test(part)
            ])
        )
      };
    },
    // the UIDs of what is in a range of time
    async query(calendarId, start, end, component = 'VEVENT') {
      const { text } = await report(
        calendarId,
        `<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><D:getetag/><C:calendar-data/></D:prop><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="${component}"><C:time-range start="${start}" end="${end}"/></C:comp-filter></C:comp-filter></C:filter></C:calendar-query>`
      );
      return [
        ...new Set([...text.matchAll(/^UID:([\w-]+)\s*$/gm)].map((m) => m[1]))
      ]
        .filter((uid) => uid !== calendarId)
        .sort();
    },
    multiget: (calendarId, href) =>
      report(
        calendarId,
        `<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><D:getetag/><C:calendar-data/></D:prop><D:href>${href}</D:href></C:calendar-multiget>`
      )
  };
}

function toCalendar(lines) {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Example//EN',
    ...lines,
    'END:VCALENDAR'
  ].join('\r\n');
}

function toComponent(uid, lines, name = 'VEVENT') {
  return [
    `BEGIN:${name}`,
    `UID:${uid}`,
    'DTSTAMP:20260101T000000Z',
    `SUMMARY:${uid}`,
    ...lines,
    `END:${name}`
  ];
}

const AN_HOUR = ['DTSTART:20260601T100000Z', 'DTEND:20260601T110000Z'];

test.serial(
  'one event id in two calendars is an event of each of them',
  async (t) => {
    const { v1, createCalendar } = getClients(t);
    const a = await createCalendar('Same id A');
    const b = await createCalendar('Same id B');
    const ical = toCalendar(toComponent('same-id', AN_HOUR));
    for (const calendar_id of [a, b]) {
      const res = await v1('post', '/v1/calendar-events', {
        calendar_id,
        event_id: 'same-id',
        ical
      });
      t.is(res.status, 200);
    }

    const count = async (id) =>
      (await v1('get', `/v1/calendar-events?calendar_id=${id}`)).body.length;

    let res = await v1('get', '/v1/calendar-events/same-id');
    t.is(res.body.calendar_id, b);
    res = await v1('get', `/v1/calendar-events/same-id?calendar_id=${a}`);
    t.is(res.body.calendar_id, a);
    t.is(await count(a), 1);
    t.is(await count(b), 1);

    // (the list of every calendar has an id once, as webmail and the apps tell
    // its events apart by id: the one that a request without a calendar means)
    const listAll = async (query = '') => {
      const res = await v1('get', `/v1/calendar-events?limit=50${query}`);
      return res.body
        .filter((event) => event.id === 'same-id')
        .map((event) => event.calendar_id);
    };

    t.deepEqual(await listAll(), [b]);

    // (the event of the calendar that the update names)
    res = await v1('put', '/v1/calendar-events/same-id', {
      calendar_id: a,
      ical: ical.replace('SUMMARY:same-id', 'SUMMARY:Changed')
    });
    t.is(res.body.summary, 'Changed');
    res = await v1('get', `/v1/calendar-events/same-id?calendar_id=${b}`);
    t.is(res.body.summary, 'same-id');

    // (sent in the body, as webmail does)
    res = await v1('delete', '/v1/calendar-events/same-id', { calendar_id: b });
    t.is(res.status, 200);
    t.is(res.body.calendar_id, b);
    t.is(await count(a), 1);
    t.is(await count(b), 0);
    // (and not the deleted one, which was updated last)
    t.deepEqual(await listAll('&include_deleted=true'), [a]);

    res = await v1('delete', `/v1/calendar-events/same-id?calendar_id=${b}`);
    t.is(res.status, 404);
    res = await v1('delete', '/v1/calendar-events/same-id');
    t.is(res.body.calendar_id, a);
    t.is(await count(a), 0);
  }
);

test.serial(
  'an event is deleted also when the body names a calendar it is not in',
  async (t) => {
    const { v1, createCalendar } = getClients(t);
    const a = await createCalendar('Delete A');
    const b = await createCalendar('Delete B');
    const ical = toCalendar(toComponent('delete-id', AN_HOUR));
    const path = '/v1/calendar-events/delete-id';

    // (the calendar picked in the form of the event, and one that is gone)
    for (const calendar_id of [b, 'missing']) {
      let res = await v1('post', '/v1/calendar-events', {
        calendar_id: a,
        event_id: 'delete-id',
        ical
      });
      t.is(res.status, 200);

      // (the query is strict)
      res = await v1('delete', `${path}?calendar_id=${calendar_id}`);
      t.is(res.status, calendar_id === b ? 404 : 400);

      res = await v1('delete', path, { calendar_id });
      t.is(res.status, 200);
      t.is(res.body.calendar_id, a);
      t.is((await v1('get', path)).status, 404);
      t.is((await v1('delete', path, { calendar_id })).status, 404);
    }
  }
);

test.serial(
  'an update over the API is of the event and not of its deleted copy',
  async (t) => {
    const { v1, dav, put, createCalendar } = getClients(t);
    const a = await createCalendar('Moved from');
    const b = await createCalendar('Moved to');
    const event = toComponent('dav-move', AN_HOUR);

    // (how a CalDAV client moves an event)
    t.is((await put(`${a}/dav-move`, event)).status, 201);
    t.is((await put(`${b}/dav-move`, event)).status, 201);
    t.is((await dav('DELETE', `${a}/dav-move`)).status, 204);

    const res = await v1('put', '/v1/calendar-events/dav-move', {
      ical: toCalendar(event)
    });
    t.is(res.status, 200);
    t.is(res.body.calendar_id, b);
    const list = await v1('get', `/v1/calendar-events?calendar_id=${a}`);
    t.is(list.body.length, 0);
  }
);

test.serial(
  'an event moved over the API leaves its calendar for CalDAV clients',
  async (t) => {
    const { v1, dav, put, sync, createCalendar } = getClients(t);
    const a = await createCalendar('API move A');
    const b = await createCalendar('API move B');
    t.is(
      (await put(`${a}/api-move.ics`, toComponent('api-move', AN_HOUR))).status,
      201
    );
    let from = await sync(a);
    let to = await sync(b);
    t.is(Object.keys(from.hrefs).length, 1);

    const [{ id }] = (await v1('get', `/v1/calendar-events?calendar_id=${a}`))
      .body;

    // there, and back again
    for (const [source, target] of [
      [a, b],
      [b, a]
    ]) {
      const res = await v1('put', `/v1/calendar-events/${id}`, {
        calendar_id: target
      });
      t.is(res.status, 200);
      t.is(res.body.calendar_id, target);

      const left = await sync(source, from.token);
      const [oldHref] = Object.keys(left.hrefs);
      t.true(oldHref.includes(source));
      t.deepEqual(left.hrefs, { [oldHref]: false });

      const joined = await sync(target, to.token);
      const [href] = Object.keys(joined.hrefs);
      t.true(href.includes(target));
      t.deepEqual(joined.hrefs, { [href]: true });
      const got = await dav('GET', href);
      t.is(got.status, 200);
      t.true(got.text.includes('UID:api-move'));

      [from, to] = [joined, left];
    }
  }
);

test.serial(
  'the backup of a deleted calendar is without the events deleted before',
  async (t) => {
    const { v1, dav, put, createCalendar } = getClients(t);
    for (const name of ['Backup by API', 'Backup by CalDAV']) {
      const id = await createCalendar(name);
      await put(`${id}/kept.ics`, toComponent('kept', AN_HOUR));
      await put(`${id}/gone.ics`, toComponent('gone', AN_HOUR));
      t.is((await dav('DELETE', `${id}/gone.ics`)).status, 204);

      if (name.endsWith('API'))
        t.is((await v1('delete', `/v1/calendars/${id}`)).status, 200);
      else t.is((await dav('DELETE', `${id}/`)).status, 204);

      const email = await Emails.findOne({
        alias: t.context.alias._id,
        subject: { $regex: name }
      })
        .lean()
        .exec();
      t.regex(email.subject, /\b1\b/);
      const { attachments } = await simpleParser(
        await Emails.getMessage(email.message)
      );
      const ics = attachments.map((a) => a.content.toString()).join('\n');
      t.true(ics.includes('UID:kept'));
      t.false(ics.includes('UID:gone'));
    }
  }
);

test.serial('a query by time finds what is in the range', async (t) => {
  const { v1, put, query, createCalendar } = getClients(t);
  const id = await createCalendar('By time');
  const events = {
    'all-day': ['DTSTART;VALUE=DATE:20260110'],
    duration: ['DTSTART:20260110T100000Z', 'DURATION:PT4H'],
    'no-duration': ['DTSTART:20260110T100000Z', 'DURATION:invalid'],
    // (Friday 22:00 to Saturday 02:00)
    weekly: [
      'DTSTART:20260102T220000Z',
      'DTEND:20260103T020000Z',
      'RRULE:FREQ=WEEKLY'
    ],
    // (Friday 22:00 to midnight)
    'weekly-before': [
      'DTSTART:20260102T220000Z',
      'DURATION:PT2H',
      'RRULE:FREQ=WEEKLY'
    ]
  };
  for (const [uid, lines] of Object.entries(events))
    t.is((await put(`${id}/${uid}.ics`, toComponent(uid, lines))).status, 201);

  const byAPI = async (start, end) =>
    (
      await v1(
        'get',
        `/v1/calendar-events?calendar_id=${id}&start_date=${start}&end_date=${end}`
      )
    ).body
      .map((event) => event.id.replace('.ics', ''))
      .sort();

  // Saturday
  let expected = ['all-day', 'duration', 'no-duration', 'weekly'];
  t.deepEqual(
    await query(id, '20260110T000000Z', '20260111T000000Z'),
    expected
  );
  t.deepEqual(
    await byAPI('2026-01-10T00:00:00Z', '2026-01-11T00:00:00Z'),
    expected
  );

  // Saturday from 13:00 to 14:00
  expected = ['all-day', 'duration'];
  t.deepEqual(
    await query(id, '20260110T130000Z', '20260110T140000Z'),
    expected
  );
  t.deepEqual(
    await byAPI('2026-01-10T13:00:00Z', '2026-01-10T14:00:00Z'),
    expected
  );

  // Monday
  t.deepEqual(await query(id, '20260112T000000Z', '20260113T000000Z'), []);
});

test.serial('a task is not found by the date it had before', async (t) => {
  const { put, query, createCalendar } = getClients(t);
  const id = await createCalendar('Tasks by time');
  const url = `${id}/task.ics`;
  const range = ['20260101T000000Z', '20260201T000000Z', 'VTODO'];

  await put(
    url,
    toComponent(
      'task',
      ['DTSTART:20200101T100000Z', 'DUE:20200101T110000Z'],
      'VTODO'
    )
  );
  t.deepEqual(await query(id, ...range), []);

  t.is((await put(url, toComponent('task', [], 'VTODO'))).status, 204);
  t.deepEqual(await query(id, ...range), ['task']);
});

test.serial('a calendar can be published again as a whole', async (t) => {
  const { dav, put, createCalendar } = getClients(t);
  const id = await createCalendar('Published');
  const daily = [
    ...toComponent('daily', [...AN_HOUR, 'RRULE:FREQ=DAILY;COUNT=5']),
    ...toComponent('daily', [
      'RECURRENCE-ID:20260602T100000Z',
      'DTSTART:20260602T140000Z',
      'DTEND:20260602T150000Z'
    ])
  ];
  t.is((await put(`${id}/`, daily)).status, 201);
  t.is(
    (await put(`${id}/`, [...daily, ...toComponent('added', AN_HOUR)])).status,
    201
  );

  t.is((await dav('GET', `${id}/added.ics`)).status, 200);
  const { text } = await dav('GET', `${id}/daily.ics`);
  t.is(text.match(/BEGIN:VEVENT/g).length, 2);
  t.true(text.includes('RRULE:FREQ=DAILY;COUNT=5'));
  t.true(text.includes('RECURRENCE-ID:20260602T100000Z'));
});

test.serial(
  'calendar-multiget finds an event by the href it was given',
  async (t) => {
    const { put, sync, multiget, createCalendar } = getClients(t);
    const id = await createCalendar('Encoded names');
    t.is(
      (await put(`${id}/a%3Ab%20c.ics`, toComponent('encoded', AN_HOUR)))
        .status,
      201
    );
    const [href] = Object.keys((await sync(id)).hrefs);
    t.true(href.endsWith('a%3Ab%20c.ics'));
    const { text } = await multiget(id, href);
    t.true(text.includes('UID:encoded'));
  }
);

test.serial('an event deleted twice is cancelled once', async (t) => {
  const { dav, put, createCalendar } = getClients(t);
  const id = await createCalendar('Deleted twice');
  const url = `${id}/cancelled-once.ics`;
  await put(
    url,
    toComponent('cancelled-once', [
      ...AN_HOUR,
      `ORGANIZER:mailto:${t.context.username}`,
      'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:attendee@example.com'
    ])
  );

  // (the invitation, and what each DELETE sends)
  const send = sinon.spy(t.context.calDAV, 'sendEmailWithICS');
  t.teardown(() => send.restore());
  const count = () =>
    send.getCalls().filter((c) => c.args[3] === 'CANCEL').length;

  t.is((await dav('DELETE', url)).status, 204);
  await pWaitFor(() => count() === 1, { timeout: ms('10s') });
  t.is((await dav('DELETE', url)).status, 204);
  await new Promise((resolve) => {
    setTimeout(resolve, 500);
  });
  t.is(count(), 1);
});

test.serial(
  'of two events written at once, a sync between them misses none',
  async (t) => {
    const { put, sync, createCalendar } = getClients(t);
    const id = await createCalendar('At once');

    // both have read the calendar before either is stored, and the second is
    // stored after the sync
    const create = CalendarEvents.create.bind(CalendarEvents);
    let release;
    const synced = new Promise((resolve) => {
      release = resolve;
    });
    let arrived = 0;
    const stub = sinon.stub(CalendarEvents, 'create');
    stub.callsFake(async (doc) => {
      arrived++;
      await pWaitFor(() => arrived === 2, { timeout: ms('30s') });
      if (doc.eventId.startsWith('second')) await synced;
      return create(doc);
    });
    t.teardown(() => stub.restore());

    const first = put(`${id}/first.ics`, toComponent('first', AN_HOUR));
    const second = put(`${id}/second.ics`, toComponent('second', AN_HOUR));
    t.is((await first).status, 201);
    const { token, hrefs } = await sync(id);
    t.is(Object.keys(hrefs).length, 1);
    release();
    t.is((await second).status, 201);

    const next = await sync(id, token);
    t.not(next.token, token);
    t.true(Object.keys(next.hrefs).some((href) => href.endsWith('second.ics')));
  }
);

/* eslint-enable unicorn/no-await-expression-member */
