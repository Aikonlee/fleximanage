/** @jest-environment node */
jest.mock('express', () => ({
  Router: () => ({ get: jest.fn(), put: jest.fn() })
}));
jest.mock('../logging/logging', () => () => ({ error: jest.fn(), info: jest.fn() }));
jest.mock('../models/devices', () => ({ devices: { findOne: jest.fn() } }));
jest.mock('../authenticate', () => ({ verifyPermission: () => (req, res, next) => next() }));
jest.mock('../utils/membershipUtils', () => ({ getAccessTokenOrgList: jest.fn() }));
jest.mock('../deviceLogic/dispatcher', () => ({
  apply: jest.fn(),
  complete: jest.fn(),
  error: jest.fn()
}));

jest.resetModules();
const router = require('../routes/interfaces-routing');
const { devices } = require('../models/devices');
const { getAccessTokenOrgList } = require('../utils/membershipUtils');
const dispatcher = require('../deviceLogic/dispatcher');

const handlers = {};

beforeAll(() => {
  for (const method of ['get', 'put']) {
    expect(router[method]).toHaveBeenCalledTimes(1);
    const [, , handler] = router[method].mock.calls[0];
    expect(handler).toEqual(expect.any(Function));
    handlers[method] = handler;
  }
});

const org = '507f1f77bcf86cd799439011';
const otherOrg = '507f1f77bcf86cd799439012';
const clone = (value) => JSON.parse(JSON.stringify(value));

const makeDevice = (status = 'stopped') => {
  const interfaces = [
    { _id: 'iface-id', routing: 'NONE', ospf: { area: '0', keyId: '', key: '' } }
  ];
  interfaces.id = jest.fn((id) => interfaces.find((item) => item._id === id));
  return {
    _id: 'device-id',
    org,
    status,
    bgp: { enable: false },
    interfaces,
    toObject () {
      return clone({
        _id: this._id,
        org: this.org,
        status: this.status,
        bgp: this.bgp,
        interfaces: this.interfaces
      });
    },
    save: jest.fn(async function save () { return this; })
  };
};

const response = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() });
const request = (method, user = { defaultOrg: { _id: org } }, body) => ({
  params: { deviceId: 'device-id', interfaceId: 'iface-id' },
  query: {},
  user,
  body: body !== undefined ? body : (method === 'put' ? { protocol: 'none' } : {})
});

beforeEach(() => {
  jest.clearAllMocks();
  devices.findOne.mockResolvedValue(null);
  getAccessTokenOrgList.mockResolvedValue([org]);
  dispatcher.apply.mockResolvedValue(undefined);
});

for (const method of ['get', 'put']) {
  test(`${method.toUpperCase()} scopes device lookup to authorized organizations`, async () => {
    const res = response();
    await handlers[method](request(method), res);
    expect(devices.findOne).toHaveBeenCalledWith({ _id: 'device-id', org: { $in: [org] } });
    expect(res.status).toHaveBeenCalledWith(404);
    expect(dispatcher.apply).not.toHaveBeenCalled();
  });

  test(`${method.toUpperCase()} allows an accessible device`, async () => {
    const device = makeDevice('stopped');
    devices.findOne.mockResolvedValue(device);
    const res = response();
    await handlers[method](request(method), res);
    expect(res.status).toHaveBeenCalledWith(200);
    if (method === 'get') {
      expect(res.json).toHaveBeenCalledWith({
        routing: 'NONE',
        ospf: { area: '0', keyId: '', keyConfigured: false },
        bgp: { enable: false }
      });
    } else {
      expect(device.save).toHaveBeenCalledTimes(1);
      expect(dispatcher.apply).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith({
        message: 'Routing configuration updated successfully',
        routing: 'NONE',
        ospf: { area: '0', keyId: '', keyConfigured: false },
        bgp: { enable: false }
      });
    }
  });

  test(`${method.toUpperCase()} rejects access when no organization is authorized`, async () => {
    getAccessTokenOrgList.mockResolvedValue([]);
    const res = response();
    await handlers[method](request(method), res);
    expect(devices.findOne).toHaveBeenCalledWith({ _id: 'device-id', org: { $in: [] } });
    expect(res.status).toHaveBeenCalledWith(404);
  });
}

test('PUT checks modify-level organization access for access tokens', async () => {
  const req = request('put', { accessToken: true });
  req.query.org = otherOrg;
  await handlers.put(req, response());
  expect(getAccessTokenOrgList).toHaveBeenCalledWith(req.user, otherOrg, true, null, '', true);
});

test('PUT applies modify job via dispatcher for running devices', async () => {
  const device = makeDevice('running');
  devices.findOne.mockResolvedValue(device);
  const req = request('put', { _id: 'user-1', defaultOrg: { _id: org } }, {
    protocol: 'ospf',
    ospf: { area: '1', keyId: 'k1', key: 'secret' }
  });
  const res = response();

  await handlers.put(req, res);

  expect(device.save).toHaveBeenCalledTimes(1);
  expect(dispatcher.apply).toHaveBeenCalledTimes(1);
  const [preImages, action, user, payload] = dispatcher.apply.mock.calls[0];
  expect(action).toBe('modify');
  expect(user).toBe(req.user);
  expect(payload).toEqual({ org, newDevice: device });
  expect(preImages).toHaveLength(1);
  expect(preImages[0].interfaces[0].routing).toBe('NONE');
  expect(preImages[0].interfaces[0].ospf.area).toBe('0');
  expect(device.interfaces[0].routing).toBe('OSPF');
  expect(device.interfaces[0].ospf.area).toBe('1');
  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.json).toHaveBeenCalledWith({
    message: 'Routing configuration updated successfully',
    routing: 'OSPF',
    ospf: { area: '1', keyId: 'k1', keyConfigured: true },
    bgp: { enable: false }
  });
});

test('PUT rejects invalid routing protocols without dispatching', async () => {
  const req = request('put', undefined, { protocol: 'RIP' });
  const res = response();
  await handlers.put(req, res);
  expect(res.status).toHaveBeenCalledWith(400);
  expect(devices.findOne).not.toHaveBeenCalled();
  expect(dispatcher.apply).not.toHaveBeenCalled();
});
