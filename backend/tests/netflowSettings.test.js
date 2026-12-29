/** @jest-environment node */
const express = require('express');
const { Types: { ObjectId } } = require('mongoose');

jest.mock('../mongoConns.js', () => {
  const main = require('mongoose').createConnection();
  return () => ({ getMainDB: () => main });
});
jest.mock('../configs', () => () => ({
  get: key => key === 'restUiUrl' ? ['https://localhost'] : false
}));
jest.mock('../models/accesstokens', () => ({ updateMany: jest.fn() }));
jest.mock('../logging/logging', () => () => ({ error: jest.fn() }));
jest.mock('../utils/deviceQueue', () => { throw new Error('Unexpected device queue import'); });

const router = require('../routes/netflow');
const Service = require('../services/NetflowService');
const Settings = require('../models/netflowSettings');
const { preDefinedPermissions, membership: Membership } = require('../models/membership');
const migrationPath = require.resolve('../migrations/1796100000000-add_netflow_permissions');
const migration = require(migrationPath);

const id = () => new ObjectId().toString();
const org = id();
const account = id();
const device = id();
const path = '/devices/' + device + '/settings';
const draft = {
  enabled: false, collectorIp: '192.0.2.10', collectorPort: 2055, version: 9, revision: 0
};
const defaults = {
  ...draft,
  collectorIp: null,
  state: 'unconfigured',
  appliedRevision: 0,
  checkedAt: null,
  leaseUntil: null,
  errorCode: null
};

let fetchAdvertisement, allowlist;
let server, user, enabled, row, model, devices, organizations, find;
beforeEach(async () => {
  user = { _id: id(), defaultAccount: { _id: account }, defaultOrg: { _id: org, group: 'old' } };
  enabled = true;
  fetchAdvertisement = jest.fn().mockResolvedValue(null);
  allowlist = [];
  row = null;
  find = jest.spyOn(Membership, 'find')
    .mockResolvedValue([new Membership({ perms: { netflow: 5 } })]);
  organizations = { findById: jest.fn().mockResolvedValue({ account, group: 'real' }) };
  devices = {
    findOne: jest.fn(async q =>
      q.org === org && q._id === device ? { _id: device, machineId: 'edge' } : null)
  };
  model = {
    findOne: jest.fn(async () => row),
    create: jest.fn(async data => {
      if (row) throw Object.assign(new Error(), { code: 11000 });
      row = new Settings(data).toObject();
      return row;
    }),
    findOneAndUpdate: jest.fn(async (query, update) => {
      if (row?.revision !== query.revision) return null;
      Object.assign(row, update.$set);
      row.revision += update.$inc.revision;
      for (const key of Object.keys(update.$unset)) delete row[key];
      return row;
    })
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = user;
    next();
  });
  app.use(router({
    service: new Service({ model, devices, fetchAdvertisement, allowlist }),
    organizations,
    isEnabled: () => enabled
  }));
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
});
afterEach(async () => {
  jest.restoreAllMocks();
  await new Promise(resolve => server.close(resolve));
});

async function request (method = 'GET', body, url = path, type = 'application/json') {
  const response = await fetch('http://127.0.0.1:' + server.address().port + url, {
    method, headers: { 'Content-Type': type, Connection: 'close' }, body: JSON.stringify(body)
  });
  return { status: response.status, body: method === 'HEAD' ? null : await response.json() };
}

test('PUT rejects malformed JSON with a structured error', async () => {
  const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Connection: 'close' },
    body: '{"enabled":'
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ code: 'BAD_REQUEST', field: null });
});

test('JWT guard precedes gate and disabled routes never access storage', async () => {
  enabled = false;
  for (const method of ['GET', 'PUT', 'DELETE', 'POST', 'HEAD', 'OPTIONS']) {
    expect((await request(method)).status).toBe(404);
  }
  expect((await request('GET', undefined, '/flows')).status).toBe(404);
  user = null;
  expect((await request()).status).toBe(401);
  expect(organizations.findById).not.toHaveBeenCalled();
  expect(find).not.toHaveBeenCalled();
  expect(devices.findOne).not.toHaveBeenCalled();
});

test('unsupported methods and paths stay hidden', async () => {
  for (const method of ['HEAD', 'OPTIONS', 'DELETE', 'POST', 'PATCH']) {
    expect((await request(method)).status).toBe(404);
  }
  for (const name of ['Settings']) {
    expect((await request('GET', undefined, path.replace('settings', name))).status).toBe(404);
  }
  // /flows is a valid path once P2-1b is mounted; it is covered by netflowFlows.test.js.
});

test.each(['defaultAccount', 'defaultOrg'])('missing %s', async key => {
  delete user[key];
  expect((await request()).status).toBe(403);
});

test('rejects wrong account, missing grants and insufficient bits', async () => {
  organizations.findById.mockResolvedValueOnce({ account: id() }).mockResolvedValueOnce(null);
  expect((await request()).status).toBe(403);
  expect((await request()).status).toBe(403);
  expect(find).not.toHaveBeenCalled();
  for (const perms of [[], [{}], [{ netflow: 0 }], [{ netflow: 4 }]]) {
    find.mockResolvedValue(perms.map(p => new Membership({ perms: p })));
    expect((await request()).status).toBe(403);
  }
  find.mockResolvedValue([new Membership({ perms: { netflow: 1 } })]);
  expect((await request('PUT', draft)).status).toBe(403);
  expect((await request()).status).toBe(200);
  expect(find).toHaveBeenCalledWith({
    account,
    user: user._id,
    $or: [{ to: 'account' }, { to: 'group', group: 'real' },
      { to: 'organization', organization: org }]
  });
  expect(user.defaultOrg.group).toBe('old');
});

test('GET is scoped and does not create', async () => {
  expect(await request()).toEqual({ status: 200, body: defaults });
  expect(model.findOne).toHaveBeenCalledWith({ org, device });
  expect(model.create).not.toHaveBeenCalled();
});

test('rejects overrides, repeated query and wrong content type', async () => {
  for (const key of ['org', 'account', 'extra']) {
    expect((await request('PUT', { ...draft, [key]: id() })).status).toBe(400);
    const url = path + '?' + key + '=1&' + key + '=2';
    expect((await request('GET', undefined, url)).status).toBe(400);
  }
  expect((await request('PUT', draft, path, 'text/plain')).status).toBe(415);
  expect((await request('PUT', {})).status).toBe(400);
});

test.each([
  ['collectorPort', 0, 'INVALID_PORT'], ['collectorPort', 65536, 'INVALID_PORT'],
  ['collectorPort', 1.2, 'INVALID_PORT'], ['version', 8, 'UNSUPPORTED_VERSION'],
  ['collectorIp', '192.0.02.1', 'BAD_REQUEST'], ['collectorIp', '224.0.0.1', 'BAD_REQUEST'],
  ['enabled', 'false', 'BAD_REQUEST'], ['revision', -1, 'BAD_REQUEST']
])('invalid %s %s', async (field, value, code) => {
  expect(await request('PUT', { ...draft, [field]: value })).toEqual({
    status: 400, body: { code, field }
  });
  expect(model.create).not.toHaveBeenCalled();
});

test('enablement is unavailable', async () => {
  expect(await request('PUT', { ...draft, enabled: true })).toEqual({
    status: 409, body: { code: 'EXPORT_UNAVAILABLE', field: null }
  });
  expect(model.create).not.toHaveBeenCalled();
});

describe('export capability', () => {
  const builds = { agentBuild: 'agent-1', vppBuild: 'vpp-1' };
  const ad = { ...builds, contract: 1, versions: [10] };
  const body = { ...draft, enabled: true, version: 10 };

  beforeEach(() => {
    allowlist.push({ ...builds, version: 10 });
    fetchAdvertisement.mockResolvedValue(ad);
  });

  async function unavailable (revision = 0) {
    expect(await request('PUT', { ...body, revision })).toEqual({
      status: 409, body: { code: 'EXPORT_UNAVAILABLE', field: null }
    });
    expect(model.create).not.toHaveBeenCalled();
    expect(model.findOneAndUpdate).not.toHaveBeenCalled();
  }

  test('creates enabled settings for an accepted build', async () => {
    expect((await request('PUT', body)).status).toBe(200);
    expect(row).toMatchObject({ ...body, revision: 1, state: 'pending' });
    expect(fetchAdvertisement).toHaveBeenCalledWith('edge');
    expect(devices.findOne).toHaveBeenCalledWith({ _id: device, org }, { _id: 1, machineId: 1 });
  });

  test('enables an existing draft with a session advertisement', async () => {
    await request('PUT', draft);
    fetchAdvertisement.mockResolvedValue({ netflow: ad });
    expect(await request('PUT', { ...body, revision: 1 })).toMatchObject({
      status: 200, body: { enabled: true, revision: 2 }
    });
    expect(row).toMatchObject({ enabled: true, revision: 2, state: 'pending' });
  });

  test.each([null, { ...ad, contract: 2 }, { ...ad, versions: [9] }])(
    'rejects unavailable or incompatible advertisement %j', async value => {
      fetchAdvertisement.mockResolvedValue(value);
      await unavailable();
    });

  test('rejects an unlisted tuple', async () => {
    allowlist.length = 0;
    await unavailable(1);
  });

  test('rejects sender failures', async () => {
    fetchAdvertisement.mockRejectedValue(new Error());
    await unavailable();
  });

  test('requires a machine ID before contacting the sender', async () => {
    devices.findOne.mockResolvedValue({ _id: device });
    await unavailable();
    expect(fetchAdvertisement).not.toHaveBeenCalled();
  });

  test('disabled drafts skip the sender', async () => {
    fetchAdvertisement.mockRejectedValue(new Error());
    expect((await request('PUT', draft)).status).toBe(200);
    expect(fetchAdvertisement).not.toHaveBeenCalled();
  });
});

test('disabled draft creates once and updates atomically, retaining observation', async () => {
  const conflict = { status: 409, body: { code: 'REVISION_CONFLICT', field: null } };
  const saved = { ...defaults, ...draft, revision: 1, state: 'pending' };
  expect(await request('PUT', draft)).toEqual({ status: 200, body: saved });
  expect(model.create).toHaveBeenCalledWith(expect.objectContaining({ org, device }));
  expect(await request('PUT', draft)).toEqual(conflict);
  const checkedAt = new Date();
  Object.assign(row, {
    checkedAt, appliedRevision: 1, state: 'error', errorCode: 'X', leaseUntil: checkedAt
  });
  const update = { ...draft, revision: 1, version: 10 };
  const result = await request('PUT', update);
  expect(result).toEqual({
    status: 200,
    body: {
      ...saved, revision: 2, version: 10, checkedAt: checkedAt.toISOString(), appliedRevision: 1
    }
  });
  expect(model.findOneAndUpdate.mock.calls[0][0]).toEqual({ org, device, revision: 1 });
  expect(await request()).toEqual(result);
  expect(await request('PUT', update)).toEqual(conflict);
});

test('malformed, unknown and foreign device IDs', async () => {
  const foreign = id();
  devices.findOne.mockImplementation(async q => q._id === foreign && q.org !== org ? {} : null);
  for (const value of ['invalid', id(), foreign]) {
    const url = path.replace(device, value);
    expect((await request('PUT', draft, url)).status).toBe(value === 'invalid' ? 400 : 404);
  }
  expect(model.create).not.toHaveBeenCalled();
});

test('storage failures are unavailable', async () => {
  model.findOne.mockRejectedValue(new Error());
  expect((await request()).status).toBe(503);
});

test('settings collection and index', () => {
  expect(Settings.collection.name).toBe('netflowSettings');
  expect(Settings.schema.indexes()).toEqual([
    [{ org: 1, device: 1 }, expect.objectContaining({ unique: true })]
  ]);
});

test('migration grants only valid predefined combinations once and rolls back', async () => {
  const masks = {
    none: 0,
    account_owner: 5,
    account_manager: 5,
    account_viewer: 1,
    group_manager: 5,
    group_viewer: 1,
    organization_manager: 5,
    organization_viewer: 1
  };
  const rows = [];
  for (const [name, mask] of Object.entries(masks)) {
    expect(preDefinedPermissions[name].netflow).toBe(mask);
    if (name === 'none') continue;
    const [to, role] = name.split('_');
    rows.push({ role, to, perms: {}, expected: mask });
  }
  rows.push(
    { role: 'owner', to: 'group' }, { role: 'owner', to: 'organization' },
    { role: 'viewer', to: 'invalid' }, { role: 'unknown', to: 'group' },
    { role: 'custom', to: 'account' }, { to: 'account' },
    { role: 'manager', to: 'account', perms: { netflow: 0 }, expected: 0 }
  );
  expect(require('path').basename(migrationPath)).toMatch(/^\d{13,}-.+\.js$/);
  const updateMany = jest.spyOn(Membership, 'updateMany')
    .mockImplementation(async (filter, update, options) => {
      expect(options).toEqual({ upsert: false });
      if (update.$unset) {
        expect(filter).toEqual({});
        expect(update.$unset).toHaveProperty(['perms.netflow']);
        for (const row of rows) delete row.perms?.netflow;
        return;
      }
      expect(filter['perms.netflow']).toEqual({ $exists: false });
      for (const row of rows) {
        if (row.role === filter.role && row.to === filter.to && !('netflow' in (row.perms || {}))) {
          row.perms ??= {};
          row.perms.netflow = update.$set['perms.netflow'];
        }
      }
    });
  for (let i = 1; i <= 2; i++) {
    await migration.up();
    expect(updateMany).toHaveBeenCalledTimes(7 * i);
    for (const row of rows) expect(row.perms?.netflow).toBe(row.expected);
  }
  await migration.down();
  for (const row of rows) expect(row.perms || {}).not.toHaveProperty('netflow');
});

test('settings service has no dispatch or queue dependencies', () => {
  const source = require('fs').readFileSync(require.resolve('../services/NetflowService'), 'utf8');
  expect(source).not.toMatch(/require\s*\([^)]*(broker|dispatch|deviceQueue|deviceJobs)/i);
});
