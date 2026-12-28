/** @jest-environment node */
jest.mock('passport-local-mongoose', () => ({ default: jest.fn() }));
jest.mock('../models/linkMonitors', () => ({ exists: jest.fn(async () => null) }));
jest.mock('../models/qosPolicies', () => ({ exists: jest.fn() }));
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
const QosPolicies = require('../models/qosPolicies');
const { devices } = require('../models/devices');
const tunnelsModel = require('../models/tunnels');
const pathLabelsModel = require('../models/pathlabels');
const Vrrp = require('../models/vrrp');
const DevicesService = require('../services/DevicesService');

const orgId = '507f1f77bcf86cd799439011';
const deviceId = '507f1f77bcf86cd799439022';
const ifaceId = '507f1f77bcf86cd799439033';
const user = { _id: 'user-1', role: 'owner' };
const qosPolicyId = '507f1f77bcf86cd799439066';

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

function makeStoredDevice (qosPolicy = null) {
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
        qosPolicy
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

test('devicesIdPUT accepts an org-owned QoS policy on an assigned WAN interface', async () => {
  const stored = makeStoredDevice();
  QosPolicies.exists.mockResolvedValue({ _id: qosPolicyId });
  const result = await putInterfaces(stored, [{ ...stored.interfaces[0], qosPolicy: qosPolicyId }]);
  expect(result.code).toBe(200);
  expect(QosPolicies.exists).toHaveBeenCalledWith({ _id: qosPolicyId, org: { $in: [orgId] } });
  const saved = devices.findOneAndUpdate.mock.calls[0][1].$set.interfaces[0];
  expect(saved.qosPolicy.toString()).toBe(qosPolicyId);
});

test.each([
  ['WAN', qosPolicyId, 'QoS policy not found'],
  ['WAN', 'invalid', 'QoS policy not found'],
  ['LAN', qosPolicyId, 'QoS policy can only be bound to a WAN interface']
])('devicesIdPUT rejects invalid %s binding %s', async (type, qosPolicy, error) => {
  const stored = makeStoredDevice();
  QosPolicies.exists.mockResolvedValue(null);
  const result = await putInterfaces(stored, [{ ...stored.interfaces[0], type, qosPolicy }]);
  expect(result.code).toBe(400);
  expect(result.error).toBe(error);
  expect(devices.findOneAndUpdate).not.toHaveBeenCalled();
});

test.each([[false, qosPolicyId], [true, '']])(
  'devicesIdPUT clears the binding when isAssigned=%s and qosPolicy=%s',
  async (isAssigned, qosPolicy) => {
    const stored = makeStoredDevice(qosPolicyId);
    const result = await putInterfaces(stored, [{
      ...stored.interfaces[0], isAssigned, qosPolicy
    }]);
    expect(result).toMatchObject({ code: 200 });
    expect(devices.findOneAndUpdate.mock.calls[0][1].$set.interfaces[0].qosPolicy).toBeNull();
    expect(result.payload.interfaces[0].qosPolicy).toBeNull();
    expect(QosPolicies.exists).not.toHaveBeenCalled();
  }
);

test('devicesIdPUT accepts a LAN interface without a QoS policy', async () => {
  const stored = makeStoredDevice();
  stored.interfaces[0].type = 'LAN';
  const result = await putInterfaces(stored, [{ ...stored.interfaces[0] }]);
  expect(result.code).toBe(200);
  expect(QosPolicies.exists).not.toHaveBeenCalled();
});
