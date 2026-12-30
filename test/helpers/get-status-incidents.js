/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

//
// The incidents of the status page are the issues of its repository on
// GitHub, which lists the repository's pull requests among them
//

const test = require('ava');
const undici = require('undici');

const getStatusIncidents = require('#helpers/get-status-incidents');

const issue = (number, title, extra = {}) => ({
  number,
  title,
  state: 'open',
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:05:00Z',
  closed_at: null,
  body: '',
  html_url: `https://github.com/forwardemail/status.forwardemail.net/issues/${number}`,
  labels: [{ name: 'status' }],
  ...extra
});

test.serial(
  'a pull request to the status page is not an incident',
  async (t) => {
    const dispatcher = undici.getGlobalDispatcher();
    const agent = new undici.MockAgent();
    agent.disableNetConnect();
    undici.setGlobalDispatcher(agent);
    t.teardown(() => undici.setGlobalDispatcher(dispatcher));
    agent
      .get('https://api.github.com')
      .intercept({
        path: (path) =>
          path.startsWith('/repos/forwardemail/status.forwardemail.net/issues')
      })
      .reply(
        200,
        [
          issue(12, 'fix: add control host to port 25 monitors', {
            html_url:
              'https://github.com/forwardemail/status.forwardemail.net/pull/12',
            pull_request: {
              url: 'https://api.github.com/repos/forwardemail/status.forwardemail.net/pulls/12'
            }
          }),
          issue(11, '🛑 SMTP is down')
        ],
        { headers: { 'content-type': 'application/json' } }
      );

    const incidents = await getStatusIncidents({ state: 'open' });
    t.deepEqual(
      incidents.map((incident) => incident.title),
      ['🛑 SMTP is down']
    );
    t.is(incidents[0].serviceName, 'SMTP');

    // (what the website's own check of open incidents filters with)
    t.false(getStatusIncidents.isIncident({ pull_request: {} }));
    t.true(getStatusIncidents.isIncident(issue(11, '🛑 SMTP is down')));
  }
);
