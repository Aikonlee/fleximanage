/** @jest-environment node */
jest.mock('passport-local-mongoose', () => ({ default: jest.fn() }));
jest.mock('../models/linkMonitors', () => ({ exists: jest.fn() }));
jest.mock('cidr-tools', () => ({
  overlapCidr: (left, right) => {
    const ipaddr = require('ipaddr.js');
    const [a, prefixA] = ipaddr.parseCIDR(left);
    const [b, prefixB] = ipaddr.parseCIDR(right);
    return a.match(b, Math.min(prefixA, prefixB));
  },
  normalizeCidr: jest.fn((v) => v)
}));
jest.mock('../utils/membershipUtils', () => ({
  getAccessTokenOrgList: jest.fn(),
  getUserOrganizations: jest.fn(),
  getUserOrgByID: jest.fn(),
  orgUpdateFromNull: jest.fn()
}));

const mockQueueApi = () => {
  const store = {};
  return new Proxy(store, {
    get (target, prop) {
      if (prop === 'then') return undefined;
      if (!Object.prototype.hasOwnProperty.call(target, prop)) {
        target[prop] = jest.fn();
      }
      return target[prop];
    }
  });
};

jest.mock('../utils/deviceQueue', () => () => mockQueueApi());
jest.mock('../periodic/deviceStatus', () => () => ({
  getDeviceStatus: jest.fn(() => ({ state: 'running' }))
}));
jest.mock('../periodic/statusesInDb', () => () => ({
  isStatusesInDbEnabled: jest.fn(() => false),
  updateDevicesStatuses: jest.fn(async () => {})
}));
const mockSend = jest.fn();
jest.mock('../websocket/Connections', () => () => ({
  deviceSendMessage: mockSend,
  isConnected: jest.fn(() => true),
  deviceDisconnect: jest.fn(),
  devices: { updateDeviceInfo: jest.fn() }
}));
jest.mock('../logging/logging', () => () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
  verbose: jest.fn()
}));
jest.mock('redis', () => ({
  createClient: jest.fn(() => ({
    on: jest.fn(),
    auth: jest.fn(),
    quit: jest.fn(),
    connect: jest.fn()
  }))
}));
jest.mock('../deviceLogic/publicAddressLimiter', () => ({
  isBlocked: jest.fn(async () => false)
}));
jest.mock('../deviceLogic/dispatcher', () => ({
  apply: jest.fn(async () => ({ ids: [] }))
}));
jest.mock('../utils/orgUtils', () => ({
  getAllOrganizationBGPDevices: jest.fn(async () => []),
  checkLanOverlappingWith: jest.fn(async () => [])
}));
jest.mock('../applicationLogic/applications', () => () => ({
  getApplicationSubnets: jest.fn(async () => [])
}));
jest.mock('../deviceLogic/events', () => ({
  activatePendingTunnelsOfDevice: jest.fn(async () => {}),
  releasePublicAddrLimiterBlockage: jest.fn(async () => false)
}));
jest.mock('../mongoConns.js', () => {
  const mongoose = require('mongoose');
  const main = mongoose.createConnection();
  const analytics = mongoose.createConnection();
  const vpn = mongoose.createConnection();
  const safeConn = (conn) => ({
    model: (name, schema) => conn.models[name] || conn.model(name, schema)
  });
  const session = { endSession: jest.fn() };
  return () => ({
    getMainDB: () => safeConn(main),
    getAnalyticsDB: () => safeConn(analytics),
    getVpnDB: () => safeConn(vpn),
    mainDBwithTransaction: jest.fn(async (fn) => {
      await fn(session);
      return session;
    })
  });
});

const { getAccessTokenOrgList } = require('../utils/membershipUtils');
const dispatcher = require('../deviceLogic/dispatcher');
const { devices } = require('../models/devices');
const tunnelsModel = require('../models/tunnels');
const pathLabelsModel = require('../models/pathlabels');
const Vrrp = require('../models/vrrp');
const DevicesService = require('../services/DevicesService');

const orgId = '507f1f77bcf86cd799439011';
const deviceId = '507f1f77bcf86cd799439022';
const ifaceId = '507f1f77bcf86cd799439033';
const user = { _id: 'user-1', role: 'owner' };

function chainQuery (value) {
  const q = {
    session () { return q; },
    populate () { return q; },
    lean () { return Promise.resolve(value); },
    allowDiskUse () { return Promise.resolve(value); },
    then (resolve, reject) { return Promise.resolve(value).then(resolve, reject); }
  };
  return q;
}

function makeStoredDevice () {
  return {
    _id: deviceId,
    applications: [],
    name: 'edge-1',
    machineId: 'machine-1',
    org: { _id: orgId, vxlanPort: 4789, tunnelRange: '10.100.0.0' },
    isApproved: true,
    versions: { agent: '6.5.0' },
    policies: {
      firewall: { toObject: () => ({}) }
    },
    firewall: { rules: [] },
    interfaces: [
      {
        _id: ifaceId,
        devId: 'eth0',
        name: 'eth0',
        type: 'WAN',
        isAssigned: true,
        dhcp: 'no',
        IPv4: '10.0.1.1',
        IPv4Mask: '24',
        gateway: '10.0.1.254',
        routing: 'NONE',
        dnsServers: ['1.1.1.1'],
        dnsDomains: [],
        pathlabels: [],
        metric: 10
      },
      {
        _id: '507f1f77bcf86cd799439055',
        devId: 'eth1',
        name: 'eth1',
        type: 'LAN',
        gateway: '',
        isAssigned: true,
        dhcp: 'no',
        IPv4: '192.168.1.1',
        IPv4Mask: '24',
        routing: 'NONE',
        pathlabels: []
      }
    ],
    staticroutes: [],
    dhcp: [],
    bgp: { enable: false },
    ospf: { routerId: '1.1.1.1', helloInterval: 10, deadInterval: 40, redistributeBgp: true },
    toObject () { return { ...this }; }
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(tunnelsModel, 'aggregate').mockImplementation(() => chainQuery([]));
  getAccessTokenOrgList.mockResolvedValue([orgId]);
  jest.spyOn(tunnelsModel, 'find').mockImplementation(() => chainQuery([]));
  jest.spyOn(pathLabelsModel, 'find').mockImplementation(() => chainQuery([]));
  jest.spyOn(Vrrp, 'aggregate').mockImplementation(() => chainQuery([]));
});

afterEach(() => {
  jest.restoreAllMocks();
});

const neighbor = { ip: '192.0.2.2', remoteASN: '65002', sendCommunity: true };
const bgp = { enable: true, routerId: '192.0.2.1', localASN: '65001' };

async function put (stored, body) {
  jest.spyOn(devices, 'findOne').mockImplementation(() => chainQuery(stored));
  jest.spyOn(devices, 'findOneAndUpdate').mockImplementation((filter, update) =>
    chainQuery({ ...stored, ...update.$set }));
  return DevicesService.devicesIdPUT(
    { id: deviceId, ...body },
    { user, server: 'https://localhost:3443' },
    { setHeader: jest.fn() }
  );
}

test('BGP-only PUT persists and dispatches the secret but redacts the response', async () => {
  const stored = makeStoredDevice();
  const config = { ...bgp, neighbors: [{ ...neighbor, password: 'secret' }] };
  const result = await put(stored, { bgp: config });
  expect(result).toMatchObject({ code: 200 });
  expect(devices.findOneAndUpdate).toHaveBeenCalledWith(expect.anything(),
    expect.objectContaining({ $set: expect.objectContaining({ bgp: config }) }),
    expect.objectContaining({ runValidators: true }));
  expect(dispatcher.apply).toHaveBeenCalledWith([stored], 'modify', user,
    expect.objectContaining({ newDevice: expect.objectContaining({ bgp: config }) }));
  expect(stored.bgp.enable).toBe(false);
  expect(result.payload.bgp).toEqual({
    ...bgp, neighbors: [{ ...neighbor, passwordConfigured: true }]
  });
});

test('GET reports whether a password exists without returning it', async () => {
  const stored = makeStoredDevice();
  stored.bgp = {
    ...bgp, neighbors: [{ ...neighbor, password: 'secret' }, { ip: '192.0.2.3', password: '' }]
  };
  jest.spyOn(devices, 'findOne').mockImplementation(() => chainQuery(stored));
  const result = await DevicesService.devicesIdGET({ id: deviceId }, { user });
  expect(result.payload[0].bgp.neighbors).toEqual([
    { ...neighbor, passwordConfigured: true }, { ip: '192.0.2.3', passwordConfigured: false }
  ]);
});

test.each([
  [{}, 'secret'],
  [{ password: '' }, 'secret'],
  [{ _id: ifaceId, ip: '192.0.2.4' }, 'secret'],
  [{ password: 'replacement' }, 'replacement'],
  [{ remoteASN: '65003' }, '']
])('PUT handles neighbor credentials for %j', async (changes, expected) => {
  const stored = makeStoredDevice();
  stored.bgp = { ...bgp, neighbors: [{ ...neighbor, _id: ifaceId, password: 'secret' }] };
  const incoming = { ...neighbor, ...changes };
  const result = await put(stored, { bgp: { ...bgp, neighbors: [incoming] } });
  expect(result).toMatchObject({ code: 200 });
  expect(devices.findOneAndUpdate.mock.calls[0][1].$set.bgp.neighbors[0].password).toBe(expected);
});

test('interface BGP routing without BGP settings returns 400', async () => {
  const stored = makeStoredDevice();
  const result = await put(stored, {
    interfaces: stored.interfaces.map(i => ({ ...i, routing: 'BGP' }))
  });
  expect(result).toMatchObject({ code: 400, error: expect.stringContaining('BGP is disabled') });
  expect(devices.findOneAndUpdate).not.toHaveBeenCalled();
});

test('PUT rejects a neighbor in the tunnel loopback range', async () => {
  const result = await put(makeStoredDevice(), {
    bgp: { ...bgp, neighbors: [{ ...neighbor, ip: '10.100.0.8' }] }
  });
  expect(result).toMatchObject({
    code: 400, error: expect.stringContaining('tunnel loopback range')
  });
  expect(devices.findOneAndUpdate).not.toHaveBeenCalled();
});
