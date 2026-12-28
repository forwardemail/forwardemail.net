/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// Support requests (Help) and the replies to them in Admin > Inquiries
//

const { Buffer } = require('node:buffer');

const falso = require('@ngneat/falso');
const test = require('ava');

// (every email the web server sends is recorded, and built but not sent)
const emailPath = require.resolve('#helpers/email');
const sendEmail = require(emailPath);
const sent = [];
require.cache[emailPath].exports = async (data) => {
  const result = await sendEmail(data);
  sent.push({ ...data, original: result.info.originalMessage });
  return result;
};

const utils = require('../utils');

const config = require('#config');
const { Inquiries, Users } = require('#models');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupFactories);
test.beforeEach(async () => {
  sent.length = 0;
  await Inquiries.deleteMany({});
});
test.afterEach.always(utils.teardownWebServer);

async function login(t, group) {
  t.context.password = falso.randPassword();
  let user = await t.context.userFactory.make();
  user = await Users.register(user, t.context.password);
  user.group = group;
  user[config.userFields.hasSetPassword] = true;
  user[config.userFields.hasVerifiedEmail] = true;
  t.context.user = await user.save();
  t.context.webConfig = { turnstileEnabled: false };
  await utils.setupWebServer(t);
  await utils.loginUser(t);
}

function createInquiry(email, props = {}) {
  return Inquiries.create({
    sender_email: email,
    subject: 'Help',
    messages: [{ raw: 'Subject: Help\r\n\r\nhi', text: `hi from ${email}` }],
    ...props
  });
}

const replies = () => sent.filter((d) => d.template === 'inquiry-response');

test('a help request is stored and emailed', async (t) => {
  await login(t, 'user');
  const { user, web } = t.context;
  const res = await web
    .post('/en/help')
    .set('Accept', 'application/json')
    .send({ message: 'My question' });
  t.is(res.status, 200);

  const inquiries = await Inquiries.find({ user: user._id });
  t.is(inquiries.length, 1);
  const [inquiry] = inquiries;
  t.is(inquiry.sender_email, user.email);
  t.is(inquiry.messages.length, 1);
  t.is(inquiry.messages[0].text, 'My question');
  // (a reply is matched to the inquiry by the reference in the subject)
  t.true(inquiry.subject.endsWith(`#${inquiry.reference}`));

  const emails = sent.filter((d) => d.template === 'inquiry');
  t.is(emails.length, 1);
  t.is(emails[0].message.to, user.email);
  t.is(emails[0].locals.subject, inquiry.subject);
});

test('an admin replies to an inquiry, with or without a file', async (t) => {
  await login(t, 'admin');
  const { web } = t.context;
  const inquiry = await createInquiry('one@example.com');
  const url = `/en/admin/inquiries/${inquiry.id}`;

  const blank = await web
    .post(url)
    .set('Accept', 'application/json')
    .field('message', ' ');
  t.is(blank.status, 400);
  t.is(sent.length, 0);

  const plain = await web
    .post(url)
    .set('Accept', 'application/json')
    .field('message', 'The answer');
  t.is(plain.status, 200);

  const withFile = await web
    .post(url)
    .set('Accept', 'application/json')
    .field('message', 'See the file')
    .attach('attachments', Buffer.from('contents'), {
      filename: 'notes.txt',
      contentType: 'text/plain'
    });
  t.is(withFile.status, 200);

  t.deepEqual(
    replies().map((d) => d.message.to),
    ['one@example.com', 'one@example.com']
  );
  t.is(replies()[0].message.attachments.length, 0);
  const [file] = replies()[1].message.attachments;
  t.is(file.filename, 'notes.txt');
  t.is(file.contentType, 'text/plain');
  // (built as JSON in tests, which has a file as base64)
  t.is(Buffer.from(file.content, 'base64').toString(), 'contents');

  const { messages } = await Inquiries.findById(inquiry._id);
  t.deepEqual(
    messages.map((m) => m.text),
    ['hi from one@example.com', 'The answer', 'See the file']
  );

  // (a denylist removal request has no messages)
  const request = await createInquiry('two@example.com', {
    is_denylist: true,
    messages: []
  });
  const res = await web
    .post(`/en/admin/inquiries/${request.id}`)
    .set('Accept', 'application/json')
    .field('message', 'Removed');
  t.is(res.status, 200);
});

test('a bulk reply emails each customer once and is stored', async (t) => {
  await login(t, 'admin');
  const inquiries = [
    await createInquiry('one@example.com'),
    await createInquiry('two@example.com')
  ];
  const bulk = (message) =>
    t.context.web
      .post('/en/admin/inquiries/bulk')
      .set('Accept', 'application/json')
      .send({ ids: inquiries.map((inquiry) => inquiry.id), message });

  const blank = await bulk('');
  t.is(blank.status, 400);
  t.is(sent.length, 0);

  const res = await bulk('For everyone');
  t.is(res.status, 200);
  t.deepEqual(
    replies().map((d) => d.message.to),
    ['one@example.com', 'two@example.com']
  );
  for (const { _id } of inquiries) {
    const { messages } = await Inquiries.findById(_id);
    t.is(messages.length, 2);
    t.is(messages[1].text, 'For everyone');
  }

  // (the headers do not hold the message replied to)
  t.false(replies().some((d) => String(d.message.inReplyTo).includes('hi')));
});

test('a search of inquiries finds and counts only what matches', async (t) => {
  await login(t, 'admin');
  await createInquiry('one@example.com');
  await createInquiry('two@example.com');
  await createInquiry('three@example.com', {
    subject: 'listed.example.net',
    is_denylist: true,
    messages: []
  });

  // (rendered with the number of pages, of one inquiry each)
  const search = async (query) => {
    const res = await t.context.web
      .get('/en/admin/inquiries')
      .query({ limit: 1, ...query })
      .set('Accept', 'application/json');
    t.is(res.status, 200);
    return {
      table: res.body.table,
      pages: (res.body.table.match(/page=\d+/g) || []).length
    };
  };

  for (const query of [
    { q: 'one@example' },
    { mongodb_query: JSON.stringify({ email: 'one@example.com' }) }
  ]) {
    const { table, pages } = await search(query);
    t.true(table.includes('one@example.com'));
    t.false(table.includes('two@example.com'));
    t.false(table.includes('three@example.com'));
    t.is(pages, 0);
  }

  const all = await search({});
  t.true(all.pages > 0);

  // (a denylist removal request shows what it is for)
  const { table } = await search({ q: 'listed.example.net' });
  t.true(table.includes('three@example.com'));
  t.true(table.includes('listed.example.net'));
});
