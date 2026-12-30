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
const {
  ACCEPTED_BUILDS, parseAdvertisement, isAcceptedBuild
} = require('../netflow/acceptedBuilds');
const { membership: Membership } = require('../models/membership');

const id = () => new ObjectId().toString();
const org = id();
const account = id();
const device = id();
const path = '/devices/' + device + '/settings';

// The advertisement recorded on lab X-1 (final16, 2026-12-29) and in the tracker.
const advertisement = {
  netflow: { contract: 1, versions: [10], agentBuild: '6.6.7', vppBuild: '26.02-rc0' }
};
const draft = {
  enabled: false, collectorIp: '192.0.2.10', collectorPort: 2055, version: 10, revision: 0
};

let fetchAdvertisement, allowlist;
let server, user, row, model, devices, organizations;
beforeEach(async () => {
  user = { _id: id(), defaultAccount: { _id: account }, defaultOrg: { _id: org, group: 'old' } };
  fetchAdvertisement = jest.fn().mockResolvedValue(advertisement);
  allowlist = ACCEPTED_BUILDS;
  row = null;
  jest.spyOn(Membership, 'find')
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
  app.use((req, res, next) => { req.user = user; next(); });
  app.use(router({
    service: new Service({ model, devices, fetchAdvertisement, allowlist }),
    organizations,
    isEnabled: () => true
  }));
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
});
afterEach(async () => {
  jest.restoreAllMocks();
  await new Promise(resolve => server.close(resolve));
});

async function request (method = 'PUT', body) {
  const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
    method,
    headers: { 'Content-Type': 'application/json', Connection: 'close' },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

test('production allowlist carries exactly the verified final16 tuple', () => {
  expect(ACCEPTED_BUILDS).toHaveLength(1);
  expect(ACCEPTED_BUILDS[0]).toEqual({
    agentBuild: '6.6.7',
    vppBuild: '26.02-rc0',
    version: 10
  });
  expect(isAcceptedBuild({
    agentBuild: '6.6.7', vppBuild: '26.02-rc0', version: 10
  })).toBe(true);
});

test('parses and matches the X-1 advertisement shape', () => {
  const parsed = parseAdvertisement(advertisement);
  expect(parsed).toEqual({
    contract: 1,
    versions: [10],
    agentBuild: '6.6.7',
    vppBuild: '26.02-rc0'
  });
  expect(isAcceptedBuild({
    agentBuild: parsed.agentBuild,
    vppBuild: parsed.vppBuild,
    version: 10
  })).toBe(true);
});

test('enables version 10 when the device advertises the accepted tuple', async () => {
  const response = await request('PUT', { ...draft, enabled: true, revision: 0 });
  expect(response.status).toBe(200);
  expect(row).toMatchObject({ enabled: true, version: 10, revision: 1, state: 'pending' });
  expect(fetchAdvertisement).toHaveBeenCalledWith('edge');
});

test('refuses version 9 because the device advertises only 10', async () => {
  const response = await request('PUT', {
    ...draft, enabled: true, version: 9, revision: 0
  });
  expect(response.status).toBe(409);
  expect(response.body).toEqual({ code: 'EXPORT_UNAVAILABLE', field: null });
  expect(model.create).not.toHaveBeenCalled();
});

test('refuses a mutated agentBuild even with an otherwise valid advertisement', async () => {
  fetchAdvertisement.mockResolvedValue({
    netflow: { contract: 1, versions: [10], agentBuild: '6.6.8', vppBuild: '26.02-rc0' }
  });
  const response = await request('PUT', { ...draft, enabled: true, revision: 0 });
  expect(response.status).toBe(409);
  expect(response.body).toEqual({ code: 'EXPORT_UNAVAILABLE', field: null });
  expect(model.create).not.toHaveBeenCalled();
});

test('refuses a mutated vppBuild', async () => {
  fetchAdvertisement.mockResolvedValue({
    netflow: { contract: 1, versions: [10], agentBuild: '6.6.7', vppBuild: '26.02-rc1' }
  });
  const response = await request('PUT', { ...draft, enabled: true, revision: 0 });
  expect(response.status).toBe(409);
  expect(model.create).not.toHaveBeenCalled();
});

test('rejects malformed advertisements and duplicate wire versions', () => {
  expect(parseAdvertisement({
    netflow: { contract: 1, versions: [10, 10], agentBuild: 'a', vppBuild: 'b' }
  })).toBeNull();
  expect(parseAdvertisement({
    netflow: { contract: 1, versions: [10], agentBuild: 'a', vppBuild: 'b', extra: 1 }
  })).toBeNull();
  expect(parseAdvertisement({
    netflow: { contract: 2, versions: [10], agentBuild: 'a', vppBuild: 'b' }
  })).toBeNull();
  expect(parseAdvertisement(null)).toBeNull();
});
