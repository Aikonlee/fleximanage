/** @jest-environment node */
jest.mock('passport-local-mongoose', () => ({ default: jest.fn() }));
jest.mock('../models/linkMonitors', () => ({ exists: jest.fn() }));
jest.mock('cidr-tools', () => ({
  overlapCidr: jest.fn(() => false),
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
jest.mock('../deviceLogic/validators', () => ({
  validateDevice: jest.fn(async () => ({ valid: true })),
  validateDhcpConfig: jest.fn(() => ({ valid: true })),
  validateStaticRoute: jest.fn(() => ({ valid: true })),
  validateQOSPolicy: jest.fn(() => ({ valid: true })),
  isLocalOrBroadcastAddress: jest.fn(() => false)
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
const LinkMonitors = require('../models/linkMonitors');
const { ObjectId } = require('mongoose').Types;
const { devices } = require('../models/devices');
const tunnelsModel = require('../models/tunnels');
const pathLabelsModel = require('../models/pathlabels');
const Vrrp = require('../models/vrrp');
const DevicesService = require('../services/DevicesService');

const orgId = '507f1f77bcf86cd799439011';
const deviceId = '507f1f77bcf86cd799439022';
const ifaceId = '507f1f77bcf86cd799439033';
const user = { _id: 'user-1', role: 'owner' };
const monitorId = '507f1f77bcf86cd799439044';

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

function makeStoredDevice (linkMonitor = null) {
  return {
    _id: deviceId,
    applications: [],
    name: 'edge-1',
    machineId: 'machine-1',
    org: { _id: orgId, vxlanPort: 4789 },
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
        linkMonitor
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
  getAccessTokenOrgList.mockResolvedValue([orgId]);
  jest.spyOn(tunnelsModel, 'find').mockImplementation(() => chainQuery([]));
  jest.spyOn(pathLabelsModel, 'find').mockImplementation(() => chainQuery([]));
  jest.spyOn(Vrrp, 'aggregate').mockImplementation(() => chainQuery([]));
});

afterEach(() => {
  jest.restoreAllMocks();
});

test.each([monitorId, null])('devicesIdGET returns linkMonitor %s', async (id) => {
  const stored = makeStoredDevice(id && new ObjectId(id));
  jest.spyOn(devices, 'findOne').mockImplementation(() => chainQuery(stored));
  const result = await DevicesService.devicesIdGET({ id: deviceId }, { user });
  expect(result).toMatchObject({ code: 200 });
  expect(result.payload[0].interfaces[0].linkMonitor).toBe(id);
});

async function putInterfaces (stored, interfaces) {
  jest.spyOn(devices, 'findOne').mockImplementation(() => chainQuery(stored));
  jest.spyOn(devices, 'findOneAndUpdate').mockImplementation((filter, update) =>
    chainQuery({ ...stored, ...update.$set }));
  return DevicesService.devicesIdPUT(
    { id: deviceId, name: stored.name, interfaces, bgp: stored.bgp },
    { user, server: 'https://localhost:3443' },
    { setHeader: jest.fn() }
  );
}

test('devicesIdPUT checks a shared monitor once and returns both bindings', async () => {
  const stored = makeStoredDevice();
  stored.interfaces.push({
    ...stored.interfaces[0], _id: '507f1f77bcf86cd799439055', devId: 'eth1', name: 'eth1'
  });
  LinkMonitors.exists.mockResolvedValueOnce({ _id: monitorId });
  const result = await putInterfaces(stored, stored.interfaces.map((iface, index) => ({
    ...iface, linkMonitor: index ? new ObjectId(monitorId) : monitorId
  })));
  expect(result).toMatchObject({ code: 200 });
  expect(LinkMonitors.exists).toHaveBeenCalledTimes(1);
  expect(LinkMonitors.exists).toHaveBeenCalledWith({ _id: monitorId, org: { $in: [orgId] } });
  const saved = devices.findOneAndUpdate.mock.calls[0][1].$set.interfaces;
  expect(saved.map(i => i.linkMonitor.toString())).toEqual([monitorId, monitorId]);
  expect(result.payload.interfaces.map(i => i.linkMonitor)).toEqual([monitorId, monitorId]);
});

test.each([
  ['WAN', monitorId, 'Link monitor not found'],
  ['WAN', 'invalid', 'Link monitor not found'],
  ['LAN', monitorId, 'Link monitor can only be bound to a WAN interface']
])('devicesIdPUT rejects invalid %s binding %s', async (type, linkMonitor, error) => {
  const stored = makeStoredDevice();
  LinkMonitors.exists.mockResolvedValue(null);
  const result = await putInterfaces(stored, [{ ...stored.interfaces[0], type, linkMonitor }]);
  expect(result.code).toBe(400);
  expect(result.error).toBe(error);
  expect(devices.findOneAndUpdate).not.toHaveBeenCalled();
});

test.each([[false, monitorId], [true, '']])(
  'devicesIdPUT clears the binding when isAssigned=%s and linkMonitor=%s',
  async (isAssigned, linkMonitor) => {
    const stored = makeStoredDevice(monitorId);
    const result = await putInterfaces(stored, [{
      ...stored.interfaces[0], isAssigned, linkMonitor
    }]);
    expect(result).toMatchObject({ code: 200 });
    expect(devices.findOneAndUpdate.mock.calls[0][1].$set.interfaces[0].linkMonitor).toBeNull();
    expect(result.payload.interfaces[0].linkMonitor).toBeNull();
    expect(LinkMonitors.exists).not.toHaveBeenCalled();
  }
);
