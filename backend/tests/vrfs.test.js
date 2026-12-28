/** @jest-environment node */
const express = require('express');
const { Types: { ObjectId } } = require('mongoose');

jest.mock('../mongoConns.js', () => {
  const main = require('mongoose').createConnection();
  return () => ({ getMainDB: () => main });
});
jest.mock('../configs', () => () => ({
  get: key => ({ restUiUrl: ['https://localhost'], vrfCursorSecret: 'test' })[key] ?? false
}));
jest.mock('../models/accesstokens', () => ({ updateMany: jest.fn() }));
jest.mock('../logging/logging', () => () => ({ error: jest.fn() }));
jest.mock('../utils/deviceQueue', () => { throw new Error('Unexpected device queue import'); });

const router = require('../routes/vrfs');
const Service = require('../services/VrfsService');
const Policy = require('../models/vrfs');
const { preDefinedPermissions, membership: Membership } = require('../models/membership');
const migrationPath = require.resolve('../migrations/1796300000000-add_vrfs_permissions');
const migration = require(migrationPath);

const id = () => new ObjectId().toString();
const org = id();
const account = id();
const device = id();
const draft = {
  device,
  name: 'blue',
  vrfId: 1001,
  description: '',
  interfaces: [],
  subInterfaces: [],
  routes: [],
  exports: [],
  tunnels: [],
  policies: []
};
const statusPath = '/devices/' + device + '/status';
const one = '/' + id();
const endpoints = [
  ['GET', '/'], ['GET', one], ['GET', statusPath], ['POST', '/'], ['PUT', one], ['DELETE', one]
];
let session, generations;
let server, user, enabled, rows, model, inventory, allowed, permissions;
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
  permissions = jest.fn().mockResolvedValue({ vrfs: 15 });
  inventory = {
    interfaces: [
      { devId: 'lan0', isAssigned: true, type: 'TRUNK' },
      { devId: 'lan0.20', parentDevId: 'lan0', vlanTag: '20', isAssigned: true, type: 'LAN' }
    ]
  };
  const devices = {
    findOne: q => {
      const result = q.org === org && q._id === device ? inventory : null;
      return Object.assign(Promise.resolve(result), { lean: async () => result });
    }
  };
  const find = q => rows.find(r => String(r._id) === String(q._id) && String(r.org) === q.org &&
    (q.revision === undefined || q.revision === r.revision));
  model = {
    findOne: q => q['exports.to']
      ? rows.find(r => r.org === q.org && r.device === q.device &&
        r.exports.some(e => e.to === q['exports.to']))
      : find(q),
    create: jest.fn(async ([doc]) => {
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
    findOneAndDelete: jest.fn(q => {
      const row = find(q);
      if (row) rows.splice(rows.indexOf(row), 1);
      return row;
    }),
    find: (q, projection) => ({
      lean: () => rows.filter(r => r.org === q.org && r.device === q.device &&
        r._id !== q._id?.$ne).map(r => r.toObject()),
      sort: order => {
        expect(order).toEqual({ _id: 1 });
        const result = rows.filter(r => r.org === q.org && (!q.device || q.device === r.device) &&
          (!q._id || r._id > q._id.$gt))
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
    service: new Service({ model, devices, generationModel: generations })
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
  permissions.mockResolvedValue({ vrfs: 15 ^ bit });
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
  const put = () => request('PUT', path, { ...draft, name: 'green', revision: 1 });
  expect(await put()).toMatchObject({ status: 200, body: { name: 'green', revision: 2 } });
  expect(model.findOneAndUpdate.mock.calls[0][0]).toEqual({ org, _id: path.slice(1), revision: 1 });
  expect(await put()).toEqual(failure(409, 'REVISION_CONFLICT', 'revision'));
});
test('delete requires current revision', async () => {
  const path = '/' + (await post()).body._id;
  const remove = rev => request('DELETE', path, undefined, 'org=' + org + '&revision=' + rev);
  expect(await remove(2)).toEqual(failure(409, 'REVISION_CONFLICT', 'revision'));
  expect(await remove(1)).toEqual({ status: 204, body: null });
  expect(await request('GET', path)).toEqual(failure(404, 'NOT_FOUND'));
});
test('cursor pagination, binding, tampering and expiration', async () => {
  const first = await post();
  const second = await post({ ...draft, name: 'second', vrfId: 1002 });
  const page = (extra = '') => request('GET', '/', undefined, 'org=' + org + '&limit=1' + extra);
  const { items, nextCursor } = (await page()).body;
  expect(items).toEqual([
    { _id: first.body._id, name: draft.name, vrfId: draft.vrfId, device, revision: 1 }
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
    { org: 1, device: 1, name: 1 }, { org: 1, device: 1, vrfId: 1 },
    { org: 1, _id: 1 }, { org: 1, device: 1, _id: 1 }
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
    expect(preDefinedPermissions[name].vrfs).toBe(mask);
    if (name === 'none') continue;
    const [to, role] = name.split('_');
    rows.push({ role, to, perms: {}, expected: mask });
  }
  rows.push(
    { role: 'owner', to: 'group' }, { role: 'owner', to: 'organization' },
    { role: 'viewer', to: 'invalid' }, { role: 'unknown', to: 'group' },
    { role: 'custom', to: 'account' }, { to: 'account' },
    { role: 'manager', to: 'account', perms: { vrfs: 0 }, expected: 0 }
  );
  expect(require('path').basename(migrationPath)).toMatch(/^\d{13,}-.+\.js$/);
  const updateMany = jest.spyOn(Membership, 'updateMany')
    .mockImplementation(async (filter, update, options) => {
      expect(options).toEqual({ upsert: false });
      if (update.$unset) {
        expect(filter).toEqual({});
        expect(update.$unset).toHaveProperty(['perms.vrfs']);
        for (const row of rows) delete row.perms?.vrfs;
        return;
      }
      expect(filter['perms.vrfs']).toEqual({ $exists: false });
      for (const row of rows) {
        if (row.role === filter.role && row.to === filter.to &&
            !('vrfs' in (row.perms || {}))) {
          row.perms ??= {};
          row.perms.vrfs = update.$set['perms.vrfs'];
        }
      }
    });
  for (let i = 1; i <= 2; i++) {
    await migration.up();
    expect(updateMany).toHaveBeenCalledTimes(7 * i);
    for (const row of rows) expect(row.perms?.vrfs).toBe(row.expected);
  }
  await migration.down();
  for (const row of rows) expect(row.perms || {}).not.toHaveProperty('vrfs');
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

const route = { destination: '192.0.2.0/24', gateway: '10.0.0.1', interface: 'lan0', metric: 1 };
const leak = (to, prefix = route.destination) => ({ to, prefix });
const replace = (row, changes) => request('PUT', '/' + row._id, {
  ...draft, name: row.name, vrfId: row.vrfId, revision: row.revision, ...changes
});
test.each([
  ['unassigned port', 'interfaces', 0, { isAssigned: false }],
  ['WAN port', 'interfaces', 0, { type: 'WAN' }],
  ['NONE port', 'interfaces', 0, { type: 'NONE' }],
  ['unassigned VLAN child', 'subInterfaces', 1, { isAssigned: false }],
  ['VLAN child with NONE parent', 'subInterfaces', 0, { type: 'NONE' }]
])('rejects %s', async (_, field, index, changes) => {
  Object.assign(inventory.interfaces[index], changes);
  const key = field === 'interfaces' ? 'lan0' : 'lan0.20';
  expect(await post({ ...draft, [field]: [key] })).toEqual(failure(400, 'BAD_REQUEST', field));
});

test.each([
  ['name', 'GLOBAL'], ['name', ' default '], ['name', '1bad'],
  ['vrfId', 999], ['vrfId', 65536], ['vrfId', 1001.1], ['vrfId', '1001'],
  ['description', 3], ['revision', 1], ['unknown', true], ['org', org],
  ['tunnels', [{}]], ['policies', [{}]], ['interfaces', ['missing']],
  ['interfaces', ['lan0.20']], ['subInterfaces', ['lan0']], ['interfaces', [1]],
  ['interfaces', ['lan0', 'lan0']], ['subInterfaces', ['lan0.20', 'lan0:20']],
  ['routes', [route]], ['exports', [{ to: id(), prefix: '0.0.0.0/0' }]]
])('invalid %s %j', async (field, value) => {
  expect(await post({ ...draft, [field]: value })).toEqual(failure(400, 'BAD_REQUEST', field));
});
test.each([
  [{ ...route, destination: '192.0.2.1/24' }], [{ ...route, destination: '0.0.0.0/0' }],
  [{ ...route, extra: 1 }], [{ ...route, gateway: '0.0.0.0' }],
  [{ ...route, metric: '1' }], [route, route]
].map(routes => [routes]))('invalid routes %j', async routes => {
  expect(await post({ ...draft, interfaces: ['lan0'], routes }))
    .toEqual(failure(400, 'BAD_REQUEST', 'routes'));
});
test.each(['vrfId', 'device'])('frozen %s', async field => {
  expect(await replace((await post()).body, { [field]: field === 'device' ? id() : 1002 }))
    .toEqual(failure(400, 'BAD_REQUEST', field));
});
test.each([['name', 'NAME_CONFLICT'], ['vrfId', 'VRF_ID_CONFLICT']])(
  'duplicate %s', async (field, code) => {
    model.create.mockRejectedValue({ code: 11000, keyPattern: { org: 1, device: 1, [field]: 1 } });
    expect(await post()).toEqual(failure(409, code, field));
  });
test('VLAN canonicalization, binding conflict and in-use delete', async () => {
  const body = {
    ...draft, subInterfaces: ['lan0.20'], routes: [{ ...route, interface: 'lan0.20' }]
  };
  const created = await post(body);
  expect(created).toMatchObject({
    status: 201, body: { subInterfaces: ['lan0:20'], routes: [{ interface: 'lan0:20' }] }
  });
  expect(await post({ ...body, vrfId: 1002, name: 'red' }))
    .toEqual(failure(409, 'BINDING_CONFLICT', 'subInterfaces'));
  expect(await request('DELETE', '/' + created.body._id, undefined, 'revision=1'))
    .toEqual(failure(409, 'IN_USE', 'subInterfaces'));
});
test('export targets, cycles, overlap, duplicate paths and inbound delete', async () => {
  const a = (await post()).body;
  const b = (await post({ ...draft, name: 'b', vrfId: 1002, exports: [leak(a._id)] })).body;
  const invalid = failure(400, 'BAD_REQUEST', 'exports');
  expect(await replace(a, { exports: [leak(id())] })).toEqual(failure(404, 'NOT_FOUND'));
  expect(await replace(a, { exports: [leak(a._id)] })).toEqual(invalid);
  expect(await replace(a, { exports: [leak(b._id)] })).toEqual(invalid);
  const c = { ...draft, name: 'c', vrfId: 1003 };
  expect(await post({ ...c, exports: [leak(a._id), leak(b._id)] })).toEqual(invalid);
  expect(await post({ ...c, exports: [leak(a._id), leak(a._id, '192.0.2.0/25')] }))
    .toEqual(invalid);
  expect(await request('DELETE', '/' + a._id, undefined, 'revision=1'))
    .toEqual(failure(409, 'IN_USE', 'exports'));
});
test('device status before and after saving', async () => {
  const status = () => request('GET', statusPath);
  const empty = {
    device, generation: 0, saved: [], observed: null, state: 'applied', errorCode: null
  };
  expect(await status()).toEqual({ status: 200, body: empty });
  await post();
  expect(await status()).toEqual({
    status: 200, body: { ...empty, state: 'pending', saved: [{ vrfId: 1001, revision: 1 }] }
  });
  expect(await request('GET', '/devices/' + id() + '/status')).toEqual(failure(404, 'NOT_FOUND'));
});

test.each(['', 'a\u0000b', 'é'.repeat(65)])('schema rejects invalid key %j', async key => {
  await expect(new Policy({ ...draft, org, interfaces: [key] }).validate())
    .rejects.toMatchObject({ name: 'ValidationError' });
});
test('missing device and malformed detail identifier', async () => {
  expect(await post({ ...draft, device: id() })).toEqual(failure(404, 'NOT_FOUND'));
  expect(await request('GET', '/bad')).toEqual(failure(400, 'BAD_REQUEST', 'id'));
});
test('graph rejects a three-hop cycle across different prefixes', () => {
  const [a, b, c] = [id(), id(), id()];
  expect(Service.validateExports([
    { _id: a, exports: [leak(b)] },
    { _id: b, exports: [leak(c, '198.51.100.0/24')] },
    { _id: c, exports: [leak(a)] }
  ]).payload).toEqual({ code: 'BAD_REQUEST', field: 'exports' });
});

test('only successful mutations bump the fence in the write session', async () => {
  expect((await post({ ...draft, name: '' })).status).toBe(400);
  const row = (await post()).body;
  expect((await replace(row, {})).status).toBe(200);
  expect((await replace(row, {})).status).toBe(409);
  expect(generations.findOneAndUpdate).toHaveBeenCalledTimes(2);
  expect((await request('DELETE', '/' + row._id, undefined, 'revision=2')).status).toBe(204);
  expect(generations.findOneAndUpdate).toHaveBeenCalledTimes(3);
  for (const method of [model.create, model.findOneAndUpdate, model.findOneAndDelete]) {
    expect(method.mock.calls[0].slice(-1)[0].session).toBe(session);
  }
  expect(generations.findOneAndUpdate).toHaveBeenCalledWith({ org, device }, {
    $inc: { generation: 1 },
    $set: { state: 'pending', errorCode: null, observed: null, rolledBack: null }
  }, { upsert: true, new: true, session });
});

test('transaction failure closes session and returns unavailable', async () => {
  session.withTransaction.mockRejectedValue(new Error('abort failed'));
  expect(await post()).toEqual(failure(503, 'SERVICE_UNAVAILABLE'));
  expect(session.endSession).toHaveBeenCalled();
});

test('status exposes only the current observation', async () => {
  const observed = { generation: 7, tables: [1001], checkedAt: new Date().toISOString() };
  const record = { generation: 7, observed, state: 'applied', errorCode: null };
  generations.findOne.mockResolvedValue(record);
  expect((await request('GET', statusPath)).body).toEqual({ device, saved: [], ...record });
  Object.assign(record, { generation: 8, state: 'error', errorCode: 'TIMEOUT' });
  expect((await request('GET', statusPath)).body).toEqual({
    device, saved: [], ...record, observed: null
  });
});
