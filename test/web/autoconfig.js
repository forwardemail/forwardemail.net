/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const test = require('ava');

const utils = require('../utils');

test.before(utils.setupMongoose);
test.before(utils.setupWebServer);
test.after.always(utils.teardownMongoose);
test.after.always(utils.teardownWebServer);

const PATH = '/autodiscover/autodiscover.xml';

function getRequest(email) {
  return `<?xml version="1.0" encoding="utf-8"?><Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/requestschema/2006"><Request><EMailAddress>${email}</EMailAddress><AcceptableResponseSchema>http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a</AcceptableResponseSchema></Request></Autodiscover>`;
}

test('Outlook autodiscover gives the address of the request as the login name', async (t) => {
  for (const type of ['text/xml; charset=utf-8', 'application/xml']) {
    const res = await t.context.web
      .post(PATH)
      .set('Content-Type', type)
      .send(getRequest('hello&amp;co@example.com'));
    t.is(res.status, 200);
    t.is(
      res.text.split('<LoginName>hello&amp;co@example.com</LoginName>').length,
      4,
      `${type}`
    );
  }
});

test('Outlook autodiscover leaves out the login name when it has no address', async (t) => {
  const responses = [
    await t.context.web.get(PATH),
    await t.context.web
      .post(PATH)
      .set('Content-Type', 'text/xml')
      .send(getRequest('')),
    // (over the limit of the size of a request)
    await t.context.web
      .post(PATH)
      .set('Content-Type', 'text/xml')
      .send(getRequest(`${'a'.repeat(50_000)}@example.com`))
  ];
  for (const res of responses) {
    t.is(res.status, 200);
    t.false(res.text.includes('LoginName'));
    t.false(res.text.includes('%EMAILADDRESS%'));
    t.true(res.text.includes('<Type>IMAP</Type>'));
  }
});
