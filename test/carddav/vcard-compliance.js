/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

/**
 * Tests for vCard RFC 2426 compliance and CardDAV XML namespace correctness.
 *
 * Verifies that:
 * 1. API-created contacts generate RFC 2426-compliant vCard 3.0 with
 *    the REQUIRED N (structured name), PRODID, and REV properties.
 * 2. The cs:getctag property uses the correct CalendarServer namespace
 *    in CardDAV XML responses.
 *
 * @see https://tools.ietf.org/html/rfc2426 (vCard 3.0)
 * @see http://calendarserver.org/ns/ (CTag namespace)
 */

const { Buffer } = require('node:buffer');

const dayjs = require('dayjs-with-plugins');
const ms = require('ms');
const test = require('ava');

const utils = require('../utils');
const config = require('#config');
const xmlHelpers = require('#helpers/carddav-xml');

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
async function createTestAlias(t) {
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
      has_imap: true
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

// ─── vCard N Property Tests ──────────────────────────────────────────────────

test('API-created contact vCard includes N property (two-part name)', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .post('/v1/contacts')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      full_name: 'John Doe',
      emails: [{ value: 'john@example.com', type: 'INTERNET' }]
    });

  t.is(res.status, 200);
  t.truthy(res.body.content);

  // Check N property is present and correctly structured
  const { content } = res.body;
  t.true(content.includes('N:'), 'vCard must include N property');
  t.true(content.includes('N:Doe;John;;;'), 'N should be Last;First;;;');
});

test('API-created contact vCard includes N property (three-part name)', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .post('/v1/contacts')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      full_name: 'John Michael Doe'
    });

  t.is(res.status, 200);

  const { content } = res.body;
  t.true(content.includes('N:Doe;John Michael;;;'));
});

test('API-created contact vCard includes N property (single name)', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .post('/v1/contacts')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      full_name: 'Madonna'
    });

  t.is(res.status, 200);

  const { content } = res.body;
  // Single name: no last name, first name only
  t.true(content.includes('N:;Madonna;;;'));
});

test('API-created contact vCard includes PRODID', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .post('/v1/contacts')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      full_name: 'Test User'
    });

  t.is(res.status, 200);
  t.true(res.body.content.includes('PRODID:-//Forward Email//EN'));
});

test('API-created contact vCard includes REV timestamp', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .post('/v1/contacts')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      full_name: 'Test User'
    });

  t.is(res.status, 200);

  // REV should be present and look like a timestamp (e.g., 20250615T120000Z)
  t.regex(res.body.content, /REV:\d{8}T\d{6}Z/);
});

test('API-created contact vCard is valid VERSION:3.0', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .post('/v1/contacts')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      full_name: 'Test User',
      emails: [{ value: 'test@example.com', type: 'INTERNET' }],
      phone_numbers: [{ value: '+1234567890', type: 'CELL' }]
    });

  t.is(res.status, 200);

  const { content } = res.body;
  t.true(content.includes('BEGIN:VCARD'));
  t.true(content.includes('VERSION:3.0'));
  t.true(content.includes('END:VCARD'));
  t.true(content.includes('FN:Test User'));
  t.true(content.includes('N:User;Test;;;'));
  t.true(content.includes('EMAIL;TYPE=INTERNET:test@example.com'));
  t.true(content.includes('TEL;TYPE=CELL:+1234567890'));
});

test('API update of a contact with a long line without a colon is quick', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);
  const line = 'a'.repeat(50_000);

  const res = await api
    .post('/v1/contacts')
    .set('Authorization', auth)
    .send({
      content: [
        'BEGIN:VCARD',
        'VERSION:3.0',
        'item1.FN;CHARSET=UTF-8:Before',
        line,
        'END:VCARD'
      ].join('\r\n')
    });
  t.is(res.status, 200);

  const started = Date.now();
  const updated = await api
    .put(`/v1/contacts/${res.body.id}`)
    .set('Authorization', auth)
    .send({ full_name: 'After' });
  t.is(updated.status, 200);
  t.true(Date.now() - started < 4000);
  t.true(updated.body.content.includes('FN:After'));
  t.false(updated.body.content.includes('Before'));
  t.true(updated.body.content.includes(line));
});

test('API contact list preserves every CardDAV EMAIL value for webmail autocomplete', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);
  const emails = [
    { value: 'primary@multi-email.example.test', type: 'INTERNET' },
    { value: 'work@multi-email.example.test', type: 'WORK' },
    { value: 'home@multi-email.example.test', type: 'HOME' }
  ];

  const createRes = await api
    .post('/v1/contacts')
    .set('Authorization', auth)
    .send({
      full_name: 'Multi Email Test Contact',
      emails
    });

  t.is(createRes.status, 200);
  t.deepEqual(
    createRes.body.emails.map((e) => ({ value: e.value, type: e.type })),
    emails
  );
  for (const { value } of emails) {
    t.true(
      createRes.body.content.includes(`:${value}`),
      `vCard must retain ${value}`
    );
  }

  // This is the exact API path consumed by webmail's Contacts page and
  // recipient autocomplete cache. Regression coverage prevents a CardDAV
  // parser/index change from silently reducing a multi-address contact to one.
  const listRes = await api.get('/v1/contacts').set('Authorization', auth);
  t.is(listRes.status, 200);
  const contact = listRes.body.find((item) => item.id === createRes.body.id);
  t.truthy(contact);
  t.deepEqual(
    contact.emails.map((e) => ({ value: e.value, type: e.type })),
    emails
  );
});

test('API indexes every grouped vCard EMAIL property for webmail autocomplete', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);
  const content = [
    'BEGIN:VCARD',
    'VERSION:3.0',
    'UID:grouped-email-example',
    'FN:Grouped Email Test Contact',
    'item1.EMAIL;TYPE=INTERNET:primary@grouped-email.example.test',
    'item2.EMAIL;TYPE=WORK:work@grouped-email.example.test',
    'item3.EMAIL;TYPE=HOME:home@grouped-email.example.test',
    'END:VCARD'
  ].join('\r\n');

  const createRes = await api
    .post('/v1/contacts')
    .set('Authorization', auth)
    .send({ content });

  t.is(createRes.status, 200);
  t.deepEqual(createRes.body.emails.map((email) => email.value).sort(), [
    'home@grouped-email.example.test',
    'primary@grouped-email.example.test',
    'work@grouped-email.example.test'
  ]);

  const listRes = await api.get('/v1/contacts').set('Authorization', auth);
  t.is(listRes.status, 200);
  const contact = listRes.body.find((item) => item.id === createRes.body.id);
  t.truthy(contact);
  t.deepEqual(contact.emails.map((email) => email.value).sort(), [
    'home@grouped-email.example.test',
    'primary@grouped-email.example.test',
    'work@grouped-email.example.test'
  ]);
});

test('API-updated contact vCard includes N property', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  // Create
  const createRes = await api
    .post('/v1/contacts')
    .set('Authorization', auth)
    .send({ full_name: 'Original Name' });
  t.is(createRes.status, 200);

  // Update with new name
  const updateRes = await api
    .put(`/v1/contacts/${createRes.body.id}`)
    .set('Authorization', auth)
    .send({ full_name: 'Updated Name' });
  t.is(updateRes.status, 200);

  const { content } = updateRes.body;
  t.true(content.includes('N:Name;Updated;;;'));
  t.true(content.includes('FN:Updated Name'));
  t.true(content.includes('PRODID:-//Forward Email//EN'));
  t.regex(content, /REV:\d{8}T\d{6}Z/);
});

test('API update of one field keeps the rest of the vCard', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);
  const other = [
    'ORG:Example\\, Inc',
    'item1.ADR;TYPE=HOME:;;1 Main St;Town;;12345;',
    'item1.X-ABLabel:Home',
    'BDAY:1990-01-02',
    'NOTE:A note that is long enough to be folded by a client at 75 octets\\, and',
    '  its second line',
    'PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoL',
    ' DhgQDg0NDh0VFhEYIxo='
  ];
  const content = [
    'BEGIN:VCARD',
    'VERSION:3.0',
    'UID:partial-update',
    'N:Smith;Jane;;Dr.;',
    'FN:Dr. Jane Smith',
    'item2.EMAIL;type=HOME;type=pref:jane@example.com',
    'EMAIL;TYPE=WORK:work@example.com',
    'TEL;TYPE=HOME:+1555',
    ...other,
    'END:VCARD'
  ].join('\r\n');

  const { body: contact } = await api
    .post('/v1/contacts')
    .set('Authorization', auth)
    .send({ content });
  const update = async (data) => {
    const res = await api
      .put(`/v1/contacts/${contact.id}`)
      .set('Authorization', auth)
      .send(data);
    t.is(res.status, 200);
    t.true(res.body.content.includes(other.join('\r\n')));
    t.true(res.body.content.endsWith('\r\nEND:VCARD'));
    return res.body;
  };

  // (an email kept in the list keeps its line, and an unchanged name its N)
  let res = await update({
    full_name: contact.full_name,
    emails: [contact.emails[0], { value: 'new@example.com' }]
  });
  t.true(res.content.includes('N:Smith;Jane;;Dr.;\r\n'));
  t.deepEqual(res.content.match(/^.*EMAIL.*$/gm), [
    'item2.EMAIL;type=HOME;type=pref:jane@example.com',
    'EMAIL;TYPE=INTERNET:new@example.com'
  ]);
  t.not(res.etag, contact.etag);

  res = await update({ full_name: 'Jane Doe' });
  t.is(res.full_name, 'Jane Doe');
  t.deepEqual(res.content.match(/^F?N:.*$/gm), [
    'FN:Jane Doe',
    'N:Doe;Jane;;;'
  ]);
  t.is(res.emails.length, 2);
  t.true(res.content.includes('TEL;TYPE=HOME:+1555'));

  // `phone_numbers` alone, and its alias `phones`
  res = await update({ phone_numbers: [{ value: '+1666' }] });
  t.deepEqual(res.content.match(/^TEL.*$/gm), ['TEL;TYPE=CELL:+1666']);
  res = await update({ phones: [{ value: '+1777', type: 'WORK' }] });
  t.is(res.phone_numbers[0].value, '+1777');
  t.deepEqual(res.content.match(/^TEL.*$/gm), ['TEL;TYPE=WORK:+1777']);
  res = await update({ phone_numbers: [] });
  t.notRegex(res.content, /^TEL/m);
});

test('API writes phones and addresses, and reads the fields of an updated vCard', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  let res = await api
    .post('/v1/contacts')
    .set('Authorization', auth)
    .send({
      full_name: 'Jane Smith',
      phones: [{ value: '+1555' }],
      addresses: [
        {
          street: '1 Main St; Apt 2',
          city: 'Town',
          postalCode: '12345',
          country: 'US',
          type: 'WORK'
        }
      ]
    });
  t.is(res.status, 200);
  t.is(res.body.phone_numbers[0].value, '+1555');
  t.true(res.body.content.includes('TEL;TYPE=CELL:+1555'));
  t.true(
    res.body.content.includes(
      'ADR;TYPE=WORK:;;1 Main St\\; Apt 2;Town;;12345;US\n'
    )
  );

  const { id } = res.body;
  const put = (data) =>
    api.put(`/v1/contacts/${id}`).set('Authorization', auth).send(data);

  res = await put({ addresses: [{ city: 'Village' }] });
  t.is(res.status, 200);
  t.deepEqual(res.body.content.match(/^ADR.*$/gm), [
    'ADR;TYPE=HOME:;;;Village;;;'
  ]);

  res = await put({ phone_numbers: [{ value: '' }] });
  t.is(res.status, 400);

  res = await put({
    content:
      'BEGIN:VCARD\nVERSION:3.0\nFN:Jane Doe\nEMAIL:doe@example.com\nEND:VCARD'
  });
  t.is(res.status, 200);
  t.is(res.body.full_name, 'Jane Doe');
  t.is(res.body.emails[0].value, 'doe@example.com');
  t.deepEqual(res.body.phone_numbers, []);
});

test('API indexes every phone and email of a vCard sent with only some of them', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);
  const data = {
    content:
      'BEGIN:VCARD\nVERSION:3.0\nFN:Jane Doe\nEMAIL:a@example.com\nEMAIL:b@example.com\nTEL:+1555\nTEL:+1666\nEND:VCARD',
    emails: [{ value: 'b@example.com', type: 'WORK' }],
    phone_numbers: [{ value: '+1555', type: 'HOME' }]
  };
  const phones = [
    { value: '+1555', type: 'HOME' },
    { value: '+1666', type: 'CELL' }
  ];
  const getItems = (list) => list.map(({ value, type }) => ({ value, type }));

  let res = await api
    .post('/v1/contacts')
    .set('Authorization', auth)
    .send(data);
  t.is(res.status, 200);
  t.deepEqual(getItems(res.body.phone_numbers), phones);

  res = await api
    .put(`/v1/contacts/${res.body.id}`)
    .set('Authorization', auth)
    .send(data);
  t.is(res.status, 200);
  t.deepEqual(getItems(res.body.phone_numbers), phones);
  t.deepEqual(getItems(res.body.emails), [
    { value: 'a@example.com', type: 'INTERNET' },
    { value: 'b@example.com', type: 'WORK' }
  ]);

  // (and one that is only in the body)
  res = await api
    .put(`/v1/contacts/${res.body.id}`)
    .set('Authorization', auth)
    .send({ ...data, emails: [{ value: 'new@example.com', type: 'HOME' }] });
  t.is(res.status, 200);
  t.true(res.body.emails.some(({ value }) => value === 'new@example.com'));
});

test('API-created contact with empty name still has N property', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);

  const res = await api
    .post('/v1/contacts')
    .set('Authorization', createAliasAuth(`${alias.name}@${domain.name}`, pass))
    .send({
      full_name: '',
      emails: [{ value: 'noname@example.com', type: 'INTERNET' }]
    });

  // Even with empty name, N should be present
  if (res.status === 200) {
    t.true(res.body.content.includes('N:'));
  } else {
    // If the API rejects empty name, that's also acceptable
    t.pass('API rejected empty name');
  }
});

// ─── cs:getctag Namespace Tests ──────────────────────────────────────────────

test('getAddressbookPropfindXML uses cs:getctag (CalendarServer namespace)', (t) => {
  const addressBook = {
    name: 'Default',
    description: 'Test address book',
    synctoken: '1234567890'
  };

  // getAddressbookPropfindXML is used for address book collection PROPFIND
  // The getctag case should use cs: prefix, not d: prefix
  const xml = xmlHelpers.getAddressbookPropfindXML(
    addressBook,
    ['getctag'],
    '/dav/user/addressbooks/default/'
  );

  // Should contain cs:getctag, not d:getctag
  t.true(xml.includes('cs:getctag'), 'XML should use cs:getctag namespace');
  t.false(xml.includes('d:getctag'), 'XML should NOT use d:getctag namespace');
  // Should contain the sync token value
  t.true(xml.includes('1234567890'));
});

test('getMultistatusXML declares CalendarServer namespace', (t) => {
  const responses = [
    {
      href: '/dav/user/addressbooks/default/',
      propstat: [
        {
          props: [{ name: 'cs:getctag', value: '1234567890' }],
          status: '200 OK'
        }
      ]
    }
  ];

  const xml = xmlHelpers.getMultistatusXML(responses);

  // Should declare the CalendarServer namespace
  t.true(xml.includes('xmlns:cs="http://calendarserver.org/ns/"'));
  t.true(xml.includes('<cs:getctag>1234567890</cs:getctag>'));
});

test('CardDAV responses do not double-escape special characters (Issue #573)', async (t) => {
  const { api } = t.context;
  const { alias, domain, pass } = await createTestAlias(t);
  const auth = createAliasAuth(`${alias.name}@${domain.name}`, pass);

  const vCardCustom = [
    'BEGIN:VCARD',
    'VERSION:3.0',
    'FN:A&B Services',
    'N:Services;A&B;;;',
    'item1.URL;type=pref:https://www.example.test/',
    'item1.X-ABLabel:_$!<HomePage>!$_',
    'END:VCARD'
  ].join('\r\n');

  const createRes = await api
    .post('/v1/contacts')
    .set('Authorization', auth)
    .send({ content: vCardCustom });

  t.is(createRes.status, 200);

  const { getAddressbookQueryXML } = require('./../../helpers/carddav-xml');
  const xmlOutput = getAddressbookQueryXML(
    [
      {
        href: '/dav/test/addressbooks/default/1.vcf',
        etag: '"123"',
        content: vCardCustom
      }
    ],
    ['address-data', 'getetag']
  );

  t.true(xmlOutput.includes('A&amp;B Services'));
  t.false(xmlOutput.includes('&amp;amp;'));
  t.true(xmlOutput.includes('&lt;HomePage&gt;'));
  t.false(xmlOutput.includes('&amp;lt;'));
});

//
// A stored vCard is text from the client, so it is always escaped in a
// multistatus response, even when it starts with "<" and ends with ">"
// (which otherwise took the branch that emits server-built values as raw
// XML).
//
test('address-data that looks like XML is escaped, not emitted raw', (t) => {
  const { getAddressbookQueryXML } = require('./../../helpers/carddav-xml');
  const content =
    '<x:injected xmlns:x="urn:x">owned</x:injected>BEGIN:VCARD\r\nVERSION:3.0\r\nFN:a\r\nN:a;;;;\r\nEND:VCARD<!---->';
  const xmlOutput = getAddressbookQueryXML(
    [{ href: '/dav/test/addressbooks/default/1.vcf', etag: '"1"', content }],
    ['address-data', 'getetag', 'resourcetype']
  );
  t.false(xmlOutput.includes('<x:injected'));
  t.true(xmlOutput.includes('&lt;x:injected'));
  // (server-built XML values are still emitted as elements)
  t.true(xmlOutput.includes('<d:getetag>'));
});

//
// An address book's name and description are text from the client too:
// only the values the server builds as XML are emitted raw.
//
test('an address book name that looks like XML is escaped, not emitted raw', (t) => {
  const { getMultistatusXML } = require('./../../helpers/carddav-xml');
  // (the props routes/carddav builds for an address book)
  const xmlOutput = getMultistatusXML([
    {
      href: '/dav/test/addressbooks/default/',
      propstat: [
        {
          props: [
            {
              name: 'd:displayname',
              value: '<x:injected xmlns:x="urn:x">name</x:injected>'
            },
            {
              name: 'card:addressbook-description',
              value: '<x:injected xmlns:x="urn:x">description</x:injected>'
            },
            {
              name: 'd:resourcetype',
              value: '<d:collection/><card:addressbook/>'
            }
          ],
          status: '200 OK'
        }
      ]
    }
  ]);
  t.false(xmlOutput.includes('<x:injected'));
  t.true(xmlOutput.includes('&lt;x:injected'));
  // (server-built XML is still emitted as elements)
  t.true(xmlOutput.includes('<card:addressbook/>'));
});
