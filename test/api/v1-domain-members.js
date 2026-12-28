/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

const { randomUUID } = require('node:crypto');

const dayjs = require('dayjs-with-plugins');
const ms = require('ms');
const bytes = require('@forwardemail/bytes');
const mongoose = require('mongoose');
const sinon = require('sinon');
const test = require('ava');

const utils = require('../utils');

const config = require('#config');
const phrases = require('#config/phrases');
const { Aliases, Domains, Emails, SieveScripts, Users } = require('#models');
const { decrypt } = require('#helpers/encrypt-decrypt');

test.before(utils.setupMongoose);
test.after.always(utils.teardownMongoose);
test.beforeEach(utils.setupApiServer);
test.beforeEach(utils.setupFactories);
test.afterEach.always(utils.teardownApiServer);

async function createUser(t) {
  const user = await t.context.userFactory
    .withState({
      plan: 'team',
      [config.userFields.planSetAt]: dayjs().startOf('day').toDate(),
      [config.userFields.hasVerifiedEmail]: true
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
  return user.save();
}

test('only admins of a domain see its members and pending invites', async (t) => {
  const { api } = t.context;
  const admin = await createUser(t);
  const member = await createUser(t);

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: admin._id, group: 'admin' }],
      plan: admin.plan,
      resolver: t.context.resolver,
      has_smtp: true,
      ignore_mx_check: true
    })
    .create();
  domain.members.push({ user: member._id, group: 'user' });
  const token = randomUUID();
  domain.invites.push(
    {
      email: 'invited@example.com',
      group: 'user',
      token,
      expires_at: dayjs().add(1, 'day').toDate()
    },
    {
      email: 'admin-invited@example.com',
      group: 'admin',
      token: randomUUID(),
      expires_at: dayjs().add(1, 'day').toDate()
    }
  );
  await domain.save();

  // the admin sees everyone and the pending invite
  let res = await api
    .get(`/v1/domains/${domain.name}`)
    .auth(admin[config.userFields.apiToken]);
  t.is(res.status, 200);
  t.is(res.body.members.length, 2);
  t.is(res.body.invites.length, 2);
  t.is(res.body.invites[0].token, token);
  // (the link of an invite as an admin is only sent to the invitee)
  t.is(res.body.invites[1].email, 'admin-invited@example.com');
  t.is(res.body.invites[1].token, undefined);

  // a member sees only their own membership and no invites
  res = await api
    .get(`/v1/domains/${domain.name}`)
    .auth(member[config.userFields.apiToken]);
  t.is(res.status, 200);
  t.is(res.body.members.length, 1);
  t.is(res.body.members[0].user.id, member.id);
  t.is(res.body.members[0].group, 'user');
  t.deepEqual(res.body.invites, []);
  t.false(JSON.stringify(res.body).includes(token));
  t.false(JSON.stringify(res.body).includes(admin.email));
});

test('only admins of a domain can verify its records and SMTP', async (t) => {
  const { api } = t.context;
  const admin = await createUser(t);
  const member = await createUser(t);

  const domain = await t.context.domainFactory
    .withState({
      members: [{ user: admin._id, group: 'admin' }],
      plan: admin.plan,
      resolver: t.context.resolver,
      ignore_mx_check: true
    })
    .create();
  domain.members.push({ user: member._id, group: 'user' });
  await domain.save();

  for (const path of ['verify-records', 'verify-smtp']) {
    // a member cannot run the checks (or trigger SMTP auto-approval)
    let res = await api
      .get(`/v1/domains/${domain.name}/${path}`)
      .auth(member[config.userFields.apiToken]);
    t.is(res.status, 400);
    t.is(res.body.message, phrases.IS_NOT_ADMIN);

    // the admin still gets the verification result
    res = await api
      .get(`/v1/domains/${domain.name}/${path}`)
      .auth(admin[config.userFields.apiToken]);
    t.not(res.body.message, phrases.IS_NOT_ADMIN);
  }
});

test('an invite as admin is never accepted on the invitee’s behalf', async (t) => {
  const { api } = t.context;
  const admin = await createUser(t);
  const invitee = await createUser(t);

  // the invitee is already a member of one of the admin's Team plan domains
  const shared = await t.context.domainFactory
    .withState({
      members: [{ user: admin._id, group: 'admin' }],
      plan: admin.plan,
      resolver: t.context.resolver,
      has_smtp: true,
      ignore_mx_check: true
    })
    .create();
  shared.members.push({ user: invitee._id, group: 'user' });
  await shared.save();

  const createDomain = () =>
    t.context.domainFactory
      .withState({
        members: [{ user: admin._id, group: 'admin' }],
        plan: admin.plan,
        resolver: t.context.resolver,
        has_smtp: true,
        ignore_mx_check: true
      })
      .create();

  // (as an admin, the invite is left for the invitee to accept)
  const other = await createDomain();
  let res = await api
    .post(`/v1/domains/${other.name}/invites`)
    .auth(admin[config.userFields.apiToken])
    .send({ email: invitee.email, group: 'admin' });
  t.is(res.status, 200);
  t.false(
    res.body.members.some((member) => member.user.id === invitee.id),
    'the invitee is not an admin until they accept'
  );
  t.is(res.body.invites.length, 1);

  // (as a member, it is still accepted right away)
  const third = await createDomain();
  res = await api
    .post(`/v1/domains/${third.name}/invites`)
    .auth(admin[config.userFields.apiToken])
    .send({ email: invitee.email, group: 'user' });
  t.is(res.status, 200);
  t.true(res.body.members.some((member) => member.user.id === invitee.id));
});

test('promoting a member to admin takes them accepting it', async (t) => {
  const { api } = t.context;
  const admin = await createUser(t);
  const member = await createUser(t);
  const domain = await t.context.domainFactory
    .withState({
      members: [
        { user: admin._id, group: 'admin' },
        { user: member._id, group: 'user' }
      ],
      plan: admin.plan,
      resolver: t.context.resolver,
      has_smtp: true,
      ignore_mx_check: true
    })
    .create();

  let res = await api
    .put(`/v1/domains/${domain.name}/members/${member.id}`)
    .auth(admin[config.userFields.apiToken])
    .send({ group: 'admin' });
  t.is(res.status, 200);
  const isAdmin = (body) =>
    body.members.some((m) => m.user.id === member.id && m.group === 'admin');
  t.false(isAdmin(res.body), 'the member is not an admin until they accept');
  t.is(res.body.invites.length, 1);
  t.is(res.body.invites[0].group, 'admin');

  // (promoting them again does not send the invite again)
  const { Domains } = require('#models');
  const { invites: sent } = await Domains.findById(domain._id).lean().exec();
  res = await api
    .put(`/v1/domains/${domain.name}/members/${member.id}`)
    .auth(admin[config.userFields.apiToken])
    .send({ group: 'admin' });
  t.is(res.status, 200);
  const { invites: again } = await Domains.findById(domain._id).lean().exec();
  t.is(again.length, 1);
  t.is(again[0].token, sent[0].token);

  // (setting them back to a user withdraws it)
  res = await api
    .put(`/v1/domains/${domain.name}/members/${member.id}`)
    .auth(admin[config.userFields.apiToken])
    .send({ group: 'user' });
  t.is(res.status, 200);
  t.is(res.body.invites.length, 0);
  res = await api
    .put(`/v1/domains/${domain.name}/members/${member.id}`)
    .auth(admin[config.userFields.apiToken])
    .send({ group: 'admin' });
  t.is(res.status, 200);

  // (the member accepts the invite sent to them)
  const { invites } = await Domains.findById(domain._id).lean().exec();
  res = await api
    .get(`/v1/domains/${domain.id}/invites/${invites[0].token}`)
    .auth(member[config.userFields.apiToken]);
  t.is(res.status, 200);

  const updated = await Domains.findById(domain._id).lean().exec();
  t.true(
    updated.members.some(
      (m) => m.user.toString() === member.id && m.group === 'admin'
    )
  );
  t.is(updated.invites.length, 0);

  // accepting the same link again says they are a member (the invite is gone)
  res = await api
    .get(`/v1/domains/${domain.id}/invites/${invites[0].token}`)
    .auth(member[config.userFields.apiToken]);
  t.is(res.status, 200);
  t.is(res.text, phrases.INVITE_ALREADY_ACCEPTED);

  // and someone who is not a member gets "not found"
  const stranger = await createUser(t);
  res = await api
    .get(`/v1/domains/${domain.id}/invites/${invites[0].token}`)
    .auth(stranger[config.userFields.apiToken]);
  t.is(res.status, 404);
  t.is(res.body.message, phrases.INVITE_DOES_NOT_EXIST);
});

test('removing a member withdraws their pending invites', async (t) => {
  const { api } = t.context;
  const admin = await createUser(t);
  const member = await createUser(t);
  const domain = await t.context.domainFactory
    .withState({
      members: [
        { user: admin._id, group: 'admin' },
        { user: member._id, group: 'user' }
      ],
      plan: admin.plan,
      resolver: t.context.resolver,
      has_smtp: true,
      ignore_mx_check: true
    })
    .create();

  let res = await api
    .put(`/v1/domains/${domain.name}/members/${member.id}`)
    .auth(admin[config.userFields.apiToken])
    .send({ group: 'admin' });
  t.is(res.status, 200);
  t.is(res.body.invites.length, 1);

  res = await api
    .delete(`/v1/domains/${domain.name}/members/${member.id}`)
    .auth(admin[config.userFields.apiToken]);
  t.is(res.status, 200);
  t.is(res.body.invites.length, 0);
  t.false(res.body.members.some((m) => m.user.id === member.id));
});

test('a member creating an alias does not get the other members, invites or admin settings', async (t) => {
  const { api } = t.context;
  const admin = await createUser(t);
  const member = await createUser(t);

  const domain = await t.context.domainFactory
    .withState({
      members: [
        { user: admin._id, group: 'admin' },
        { user: member._id, group: 'user' }
      ],
      plan: admin.plan,
      resolver: t.context.resolver,
      has_smtp: true,
      ignore_mx_check: true,
      denylist: ['blocked-sender.example.com'],
      restricted_alias_names: ['ceo']
    })
    .create();
  const token = randomUUID();
  domain.invites.push({
    email: 'invited@example.com',
    group: 'user',
    token,
    expires_at: dayjs().add(1, 'day').toDate()
  });
  await domain.save();

  // the member's response only holds their own membership
  let res = await api
    .post(`/v1/domains/${domain.name}/aliases`)
    .auth(member[config.userFields.apiToken])
    .send({ name: 'member-alias', recipients: member.email });
  t.is(res.status, 200);
  t.is(res.body.name, 'member-alias');
  t.is(res.body.domain.members.length, 1);
  t.is(res.body.domain.members[0].user.id, member.id);
  t.deepEqual(res.body.domain.invites, []);
  t.is(res.body.domain.denylist, undefined);
  t.is(res.body.domain.restricted_alias_names, undefined);
  const body = JSON.stringify(res.body);
  t.false(body.includes(admin.email));
  t.false(body.includes(token));
  t.false(body.includes('invited@example.com'));

  // the admin still gets everything
  res = await api
    .post(`/v1/domains/${domain.name}/aliases`)
    .auth(admin[config.userFields.apiToken])
    .send({ name: 'admin-alias', recipients: admin.email });
  t.is(res.status, 200);
  t.is(res.body.domain.members.length, 2);
  t.is(res.body.domain.invites.length, 1);
  t.is(res.body.domain.invites[0].token, token);
  t.deepEqual(res.body.domain.denylist, ['blocked-sender.example.com']);
});

test('only admins of a domain see its admin settings', async (t) => {
  const { api } = t.context;
  const admin = await createUser(t);
  const member = await createUser(t);

  const domain = await t.context.domainFactory
    .withState({
      members: [
        { user: admin._id, group: 'admin' },
        { user: member._id, group: 'user' }
      ],
      plan: admin.plan,
      resolver: t.context.resolver,
      ignore_mx_check: true,
      allowlist: ['trusted-sender.example.com'],
      denylist: ['blocked-sender.example.com'],
      restricted_alias_names: ['ceo']
    })
    .create();

  for (const path of ['/v1/domains', `/v1/domains/${domain.name}`]) {
    let res = await api.get(path).auth(member[config.userFields.apiToken]);
    t.is(res.status, 200);
    let data = Array.isArray(res.body)
      ? res.body.find((d) => d.name === domain.name)
      : res.body;
    t.is(data.name, domain.name);
    t.is(data.allowlist, undefined);
    t.is(data.denylist, undefined);
    t.is(data.restricted_alias_names, undefined);

    res = await api.get(path).auth(admin[config.userFields.apiToken]);
    t.is(res.status, 200);
    data = Array.isArray(res.body)
      ? res.body.find((d) => d.name === domain.name)
      : res.body;
    t.deepEqual(data.allowlist, ['trusted-sender.example.com']);
    t.deepEqual(data.denylist, ['blocked-sender.example.com']);
    t.deepEqual(data.restricted_alias_names, ['ceo']);
  }
});

test('a member cannot create a restricted or reserved name in another form', async (t) => {
  const { api } = t.context;
  const admin = await createUser(t);
  const member = await createUser(t);
  const domain = await t.context.domainFactory
    .withState({
      members: [
        { user: admin._id, group: 'admin' },
        { user: member._id, group: 'user' }
      ],
      plan: admin.plan,
      resolver: t.context.resolver,
      ignore_mx_check: true,
      restricted_alias_names: ['billing-team', 'first.last']
    })
    .create();

  for (const name of [
    // restricted by the admin (with punctuation, and without it)
    'billing-team',
    'billingteam',
    'first.last',
    // reserved, with a Cyrillic "а" / "о", or fullwidth letters
    'аdmin',
    'pоstmaster',
    'ｓｕｐｐｏｒｔ'
  ]) {
    const res = await api
      .post(`/v1/domains/${domain.name}/aliases`)
      .auth(member[config.userFields.apiToken])
      .send({ name, recipients: member.email });
    t.is(res.status, 400, `name: ${name}`);
    t.regex(res.body.message, /admin/i, `name: ${name}`);
  }

  // other names are fine
  const res = await api
    .post(`/v1/domains/${domain.name}/aliases`)
    .auth(member[config.userFields.apiToken])
    .send({ name: 'jane-doe', recipients: member.email });
  t.is(res.status, 200);
});

test('a restricted name in another script does not cover an unrelated name', async (t) => {
  const { api } = t.context;
  const admin = await createUser(t);
  const member = await createUser(t);
  const domain = await t.context.domainFactory
    .withState({
      members: [
        { user: admin._id, group: 'admin' },
        { user: member._id, group: 'user' }
      ],
      plan: admin.plan,
      resolver: t.context.resolver,
      ignore_mx_check: true,
      restricted_alias_names: ['josé', 'müller']
    })
    .create();

  // the restricted names themselves
  for (const name of ['josé', 'müller']) {
    const res = await api
      .post(`/v1/domains/${domain.name}/aliases`)
      .auth(member[config.userFields.apiToken])
      .send({ name, recipients: member.email });
    t.is(res.status, 400, `name: ${name}`);
    t.regex(res.body.message, /admin/i, `name: ${name}`);
  }

  // but not the names their ASCII letters spell
  for (const name of ['jos', 'mller']) {
    const res = await api
      .post(`/v1/domains/${domain.name}/aliases`)
      .auth(member[config.userFields.apiToken])
      .send({ name, recipients: member.email });
    t.is(res.status, 200, `name: ${name}: ${res.text}`);
  }
});

test('an admin sees every member and invite in the response to an update', async (t) => {
  const { api } = t.context;
  const admin = await createUser(t);
  const member = await createUser(t);
  const domain = await t.context.domainFactory
    .withState({
      members: [
        { user: admin._id, group: 'admin' },
        { user: member._id, group: 'user' }
      ],
      plan: admin.plan,
      resolver: t.context.resolver,
      ignore_mx_check: true
    })
    .create();

  // (these routes fetch the domain again after the change)
  let res = await api
    .post(`/v1/domains/${domain.name}/invites`)
    .auth(admin[config.userFields.apiToken])
    .send({ email: 'invited@example.com', group: 'user' });
  t.is(res.status, 200, `${res.text}`);
  t.is(res.body.members.length, 2);
  t.is(res.body.invites.length, 1);
  t.is(res.body.invites[0].email, 'invited@example.com');

  res = await api
    .put(`/v1/domains/${domain.name}/allowlist`)
    .auth(admin[config.userFields.apiToken])
    .send({ allowlist: ['trusted-sender.example.com'] });
  t.is(res.status, 200, `${res.text}`);
  t.is(res.body.members.length, 2);
  t.is(res.body.invites.length, 1);
  t.deepEqual(res.body.allowlist, ['trusted-sender.example.com']);

  // a member still only gets their own membership
  res = await api
    .get(`/v1/domains/${domain.name}`)
    .auth(member[config.userFields.apiToken]);
  t.is(res.status, 200);
  t.is(res.body.members.length, 1);
  t.deepEqual(res.body.invites, []);
});

test('an admin who removes themselves gets a success response', async (t) => {
  const { api } = t.context;
  const admin = await createUser(t);
  const other = await createUser(t);
  const domain = await t.context.domainFactory
    .withState({
      members: [
        { user: admin._id, group: 'admin' },
        { user: other._id, group: 'admin' }
      ],
      plan: admin.plan,
      resolver: t.context.resolver,
      has_smtp: true,
      ignore_mx_check: true
    })
    .create();

  let res = await api
    .delete(`/v1/domains/${domain.name}/members/${admin.id}`)
    .auth(admin[config.userFields.apiToken]);
  t.is(res.status, 200);
  t.deepEqual(res.body, { message: phrases.REQUEST_OK });

  // they are no longer a member, and the other admin is
  res = await api
    .get(`/v1/domains/${domain.name}`)
    .auth(admin[config.userFields.apiToken]);
  t.is(res.status, 404);
  res = await api
    .get(`/v1/domains/${domain.name}`)
    .auth(other[config.userFields.apiToken]);
  t.is(res.status, 200);
  t.deepEqual(
    res.body.members.map((m) => m.user.id),
    [other.id]
  );
});

test('an invite and a member with an address on an international domain are removed with it', async (t) => {
  const { api } = t.context;
  const admin = await createUser(t);
  const member = await createUser(t);
  const domain = await t.context.domainFactory
    .withState({
      members: [
        { user: admin._id, group: 'admin' },
        { user: member._id, group: 'user' }
      ],
      plan: admin.plan,
      resolver: t.context.resolver,
      ignore_mx_check: true
    })
    .create();
  const email = 'jane@b\u00FCcher.example';
  const getInvites = async () => {
    const { invites } = await Domains.findById(domain._id).lean().exec();
    return invites.map((invite) => invite.email);
  };

  const invite = (method) =>
    api[method](`/v1/domains/${domain.name}/invites`)
      .auth(admin[config.userFields.apiToken])
      .send({ email, group: 'user' });

  let res = await invite('post');
  t.is(res.status, 200);
  t.deepEqual(await getInvites(), ['jane@xn--bcher-kva.example']);
  res = await invite('delete');
  t.is(res.status, 200);
  t.deepEqual(await getInvites(), []);

  // (the pending invite of a member is withdrawn as they are removed)
  await Users.collection.updateOne({ _id: member._id }, { $set: { email } });
  await Domains.updateOne(
    { _id: domain._id },
    {
      $set: {
        invites: [
          {
            email: 'jane@xn--bcher-kva.example',
            group: 'admin',
            token: randomUUID(),
            expires_at: dayjs().add(1, 'day').toDate()
          }
        ]
      }
    }
  );
  res = await api
    .delete(`/v1/domains/${domain.name}/members/${member.id}`)
    .auth(admin[config.userFields.apiToken]);
  t.is(res.status, 200);
  t.deepEqual(await getInvites(), []);
});

// a team domain of an admin (on the plan `plan`) and another member
async function createTeam(t, { group = 'user', plan = 'team', state } = {}) {
  const admin = await createUser(t);
  const member = await createUser(t);
  const domain = await t.context.domainFactory
    .withState({
      members: [
        { user: admin._id, group: 'admin' },
        { user: member._id, group }
      ],
      plan: 'team',
      resolver: t.context.resolver,
      ignore_mx_check: true,
      ...state
    })
    .create();
  // (the plan of the member, who was not asked to pay for the domain)
  await Users.updateOne({ _id: member._id }, { $set: { plan } });
  return { admin, member, domain };
}

function createAlias(t, user, domain, state = {}) {
  return t.context.aliasFactory
    .withState({
      user: user._id,
      domain: domain._id,
      recipients: [user.email],
      ...state
    })
    .create();
}

test('an admin whose removal is refused keeps their aliases', async (t) => {
  const { api } = t.context;

  // the only admin of the domain
  {
    const { admin, domain } = await createTeam(t);
    const alias = await createAlias(t, admin, domain);
    const res = await api
      .delete(`/v1/domains/${domain.name}/members/${admin.id}`)
      .auth(admin[config.userFields.apiToken]);
    t.is(res.status, 400);
    t.is(res.body.message, phrases.AT_LEAST_ONE_ADMIN_REQUIRED);
    t.truthy(await Aliases.exists({ _id: alias._id }));
  }

  // the only member on the plan of the domain
  {
    const { admin, domain } = await createTeam(t, {
      group: 'admin',
      plan: 'free'
    });
    const alias = await createAlias(t, admin, domain);
    const res = await api
      .delete(`/v1/domains/${domain.name}/members/${admin.id}`)
      .auth(admin[config.userFields.apiToken]);
    t.is(res.status, 402);
    t.truthy(await Aliases.exists({ _id: alias._id }));
    const fresh = await Domains.findById(domain._id).lean().exec();
    t.is(fresh.members.length, 2);
  }

  // (while one who leaves does not)
  {
    const { admin, domain } = await createTeam(t, { group: 'admin' });
    const alias = await createAlias(t, admin, domain);
    await api
      .delete(`/v1/domains/${domain.name}/members/${admin.id}`)
      .auth(admin[config.userFields.apiToken]);
    t.falsy(await Aliases.exists({ _id: alias._id }));
    const fresh = await Domains.findById(domain._id).lean().exec();
    t.is(fresh.members.length, 1);
  }
});

test('an admin whose demotion is refused keeps their catch-all', async (t) => {
  const { api } = t.context;
  const { admin, member, domain } = await createTeam(t, { group: 'admin' });
  const alias = await createAlias(t, member, domain, { name: '*' });
  // (only the quota of the member allows this one)
  await Users.updateOne(
    { _id: member._id },
    { $set: { [config.userFields.maxQuotaPerAlias]: bytes('50GB') } }
  );
  await Domains.updateOne(
    { _id: domain._id },
    { $set: { max_quota_per_alias: bytes('40GB') } }
  );
  const res = await api
    .put(`/v1/domains/${domain.name}/members/${member.id}`)
    .auth(admin[config.userFields.apiToken])
    .send({ group: 'user' });
  t.is(res.status, 400);
  const fresh = await Aliases.findById(alias._id).lean().exec();
  t.is(String(fresh.user), member.id);
});

test('a member that is not an id is not found', async (t) => {
  const { admin, domain } = await createTeam(t);
  const res = await t.context.api
    .delete(`/v1/domains/${domain.name}/members/user@example.com`)
    .auth(admin[config.userFields.apiToken]);
  t.is(res.status, 404);
  t.is(res.body.message, phrases.INVALID_USER);
});

test('S3 keys sent with custom S3 off are encrypted', async (t) => {
  const { admin, domain } = await createTeam(t);
  const res = await t.context.api
    .put(`/v1/domains/${domain.name}`)
    .auth(admin[config.userFields.apiToken])
    .send({
      has_custom_s3: false,
      s3_access_key_id: 'test-access-key',
      s3_secret_access_key: 'test-secret-key'
    });
  t.is(res.status, 200);
  const fresh = await Domains.findById(domain._id)
    .select('+s3_access_key_id +s3_secret_access_key')
    .lean()
    .exec();
  t.not(fresh.s3_access_key_id, 'test-access-key');
  t.is(decrypt(fresh.s3_access_key_id), 'test-access-key');
  t.not(fresh.s3_secret_access_key, 'test-secret-key');
  t.is(decrypt(fresh.s3_secret_access_key), 'test-secret-key');
});

for (const isPlain of [false, true]) {
  test(`S3 keys sent again are not a change (${
    isPlain ? 'stored in plain text' : 'encrypted'
  })`, async (t) => {
    const { admin, domain } = await createTeam(t);
    const keys = {
      s3_access_key_id: 'test-access-key',
      s3_secret_access_key: 'test-secret-key'
    };
    const save = async () => {
      const res = await t.context.api
        .put(`/v1/domains/${domain.name}`)
        .auth(admin[config.userFields.apiToken])
        .send({ has_custom_s3: false, ...keys });
      t.is(res.status, 200);
    };

    const read = () => Domains.collection.findOne({ _id: domain._id });

    await save();
    await Domains.collection.updateOne(
      { _id: domain._id },
      { $unset: { domain_updates: 1 }, ...(isPlain ? { $set: keys } : {}) }
    );

    const before = await read();
    await save();
    const after = await read();
    for (const [field, value] of Object.entries(keys)) {
      t.is(decrypt(after[field]), value);
      if (!isPlain) t.is(after[field], before[field]);
      t.false(
        (after.domain_updates || []).some(
          (update) => update.fieldName === field
        )
      );
    }
  });
}

test.serial(
  'the domains of a list with the same admins have their pooled storage read once',
  async (t) => {
    const admin = await createUser(t);
    const domains = [];
    for (let i = 0; i < 3; i++) {
      const domain = await t.context.domainFactory
        .withState({
          members: [{ user: admin._id, group: 'admin' }],
          plan: 'team',
          resolver: t.context.resolver,
          ignore_mx_check: true
        })
        .create();
      const alias = await createAlias(t, admin, domain);
      await Aliases.updateOne(
        { _id: alias._id },
        { $set: { storage_used: 100 * (i + 1) } }
      );
      domains.push(domain);
    }

    const ids = new Set(domains.map((d) => d.id));
    const spy = sinon.spy(Aliases, 'aggregate');
    t.teardown(() => spy.restore());
    const res = await t.context.api
      .get('/v1/domains')
      .auth(admin[config.userFields.apiToken]);
    t.is(res.status, 200);
    t.is(res.body.length, 3);
    for (const domain of res.body) t.is(domain.storage_used, 600);
    t.deepEqual(
      res.body.map((d) => d.storage_used_by_aliases).sort((a, b) => a - b),
      [100, 200, 300]
    );
    const pooled = spy
      .getCalls()
      .map((call) => call.args[0][0].$match?.domain?.$in)
      .filter((list) => list?.length === 3 && ids.has(String(list[0])));
    t.is(pooled.length, 1);
  }
);

for (const method of ['delete', 'put']) {
  test(`unsent mail and Sieve scripts go with the aliases of a member (${method})`, async (t) => {
    const { api } = t.context;
    const { admin, member, domain } = await createTeam(t, { group: 'admin' });
    const alias = await createAlias(t, member, domain, { name: '*' });
    const _ids = {};
    for (const status of ['queued', 'sent']) {
      _ids[status] = new mongoose.Types.ObjectId();
      await Emails.collection.insertOne({
        _id: _ids[status],
        id: _ids[status].toString(),
        alias: alias._id,
        domain: domain._id,
        user: member._id,
        status
      });
    }

    const script = new mongoose.Types.ObjectId();
    await SieveScripts.collection.insertOne({
      _id: script,
      id: script.toString(),
      alias: alias._id,
      user: member._id,
      name: 'test'
    });

    const res = await api[method](
      `/v1/domains/${domain.name}/members/${member.id}`
    )
      .auth(admin[config.userFields.apiToken])
      .send(method === 'put' ? { group: 'user' } : undefined);
    t.is(res.status, 200);

    const owner = async (model, _id) => {
      const doc = await model.collection.findOne({ _id });
      return String(doc.user);
    };

    t.is(await owner(Aliases, alias._id), admin.id);
    t.is(await owner(Emails, _ids.queued), admin.id);
    t.is(await owner(Emails, _ids.sent), member.id);
    t.is(await owner(SieveScripts, script), admin.id);
  });
}
