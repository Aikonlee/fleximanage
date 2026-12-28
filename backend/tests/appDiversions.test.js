/** @jest-environment node */
const express = require('express');
const { Types: { ObjectId } } = require('mongoose');

jest.mock('../mongoConns.js', () => {
  const main = require('mongoose').createConnection();
  return () => ({ getMainDB: () => main });
});
jest.mock('../configs', () => () => ({
  get: key => ({ restUiUrl: ['https://localhost'], appDiversionCursorSecret: 'test' })[key] ?? false
}));
jest.mock('../models/accesstokens', () => ({ updateMany: jest.fn() }));
jest.mock('../logging/logging', () => () => ({ error: jest.fn() }));
jest.mock('../utils/deviceQueue', () => { throw new Error('Unexpected device queue import'); });

const router = require('../routes/appDiversions');
const Service = require('../services/AppDiversionsService');
const Policy = require('../models/appDiversions');
const { preDefinedPermissions, membership: Membership } = require('../models/membership');
const migrationPath = require.resolve('../migrations/1796200000000-add_appdiversions_permissions');
const migration = require(migrationPath);

const id = () => new ObjectId().toString();
const org = id();
const account = id();
const device = id();
const application = id();
const identifier = 'com.example.test';
const draft = {
  device,
  name: 'monitor',
  enabled: true,
  subject: { kind: 'app', application, identifier },
  match: { source: '192.0.2.0/24', protocol: 'tcp', ports: { from: 80, to: 443 } },
  egress: { kind: 'interface', key: 'wan0:20', devId: 'wan0.20' }
};
const statusPath = '/devices/' + device + '/status';
const one = '/' + id();
const endpoints = [
  ['GET', '/'], ['GET', one], ['GET', statusPath], ['POST', '/'], ['PUT', one], ['DELETE', one]
];
let server, user, enabled, rows, model, inventory, allowed, permissions, tunnels;
let session, generations;
beforeEach(async () => {
  session = {
    withTransaction: jest.fn(async callback => {
      session.active = true;
      try {
        await callback();
      } finally {
        session.active = false;
      }
    }),
    endSession: jest.fn()
  };
  jest.spyOn(require('../mongoConns.js')().getMainDB(), 'startSession').mockResolvedValue(session);
  generations = {
    findOne: jest.fn().mockResolvedValue(null),
    findOneAndUpdate: jest.fn(async (filter, update, options) => {
      expect(session.active).toBe(true);
      expect(options.session).toBe(session);
      return { generation: generations.findOneAndUpdate.mock.calls.length };
    })
  };
  enabled = true;
  rows = [];
  user = { _id: id(), defaultAccount: { _id: account }, defaultOrg: { _id: org } };
  allowed = jest.fn().mockResolvedValue([org]);
  permissions = jest.fn().mockResolvedValue({ appDiversions: 15 });
  inventory = {
    applications: [{ app: application, identifier, status: 'installed' }],
    interfaces: [{ _id: id(), devId: 'wan0.20' }]
  };
  const devices = {
    findOne: q => {
      const result = q.org === org && q._id === device ? inventory : null;
      return Object.assign(Promise.resolve(result), { lean: async () => result });
    }
  };
  tunnels = { findOne: jest.fn().mockResolvedValue(null) };
  const find = q => rows.find(r => String(r._id) === String(q._id) && String(r.org) === q.org &&
    (q.revision === undefined || q.revision === r.revision));
  model = {
    findOne: find,
    create: jest.fn(async ([doc], options) => {
      expect(options.session).toBe(session);
      doc.createdAt = doc.updatedAt = new Date();
      rows.push(doc);
      return [doc];
    }),
    findOneAndUpdate: jest.fn((q, update) => {
      const row = find(q);
      if (!row) return null;
      Object.assign(row, update.$set);
      row.revision += update.$inc.revision;
      return row;
    }),
    findOneAndDelete: q => {
      const row = find(q);
      if (row) rows.splice(rows.indexOf(row), 1);
      return row;
    },
    find: (q, projection) => ({
      sort: order => {
        expect(order).toEqual({ _id: 1 });
        const result = rows.filter(r => r.org === q.org && (!q.device || q.device === r.device) &&
          (!q.enabled || r.enabled) && (!q._id || r._id > q._id.$gt))
          .map(r => Object.fromEntries(projection.split(' ').map(k => [k, r[k]])));
        result.limit = n => result.slice(0, n);
        return result;
      }
    })
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = user;
    next();
  });
  app.use(router({
    isEnabled: () => enabled,
    organizations: { findById: async () => ({ account, group: 'real' }) },
    getAccessTokenOrgList: allowed,
    getUserPermissions: permissions,
    service: new Service({ model, devices, tunnels, generationModel: generations })
  }));
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
});
afterEach(async () => {
  jest.restoreAllMocks();
  await new Promise(resolve => server.close(resolve));
});

async function request (
  method = 'GET', path = '/', body, query = 'org=' + org, type = 'application/json'
) {
  const url = 'http://127.0.0.1:' + server.address().port + path + '?' + query;
  const response = await fetch(url, {
    method,
    headers: { 'Content-Type': type, Connection: 'close' },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
  const data = await response.text();
  return { status: response.status, body: data ? JSON.parse(data) : null };
}
const post = (body = draft) => request('POST', '/', body);
const failure = (status, code, field = null) => ({ status, body: { code, field } });

test.each(endpoints)('disabled %s %s', async (method, path) => {
  enabled = false;
  expect(await request(method, path)).toEqual(failure(404, 'NOT_FOUND'));
  expect(allowed).not.toHaveBeenCalled();
});
test('authentication', async () => {
  user = null;
  expect(await request()).toEqual(failure(401, 'UNAUTHORIZED'));
});
test.each(['', 'org=' + org])('UI JWT lists the signed org with query %s', async query => {
  const created = await post();
  allowed.mockClear();
  expect(await request('GET', '/', undefined, query)).toMatchObject({
    status: 200, body: { items: [{ _id: created.body._id }] }
  });
  expect(allowed).toHaveBeenCalledWith(user, null, true);
});
test.each(['org=bad', 'org=' + id()])('UI JWT hides invalid org %s', async query => {
  expect(await request('GET', '/', undefined, query)).toEqual(failure(404, 'NOT_FOUND'));
  expect(allowed).not.toHaveBeenCalled();
});
test('UI JWT without a signed org', async () => {
  delete user.defaultOrg;
  expect(await request('GET', '/', undefined, '')).toEqual(failure(404, 'NOT_FOUND'));
});
test('UI JWT rejects duplicate org', async () => {
  expect(await request('GET', '/', undefined, 'org=' + org + '&org=' + org))
    .toEqual(failure(400, 'BAD_REQUEST', 'org'));
});
test('UI JWT requires membership in the signed org', async () => {
  allowed.mockResolvedValue([id()]);
  expect(await request()).toEqual(failure(404, 'NOT_FOUND'));
  expect(allowed).toHaveBeenCalledWith(user, null, true);
});
test('access key lists the requested org', async () => {
  user.accessToken = 'token';
  user.defaultOrg._id = id();
  expect((await request()).status).toBe(200);
  expect(allowed).toHaveBeenCalledWith(user, org, true);
});
test.each(['', 'org=bad', 'org=' + org + '&org=' + org])(
  'access key invalid query %s', async query => {
    user.accessToken = 'token';
    expect(await request('GET', '/', undefined, query)).toEqual(failure(400, 'BAD_REQUEST', 'org'));
  });
test('access key non-member', async () => {
  user.accessToken = 'token';
  allowed.mockResolvedValue([id()]);
  expect(await request()).toEqual(failure(404, 'NOT_FOUND'));
  expect(allowed).toHaveBeenCalledWith(user, org, true);
});
test('lookup failure', async () => {
  allowed.mockRejectedValue(new Error());
  expect(await request()).toEqual(failure(503, 'SERVICE_UNAVAILABLE'));
});
test.each(endpoints)('permission %s %s', async (method, path) => {
  const bit = { GET: 1, POST: 2, PUT: 4, DELETE: 8 }[method];
  permissions.mockResolvedValue({ appDiversions: 15 ^ bit });
  const body = ['POST', 'PUT'].includes(method) ? draft : undefined;
  expect(await request(method, path, body)).toEqual(failure(403, 'FORBIDDEN'));
  expect(permissions).toHaveBeenCalledWith({ ...user, defaultOrg: { _id: org, group: 'real' } });
});
test('create and read exact detail', async () => {
  const created = await post();
  expect(created).toEqual({
    status: 201,
    body: {
      ...draft,
      org,
      revision: 1,
      _id: expect.stringMatching(/^[a-f0-9]{24}$/),
      createdAt: expect.any(String),
      updatedAt: expect.any(String)
    }
  });
  expect(await request('GET', '/' + created.body._id)).toEqual({ status: 200, body: created.body });
});
test('atomic replace and stale revision', async () => {
  const path = '/' + (await post()).body._id;
  const put = () => request('PUT', path, { ...draft, enabled: false, revision: 1 });
  expect(await put()).toMatchObject({ status: 200, body: { enabled: false, revision: 2 } });
  expect(model.findOneAndUpdate.mock.calls[0][0]).toEqual({ org, _id: path.slice(1), revision: 1 });
  expect(await put()).toEqual(failure(409, 'REVISION_CONFLICT', 'revision'));
});
test('duplicate name', async () => {
  model.create.mockRejectedValue({ code: 11000 });
  expect(await post()).toEqual(failure(409, 'NAME_CONFLICT', 'name'));
});
test.each([
  ['name', '123'], ['match', { ...draft.match, source: '192.0.2.1/24' }],
  ['match', { ...draft.match, ports: { from: 2, to: 1 } }],
  ['match', { ...draft.match, ports: { from: '1', to: 80 } }],
  ['unknown', 1], ['revision', 1], ['org', org],
  ['subject', { kind: 'process', name: 'test' }],
  ['egress', { kind: 'underlay', key: 'wan' }], ['egress', { kind: 'interface', devId: 'wan' }]
])('invalid %s %j', async (field, value) => {
  expect(await post({ ...draft, [field]: value })).toEqual(failure(400, 'BAD_REQUEST', field));
});
test('frozen subject', async () => {
  const path = '/' + (await post()).body._id;
  expect(await request('PUT', path, {
    ...draft, revision: 1, subject: { ...draft.subject, identifier: 'other' }
  })).toEqual(failure(400, 'BAD_REQUEST', 'subject'));
});
test.each([{ status: 'upgrading' }, { pendingToUpgrade: true }, { app: id() }])(
  'installation unavailable %j', async change => {
    Object.assign(inventory.applications[0], change);
    expect(await post()).toEqual(failure(400, 'BAD_REQUEST', 'subject'));
  });
test.each([{ kind: 'tunnel', tunnel: id(), side: 'A' }, { ...draft.egress, key: 'missing' }])(
  'unavailable %j', async egress => {
    expect(await post({ ...draft, egress })).toEqual(failure(409, 'TARGET_UNAVAILABLE', 'egress'));
  });
test('delete requires current revision', async () => {
  const path = '/' + (await post()).body._id;
  const remove = rev => request('DELETE', path, undefined, 'org=' + org + '&revision=' + rev);
  expect(await remove(2)).toEqual(failure(409, 'REVISION_CONFLICT', 'revision'));
  expect(await remove(1)).toEqual({ status: 204, body: null });
  expect(await request('GET', path)).toEqual(failure(404, 'NOT_FOUND'));
});
test('status includes only enabled policies', async () => {
  await post({ ...draft, enabled: false });
  expect((await request('GET', statusPath)).body.state).toBe('applied');
  const saved = await post({ ...draft, name: 'other' });
  expect(await request('GET', statusPath)).toEqual({
    status: 200,
    body: {
      device,
      generation: 0,
      saved: [{ id: saved.body._id, revision: 1 }],
      observed: null,
      state: 'pending',
      errorCode: null
    }
  });
  expect((await request('GET', '/devices/' + id() + '/status')).status).toBe(404);
});
test('cursor pagination, binding, tampering and expiration', async () => {
  const first = await post();
  const second = await post({ ...draft, name: 'second' });
  const page = (extra = '') => request('GET', '/', undefined, 'org=' + org + '&limit=1' + extra);
  const { items, nextCursor } = (await page()).body;
  expect(items).toEqual([
    { _id: first.body._id, name: draft.name, enabled: true, device, revision: 1 }
  ]);
  const cursor = '&cursor=' + nextCursor;
  expect(await page(cursor)).toMatchObject({
    status: 200, body: { items: [{ _id: second.body._id }], nextCursor: null }
  });
  const invalid = failure(400, 'BAD_REQUEST', 'cursor');
  expect(await page(cursor + cursor)).toEqual(invalid);
  expect(await page(cursor + 'a')).toEqual(invalid);
  expect(await page(cursor + '&device=' + device)).toEqual(invalid);
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 900001);
  expect(await page(cursor)).toEqual(invalid);
});
test('JSON and body restrictions', async () => {
  expect(await post('{')).toEqual(failure(400, 'BAD_REQUEST'));
  expect(await request('POST', '/', draft, undefined, 'text/plain'))
    .toEqual(failure(415, 'UNSUPPORTED_MEDIA_TYPE'));
  expect(await request('DELETE', one, {})).toEqual(failure(400, 'BAD_REQUEST'));
});
test('indexes', () => {
  expect(Policy.schema.indexes().map(([keys]) => keys)).toEqual([
    { org: 1, device: 1, name: 1 }, { org: 1, _id: 1 }, { org: 1, device: 1, _id: 1 }
  ]);
});
test('migration grants only valid predefined combinations once and rolls back', async () => {
  const masks = {
    none: 0,
    account_owner: 15,
    account_manager: 15,
    account_viewer: 1,
    group_manager: 15,
    group_viewer: 1,
    organization_manager: 15,
    organization_viewer: 1
  };
  const rows = [];
  for (const [name, mask] of Object.entries(masks)) {
    expect(preDefinedPermissions[name].appDiversions).toBe(mask);
    if (name === 'none') continue;
    const [to, role] = name.split('_');
    rows.push({ role, to, perms: {}, expected: mask });
  }
  rows.push(
    { role: 'owner', to: 'group' }, { role: 'owner', to: 'organization' },
    { role: 'viewer', to: 'invalid' }, { role: 'unknown', to: 'group' },
    { role: 'custom', to: 'account' }, { to: 'account' },
    { role: 'manager', to: 'account', perms: { appDiversions: 0 }, expected: 0 }
  );
  expect(require('path').basename(migrationPath)).toMatch(/^\d{13,}-.+\.js$/);
  const updateMany = jest.spyOn(Membership, 'updateMany')
    .mockImplementation(async (filter, update, options) => {
      expect(options).toEqual({ upsert: false });
      if (update.$unset) {
        expect(filter).toEqual({});
        expect(update.$unset).toHaveProperty(['perms.appDiversions']);
        for (const row of rows) delete row.perms?.appDiversions;
        return;
      }
      expect(filter['perms.appDiversions']).toEqual({ $exists: false });
      for (const row of rows) {
        if (row.role === filter.role && row.to === filter.to &&
            !('appDiversions' in (row.perms || {}))) {
          row.perms ??= {};
          row.perms.appDiversions = update.$set['perms.appDiversions'];
        }
      }
    });
  for (let i = 1; i <= 2; i++) {
    await migration.up();
    expect(updateMany).toHaveBeenCalledTimes(7 * i);
    for (const row of rows) expect(row.perms?.appDiversions).toBe(row.expected);
  }
  await migration.down();
  for (const row of rows) expect(row.perms || {}).not.toHaveProperty('appDiversions');
});

test('wrong account hides organization before checking grants', async () => {
  user.defaultAccount._id = id();
  expect(await request()).toEqual(failure(404, 'NOT_FOUND'));
  expect(allowed).not.toHaveBeenCalled();
});
test('unknown routes and methods', async () => {
  expect(await request('PATCH', one)).toEqual(failure(404, 'NOT_FOUND'));
  expect(await request('GET', '/devices/unknown')).toEqual(failure(404, 'NOT_FOUND'));
});
test('valid tunnel must resolve the selected local endpoint', async () => {
  const egress = { kind: 'tunnel', tunnel: id(), side: 'B' };
  tunnels.findOne.mockResolvedValue({ deviceB: device, interfaceB: inventory.interfaces[0]._id });
  expect(await post({ ...draft, egress })).toMatchObject({ status: 201, body: { egress } });
  expect(tunnels.findOne.mock.calls[0][0]).toEqual({ org, _id: egress.tunnel });
  tunnels.findOne.mockResolvedValue({ deviceB: id(), interfaceB: inventory.interfaces[0]._id });
  expect(await post({ ...draft, egress })).toEqual(failure(409, 'TARGET_UNAVAILABLE', 'egress'));
});
test('defaults and canonical prefixes', async () => {
  const body = {
    ...draft,
    name: ' Monitor ',
    match: { ...draft.match, source: '0.0.0.0/0', destination: '192.0.2.1/32' },
    egress: { kind: 'underlay' }
  };
  delete body.enabled;
  expect(await post(body)).toMatchObject({
    status: 201, body: { enabled: false, name: 'monitor', revision: 1 }
  });
});
test('replacement losing the atomic update race returns conflict', async () => {
  const path = '/' + (await post()).body._id;
  model.findOneAndUpdate.mockReturnValue(null);
  expect(await request('PUT', path, { ...draft, revision: 1 }))
    .toEqual(failure(409, 'REVISION_CONFLICT', 'revision'));
});
test.each(['limit=101', 'limit=0', 'device=bad', 'revision=1', 'limit=2&limit=3'])(
  'invalid list parameter %s', async extra => {
    expect(await request('GET', '/', undefined, 'org=' + org + '&' + extra))
      .toEqual(failure(400, 'BAD_REQUEST', extra.split('=')[0]));
  });

test.each([true, false])('create and delete with enabled=%s', async enabled => {
  const created = await post({ ...draft, enabled });
  expect(created.status).toBe(201);
  const bump = generations.findOneAndUpdate;
  expect(bump).toHaveBeenCalledTimes(Number(enabled));
  if (enabled) {
    expect(bump).toHaveBeenCalledWith({ org, device }, {
      $inc: { generation: 1 },
      $set: { state: 'pending', errorCode: null, observed: null, rolledBack: null }
    }, { upsert: true, new: true, session });
  }
  bump.mockClear();
  const result = await request('DELETE', '/' + created.body._id, undefined,
    'org=' + org + '&revision=1');
  expect(result.status).toBe(204);
  expect(bump).toHaveBeenCalledTimes(Number(enabled));
});

test.each([[false, false], [true, false], [false, true], [true, true]])(
  'replace enabled=%s with enabled=%s', async (before, enabled) => {
    const created = await post({ ...draft, enabled: before });
    generations.findOneAndUpdate.mockClear();
    const result = await request('PUT', '/' + created.body._id, {
      ...draft, name: 'changed', enabled, revision: 1
    });
    expect(result.status).toBe(200);
    expect(generations.findOneAndUpdate).toHaveBeenCalledTimes(Number(before || enabled));
    expect(model.findOneAndUpdate.mock.calls[0][2].session).toBe(session);
  });

test('transaction failure ends the session and returns unavailable', async () => {
  session.withTransaction.mockRejectedValue(new Error());
  expect(await post()).toEqual(failure(503, 'SERVICE_UNAVAILABLE'));
  expect(session.endSession).toHaveBeenCalledTimes(1);
});

test.each([6, 7])('status filters observation at generation %i', async generation => {
  const observed = {
    generation,
    policies: [{ id: id(), revision: 2 }],
    checkedAt: new Date().toISOString()
  };
  const record = { generation: 7, state: 'error', errorCode: 'MISMATCH' };
  generations.findOne.mockResolvedValue({ ...record, observed });
  expect((await request('GET', statusPath)).body).toEqual({
    ...record, device, saved: [], observed: generation === 7 ? observed : null
  });
  expect(generations.findOne).toHaveBeenCalledWith({ org, device });
});
