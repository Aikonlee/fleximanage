/** @jest-environment node */
// Load ESM cidr-tools through Node rather than Jest 29's CJS loader.
jest.mock(
  'cidr-tools',
  () => process.getBuiltinModule('module').createRequire(__filename)('cidr-tools')
);

// Keep strictly offline: prevent Mongoose models from opening live MongoDB connections.
jest.mock('../mongoConns', () => {
  const mongooseLib = require('mongoose');
  const main = mongooseLib.createConnection();
  const analytics = mongooseLib.createConnection();
  const vpn = mongooseLib.createConnection();
  return () => ({
    getMainDB: () => main,
    getAnalyticsDB: () => analytics,
    getVpnDB: () => vpn
  });
});

// Offline initialized legacy cutover baseline stub (explicit legacy epoch=0 + durable marker).
jest.mock('../models/dispatchCutoverState', () => ({
  DispatchCutoverState: {
    findOne: jest.fn(async () => ({
      scope: 'tunnelEndpointReprovision',
      mode: 'legacy',
      epoch: 0,
      minGuardVersion: 1
    }))
  },
  DispatchCutoverMarker: {
    findOne: jest.fn(async () => ({
      scope: 'tunnelEndpointReprovision',
      highestMode: 'legacy',
      highestEpoch: 0,
      highestRank: 0,
      baselineInitialized: true
    }))
  },
  DispatchWorkerCapability: { find: jest.fn(async () => []) }
}));

const http = require('http');
const fs = require('fs');
const path = require('path');
const express = require('express');
const YAML = require('yaml');
const mongoose = require('mongoose');
const OpenApiValidator = require('express-openapi-validator');

jest.mock('../utils/membershipUtils', () => ({
  getAccessTokenOrgList: jest.fn(),
  getUserOrganizations: jest.fn(),
  getUserOrgByID: jest.fn(),
  orgUpdateFromNull: jest.fn()
}));

const mockAddJob = jest.fn();
const mockGetJobById = jest.fn();
const registeredRemoveCallbacks = {};
const registeredErrorCallbacks = {};

const mockProxy = (overrides = {}) => {
  const store = { ...overrides };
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

jest.mock('../utils/deviceQueue', () => () => mockProxy({
  addJob: mockAddJob,
  getJobById: mockGetJobById,
  registerJobRemoveCallback: jest.fn((name, cb) => {
    registeredRemoveCallbacks[name] = cb;
  }),
  registerJobErrorCallback: jest.fn((name, cb) => {
    registeredErrorCallbacks[name] = cb;
  }),
  callRemoveRegisteredCallback: jest.fn((name, job) => {
    if (registeredRemoveCallbacks[name]) return registeredRemoveCallbacks[name](job);
  }),
  callErrorRegisteredCallback: jest.fn((name, job) => {
    if (registeredErrorCallbacks[name]) {
      return registeredErrorCallbacks[name](job.id, job.data.response);
    }
  })
}));

jest.mock('../periodic/deviceStatus', () => () => mockProxy({
  getTunnelStatus: jest.fn(() => ({})),
  getDeviceStatus: jest.fn(() => ({})),
  clearTunnelStatus: jest.fn()
}));

jest.mock('../periodic/statusesInDb', () => () => ({}));

const mockIsConnected = jest.fn(() => true);
jest.mock('../websocket/Connections', () => () => ({
  isConnected: mockIsConnected,
  deviceDisconnect: jest.fn(),
  devices: { updateDeviceInfo: jest.fn() }
}));

jest.mock('../notifications/notifications', () => () => ({
  resolveNotificationsOfDeletedTunnels: jest.fn(async () => {})
}));

jest.mock('../deviceLogic/publicAddressLimiter', () => ({
  release: jest.fn(async () => {})
}));

const capturedLogs = [];
jest.mock('../logging/logging', () => () => ({
  error: jest.fn((msg, ctx) => capturedLogs.push({ level: 'error', msg, ctx })),
  warn: jest.fn((msg, ctx) => capturedLogs.push({ level: 'warn', msg, ctx })),
  info: jest.fn((msg, ctx) => capturedLogs.push({ level: 'info', msg, ctx })),
  debug: jest.fn((msg, ctx) => capturedLogs.push({ level: 'debug', msg, ctx })),
  verbose: jest.fn((msg, ctx) => capturedLogs.push({ level: 'verbose', msg, ctx }))
}));

jest.mock('redis', () => ({
  createClient: jest.fn(() => ({
    on: jest.fn(),
    auth: jest.fn(),
    quit: jest.fn(),
    connect: jest.fn()
  }))
}));

const { getAccessTokenOrgList } = require('../utils/membershipUtils');
const { preDefinedPermissions } = require('../models/membership');
const Tunnels = require('../models/tunnels');
const TunnelIDs = require('../models/tunnelids');
const Organizations = require('../models/organizations');
const { devices: DevicesModel } = require('../models/devices');
const dispatcher = require('../deviceLogic/dispatcher');
const tunnelEndpointReprovision = require('../deviceLogic/tunnelEndpointReprovision');
const openapiRouter = require('../utils/openapiRouter');
const { redact } = require('../utils/redact');

const openapiPath = path.join(__dirname, '..', 'api', 'openapi.yaml');
const openapiSpec = YAML.parse(fs.readFileSync(openapiPath, 'utf8'));

const orgId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439001');

const CANARY_KEYS = {
  key1: 'aa11bb22cc33dd44ee55ff6677889900',
  key2: '11223344556677889900aabbccddeeff',
  key3: 'ffeeddccbbaa00998877665544332211',
  key4: '00998877665544332211ffeeddccbbaa'
};

const makeOrgDoc = () => ({
  _id: orgId,
  name: 'LabOrg',
  encryptionMethod: 'psk',
  tunnelRange: '10.100.0.0',
  vxlanPort: '4789'
});

const makeWanIfc = (id, ipv4, publicIp, publicPort, overrides = {}) => {
  const ifc = {
    _id: id,
    devId: 'pci:00:03.0',
    name: 'wan0',
    type: 'WAN',
    isAssigned: true,
    dhcp: 'no',
    IPv4: ipv4,
    IPv4Mask: '24',
    gateway: '192.168.100.1',
    PublicIP: publicIp,
    PublicPort: publicPort,
    useFixedPublicPort: false,
    pathlabels: [],
    bandwidthMbps: { tx: 100, rx: 100 },
    ...overrides
  };
  ifc.toObject = () => ({ ...ifc });
  return ifc;
};

const makeDeviceDoc = (id, machineId, hostname, ifc) => ({
  _id: id,
  org: orgId,
  machineId,
  name: hostname,
  hostname,
  versions: { agent: '6.6.0', router: '6.6.0' },
  interfaces: [ifc],
  staticroutes: [],
  IKEv2: {},
  bgp: { enable: false, localASN: '', neighbors: [] },
  async populate () { return this; },
  toObject () {
    return {
      ...this,
      interfaces: this.interfaces.map(i => (i.toObject ? i.toObject() : { ...i }))
    };
  }
});

// Minimal faithful MongoDB query & update engine for atomic findOneAndUpdate semantics
function getPath (obj, dotted) {
  return dotted.split('.').reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
}

function setPath (obj, dotted, value) {
  const parts = dotted.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (cur[p] == null || typeof cur[p] !== 'object') {
      cur[p] = {};
    }
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
}

function normVal (v) {
  if (v instanceof mongoose.Types.ObjectId) return v.toString();
  if (v && typeof v === 'object' && v._id && !(v instanceof Date) && !Array.isArray(v)) {
    return v._id.toString();
  }
  return v;
}

function toComparable (v) {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'string') return Date.parse(v);
  return v;
}

function matchCondition (actual, expected) {
  if (expected && typeof expected === 'object' && !(expected instanceof mongoose.Types.ObjectId) &&
      !(expected instanceof Date) && !Array.isArray(expected)) {
    for (const [op, val] of Object.entries(expected)) {
      if (op === '$in') {
        const list = val.map(normVal);
        if (!list.includes(normVal(actual))) return false;
      } else if (op === '$nin') {
        const list = val.map(normVal);
        if (list.includes(normVal(actual))) return false;
      } else if (op === '$ne') {
        if (normVal(actual) === normVal(val)) return false;
      } else if (op === '$eq') {
        if (normVal(actual) !== normVal(val)) return false;
      } else if (op === '$exists') {
        const exists = actual !== undefined;
        if (exists !== Boolean(val)) return false;
      } else if (op === '$lte' || op === '$lt' || op === '$gte' || op === '$gt') {
        const a = toComparable(actual);
        const b = toComparable(val);
        if (a == null || Number.isNaN(a)) return false;
        if (op === '$lte' && !(a <= b)) return false;
        if (op === '$lt' && !(a < b)) return false;
        if (op === '$gte' && !(a >= b)) return false;
        if (op === '$gt' && !(a > b)) return false;
      } else {
        throw new Error(`Unsupported query operator in test store: ${op}`);
      }
    }
    return true;
  }
  return normVal(actual) === normVal(expected);
}

function matchesFilter (doc, filter = {}) {
  for (const [key, expected] of Object.entries(filter)) {
    if (key === '$or') {
      if (!expected.some(branch => matchesFilter(doc, branch))) return false;
    } else if (key === '$and') {
      if (!expected.every(branch => matchesFilter(doc, branch))) return false;
    } else {
      const actual = getPath(doc, key);
      if (!matchCondition(actual, expected)) return false;
    }
  }
  return true;
}

function applyUpdate (doc, update = {}) {
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      setPath(doc, k, v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
    }
  }
  if (update.$inc) {
    for (const [k, delta] of Object.entries(update.$inc)) {
      const cur = getPath(doc, k);
      const base = typeof cur === 'number' ? cur : 0;
      setPath(doc, k, base + delta);
    }
  }
  for (const [k, v] of Object.entries(update)) {
    if (k.startsWith('$')) continue;
    setPath(doc, k, v);
  }
}

function chainable (resolver) {
  let selectArg = null;
  const populateFields = [];
  const q = {
    populate: jest.fn((field) => {
      populateFields.push(field);
      return q;
    }),
    select: jest.fn((fields) => {
      selectArg = fields;
      return q;
    }),
    lean: jest.fn(() => Promise.resolve(resolver({ selectArg, populateFields }))),
    then: (res, rej) => Promise.resolve(resolver({ selectArg, populateFields })).then(res, rej)
  };
  return q;
}

function cloneDoc (doc) {
  return {
    ...doc,
    tunnelKeys: doc.tunnelKeys ? { ...doc.tunnelKeys } : null,
    advancedOptions: doc.advancedOptions ? { ...doc.advancedOptions } : null,
    endpointReprovision: doc.endpointReprovision
      ? JSON.parse(JSON.stringify(doc.endpointReprovision))
      : null
  };
}

function extractAgentTasks (call) {
  const tasks = call[3].tasks;
  if (tasks.length === 1 && tasks[0].message === 'aggregated') {
    return tasks[0].params.requests;
  }
  return tasks;
}

function assertNoKeysLeaked (value) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  for (const keyVal of Object.values(CANARY_KEYS)) {
    expect(serialized).not.toContain(keyVal);
  }
  expect(serialized).not.toContain('tunnelKeys');
}

let server;
let port;
let currentUser = null;

function httpRequest ({ method, urlPath, body }) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const headers = { Authorization: 'Bearer test-token' };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = raw ? JSON.parse(raw) : null;
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, body: json, raw, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

describe('One-tunnel endpoint reprovision/rollback durable state machine', () => {
  let x1Id; let x2Id; let x3Id; let x4Id;
  let x1Ifc; let x2Ifc; let x3Ifc; let x4Ifc;
  let devicesById;
  let tX1X2; let tX1X3; let tX2X3; let tX1X4; let tX2X4; let tX3X4;
  let tunnelStore;
  let jobsById;
  let nextJobSeq;
  let connectedMap;
  let origCanarySnapshot;

  const populateDoc = (doc, { selectArg = null, populateFields = [] } = {}) => {
    if (!doc) return null;
    const copy = cloneDoc(doc);
    if (selectArg && typeof selectArg === 'string' && selectArg.includes('-tunnelKeys')) {
      delete copy.tunnelKeys;
    }
    if (populateFields.some(f => f === 'org' || (Array.isArray(f) && f.includes('org')))) {
      copy.org = makeOrgDoc();
    }
    if (populateFields.some(f => f === 'deviceA' || (Array.isArray(f) && f.includes('deviceA')))) {
      copy.deviceA = devicesById.get(doc.deviceA.toString()).toObject();
    }
    if (populateFields.some(f => f === 'deviceB' || (Array.isArray(f) && f.includes('deviceB')))) {
      copy.deviceB = doc.deviceB ? devicesById.get(doc.deviceB.toString()).toObject() : null;
    }
    copy.toJSON = () => ({ ...copy });
    return copy;
  };

  const canaryTargetGuard = () => ({
    num: 4,
    deviceA: x1Id.toString(),
    deviceB: x4Id.toString(),
    interfaceA: x1Ifc._id.toString(),
    interfaceB: x4Ifc._id.toString()
  });

  const reprovUrl = () =>
    `/api/tunnels/${tX1X4._id.toString()}/endpoint-reprovision?org=${orgId.toString()}`;
  const rollbackUrl = () =>
    `/api/tunnels/${tX1X4._id.toString()}/endpoint-reprovision/rollback?org=${orgId.toString()}`;

  const assertCanaryIdentityPreserved = (expectedUsePrivate) => {
    expect(tX1X4._id.toString()).toBe(origCanarySnapshot._id);
    expect(tX1X4.num).toBe(origCanarySnapshot.num);
    expect(tX1X4.deviceA.toString()).toBe(origCanarySnapshot.deviceA);
    expect(tX1X4.deviceB.toString()).toBe(origCanarySnapshot.deviceB);
    expect(tX1X4.interfaceA.toString()).toBe(origCanarySnapshot.interfaceA);
    expect(tX1X4.interfaceB.toString()).toBe(origCanarySnapshot.interfaceB);
    expect(tX1X4.tunnelKeys).toEqual(CANARY_KEYS);
    expect(tX1X4.isActive).toBe(true);
    expect(tX1X4.encryptionMethod).toBe('psk');
    expect(tX1X4.advancedOptions.ospfCost).toBe('100');
    expect(tX1X4.advancedOptions.routing).toBe('ospf');
    if (expectedUsePrivate !== undefined) {
      expect(tX1X4.advancedOptions.usePrivateEndpoints).toBe(expectedUsePrivate);
    }
  };

  const assertOtherFivePairsUntouched = () => {
    for (const [other, expectedNum] of [
      [tX1X2, 1],
      [tX1X3, 2],
      [tX2X3, 3],
      [tX2X4, 5],
      [tX3X4, 6]
    ]) {
      expect(other.num).toBe(expectedNum);
      expect(other.isActive).toBe(true);
      expect(other.pendingTunnelModification).toBe(false);
      expect(other.endpointReprovision).toBeNull();
      expect(other.advancedOptions.usePrivateEndpoints).toBe(false);
    }
    const touchedMachines = mockAddJob.mock.calls.map(c => c[0]);
    expect(touchedMachines).not.toContain('x2-machine');
    expect(touchedMachines).not.toContain('x3-machine');
  };

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = currentUser;
      next();
    });
    app.use(
      OpenApiValidator.middleware({
        apiSpec: openapiPath,
        validateRequests: true,
        validateResponses: false
      })
    );
    app.use(openapiRouter(openapiSpec.components.schemas));
    app.use((err, req, res, next) => {
      res.status(err.status || err.code || 500).json({
        message: err.message || 'Internal Server Error'
      });
    });

    await new Promise((resolve) => {
      server = http.createServer(app);
      server.listen(0, '127.0.0.1', () => {
        port = server.address().port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    capturedLogs.length = 0;
    jobsById = new Map();
    nextJobSeq = 1;

    currentUser = {
      _id: 'user-manager',
      username: 'ops-admin',
      defaultOrg: { _id: orgId.toString() },
      perms: { ...preDefinedPermissions.organization_manager }
    };
    getAccessTokenOrgList.mockResolvedValue([orgId.toString()]);

    x1Id = new mongoose.Types.ObjectId('507f1f77bcf86cd799439101');
    x2Id = new mongoose.Types.ObjectId('507f1f77bcf86cd799439102');
    x3Id = new mongoose.Types.ObjectId('507f1f77bcf86cd799439103');
    x4Id = new mongoose.Types.ObjectId('507f1f77bcf86cd799439104');

    x1Ifc = makeWanIfc(
      new mongoose.Types.ObjectId('507f1f77bcf86cd799439201'),
      '192.168.100.155', '116.147.67.118', '51001'
    );
    x2Ifc = makeWanIfc(
      new mongoose.Types.ObjectId('507f1f77bcf86cd799439202'),
      '192.168.100.113', '116.147.67.118', '51002'
    );
    x3Ifc = makeWanIfc(
      new mongoose.Types.ObjectId('507f1f77bcf86cd799439203'),
      '192.168.100.175', '116.147.67.118', '51003'
    );
    x4Ifc = makeWanIfc(
      new mongoose.Types.ObjectId('507f1f77bcf86cd799439204'),
      '192.168.100.171', '129.203.198.205', '51004'
    );

    devicesById = new Map([
      [x1Id.toString(), makeDeviceDoc(x1Id, 'x1-machine', 'x1', x1Ifc)],
      [x2Id.toString(), makeDeviceDoc(x2Id, 'x2-machine', 'x2', x2Ifc)],
      [x3Id.toString(), makeDeviceDoc(x3Id, 'x3-machine', 'x3', x3Ifc)],
      [x4Id.toString(), makeDeviceDoc(x4Id, 'x4-machine', 'x4', x4Ifc)]
    ]);

    connectedMap = new Map([
      ['x1-machine', true],
      ['x2-machine', true],
      ['x3-machine', true],
      ['x4-machine', true]
    ]);
    mockIsConnected.mockImplementation((machineId) => connectedMap.get(machineId) === true);

    const makeStoredTunnel = (num, devA, ifcA, devB, ifcB, keys = CANARY_KEYS) => ({
      _id: new mongoose.Types.ObjectId(),
      org: orgId,
      num,
      isActive: true,
      lifecycleGeneration: 0,
      isPending: false,
      deviceAconf: true,
      deviceBconf: true,
      pendingTunnelModification: false,
      endpointReprovision: null,
      encryptionMethod: 'psk',
      tunnelKeys: { ...keys },
      deviceA: devA._id,
      interfaceA: ifcA._id,
      deviceB: devB._id,
      interfaceB: ifcB._id,
      peer: null,
      pathlabel: null,
      advancedOptions: {
        mtu: '',
        mssClamp: '',
        ospfCost: '100',
        ospfArea: '',
        routing: 'ospf',
        usePrivateEndpoints: false
      }
    });

    tX1X2 = makeStoredTunnel(1, devicesById.get(x1Id.toString()), x1Ifc,
      devicesById.get(x2Id.toString()), x2Ifc);
    tX1X3 = makeStoredTunnel(2, devicesById.get(x1Id.toString()), x1Ifc,
      devicesById.get(x3Id.toString()), x3Ifc);
    tX2X3 = makeStoredTunnel(3, devicesById.get(x2Id.toString()), x2Ifc,
      devicesById.get(x3Id.toString()), x3Ifc);
    tX1X4 = makeStoredTunnel(4, devicesById.get(x1Id.toString()), x1Ifc,
      devicesById.get(x4Id.toString()), x4Ifc);
    tX2X4 = makeStoredTunnel(5, devicesById.get(x2Id.toString()), x2Ifc,
      devicesById.get(x4Id.toString()), x4Ifc);
    tX3X4 = makeStoredTunnel(6, devicesById.get(x3Id.toString()), x3Ifc,
      devicesById.get(x4Id.toString()), x4Ifc);

    tunnelStore = [tX1X2, tX1X3, tX2X3, tX1X4, tX2X4, tX3X4];
    origCanarySnapshot = {
      _id: tX1X4._id.toString(),
      num: tX1X4.num,
      deviceA: tX1X4.deviceA.toString(),
      deviceB: tX1X4.deviceB.toString(),
      interfaceA: tX1X4.interfaceA.toString(),
      interfaceB: tX1X4.interfaceB.toString()
    };

    mockAddJob.mockImplementation(async (
      machineId, username, oId, message, response, options = {}
    ) => {
      const id = String(1000 + nextJobSeq++);
      const job = {
        id,
        type: machineId,
        _state: 'inactive',
        _error: null,
        _removeOnComplete: options.removeOnComplete === true,
        data: {
          message,
          response,
          metadata: { target: machineId, username, org: oId }
        },
        set: jest.fn((field, val, cb) => {
          if (field === 'data') {
            job.data = typeof val === 'string' ? JSON.parse(val) : val;
          }
          if (typeof cb === 'function') cb(null);
          return job;
        })
      };
      jobsById.set(id, job);
      return job;
    });

    mockGetJobById.mockImplementation(async (id) => jobsById.get(String(id)) || null);

    jest.spyOn(Organizations, 'findOne').mockImplementation(() => chainable(() => makeOrgDoc()));
    jest.spyOn(Organizations, 'findById').mockImplementation(() => chainable(() => makeOrgDoc()));
    jest.spyOn(DevicesModel, 'find').mockImplementation(async (filter = {}) => {
      const requested = filter._id?.$in ? new Set(filter._id.$in.map(String)) : null;
      return Array.from(devicesById.values()).filter(
        d => !requested || requested.has(d._id.toString())
      );
    });
    jest.spyOn(DevicesModel, 'aggregate').mockReturnValue({
      allowDiskUse: jest.fn().mockResolvedValue([])
    });

    let nextAllocatedTunnelNum = 6;
    jest.spyOn(TunnelIDs, 'findOneAndUpdate').mockImplementation(async () => {
      nextAllocatedTunnelNum += 1;
      return { nextAvailID: nextAllocatedTunnelNum };
    });

    jest.spyOn(Tunnels, 'find').mockImplementation((filter = {}) => chainable((opts) => {
      return tunnelStore
        .filter(t => matchesFilter(t, filter))
        .map(doc => populateDoc(doc, opts));
    }));

    jest.spyOn(Tunnels, 'findOne').mockImplementation((filter) => chainable((opts) => {
      const doc = tunnelStore.find(t => matchesFilter(t, filter));
      return populateDoc(doc, opts);
    }));

    jest.spyOn(Tunnels, 'findOneAndUpdate').mockImplementation((filter, update, options = {}) => {
      let doc = tunnelStore.find(t => matchesFilter(t, filter));
      if (!doc) {
        if (options.upsert) {
          // Enforce unique { org, num } index like MongoDB
          const dup = tunnelStore.find(
            t => normVal(t.org) === normVal(filter.org) && t.num === filter.num
          );
          if (dup) {
            const dupErr = new Error('E11000 duplicate key error collection: tunnels');
            dupErr.code = 11000;
            return {
              populate: jest.fn().mockReturnThis(),
              select: jest.fn().mockReturnThis(),
              then: (res, rej) => Promise.reject(dupErr).then(res, rej)
            };
          }
          doc = {
            _id: new mongoose.Types.ObjectId(),
            org: filter.org,
            num: filter.num,
            lifecycleGeneration: 0,
            isActive: false,
            pendingTunnelModification: false,
            endpointReprovision: null
          };
          tunnelStore.push(doc);
        } else {
          return chainable(() => null);
        }
      }
      const before = cloneDoc(doc);
      applyUpdate(doc, update);
      return chainable((opts) => populateDoc(options.new ? doc : before, opts));
    });

    jest.spyOn(Tunnels, 'updateOne').mockImplementation(async (filter, update) => {
      const doc = tunnelStore.find(t => matchesFilter(t, filter));
      if (!doc) return { matchedCount: 0, modifiedCount: 0 };
      applyUpdate(doc, update);
      return { matchedCount: 1, modifiedCount: 1 };
    });

    jest.spyOn(Tunnels, 'bulkWrite').mockImplementation(async (ops) => {
      let matchedCount = 0;
      let modifiedCount = 0;
      for (const op of ops) {
        if (op.updateOne) {
          const doc = tunnelStore.find(t => matchesFilter(t, op.updateOne.filter));
          if (doc) {
            applyUpdate(doc, op.updateOne.update);
            matchedCount += 1;
            modifiedCount += 1;
          }
        }
      }
      return { matchedCount, modifiedCount };
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reprovisions one canary pair in-place, waits for both completions before commit, ' +
     'supports readback and full rollback while preserving identity, PSK keys, and other 5 pairs',
  async () => {
    // 1. Start canary reprovision on ONLY X1<->X4
    const startRes = await httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: {
        usePrivateEndpoints: true,
        target: canaryTargetGuard()
      }
    });

    expect(startRes.status).toBe(202);
    expect(startRes.body.status).toBe('pending');
    expect(startRes.body.reprovisioned).toBe(false);
    expect(startRes.body.ids).toHaveLength(2);
    expect(startRes.body.operationId).toBeTruthy();
    expect(startRes.headers.location).toContain(
      `/api/tunnels/${tX1X4._id.toString()}/endpoint-reprovision`
    );
    assertNoKeysLeaked(startRes.raw);

    // Pending MUST NOT clear early; usePrivateEndpoints MUST NOT commit before both jobs finish
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.advancedOptions.usePrivateEndpoints).toBe(false);
    expect(tX1X4.endpointReprovision.state).toBe('queued');

    // Verify exact queued jobs on X1 and X4 with original num=4 and original PSK keys
    expect(mockAddJob).toHaveBeenCalledTimes(2);
    const callA = mockAddJob.mock.calls.find(c => c[0] === 'x1-machine');
    const callB = mockAddJob.mock.calls.find(c => c[0] === 'x4-machine');
    expect(callA).toBeDefined();
    expect(callB).toBeDefined();
    assertNoKeysLeaked(callA[4]); // job.data.response must NEVER carry keys
    assertNoKeysLeaked(callB[4]);

    const reqsA = extractAgentTasks(callA);
    const reqsB = extractAgentTasks(callB);
    expect(reqsA.map(r => r.message)).toEqual(['remove-tunnel', 'add-tunnel']);
    expect(reqsB.map(r => r.message)).toEqual(['remove-tunnel', 'add-tunnel']);
    expect(reqsA[0].params['tunnel-id']).toBe(4);
    expect(reqsA[1].params['tunnel-id']).toBe(4);
    expect(reqsA[1].params.src).toBe('192.168.100.155');
    expect(reqsA[1].params.dst).toBe('192.168.100.171');
    expect(reqsA[1].params.dstPort).toBe('4789');
    expect(reqsA[1].params.ipsec['local-sa']['crypto-key']).toBe(CANARY_KEYS.key1);
    expect(reqsA[1].params.ipsec['local-sa']['integr-key']).toBe(CANARY_KEYS.key2);
    expect(reqsA[1].params.ipsec['remote-sa']['crypto-key']).toBe(CANARY_KEYS.key3);
    expect(reqsA[1].params.ipsec['remote-sa']['integr-key']).toBe(CANARY_KEYS.key4);

    expect(reqsB[1].params['tunnel-id']).toBe(4);
    expect(reqsB[1].params.src).toBe('192.168.100.171');
    expect(reqsB[1].params.dst).toBe('192.168.100.155');
    expect(reqsB[1].params.dstPort).toBe('4789');
    expect(reqsB[1].params.ipsec['local-sa']['crypto-key']).toBe(CANARY_KEYS.key3);
    expect(reqsB[1].params.ipsec['local-sa']['integr-key']).toBe(CANARY_KEYS.key4);
    assertOtherFivePairsUntouched();

    // 2. Complete ONLY Device A -> still pending & uncommitted
    const [jobAId, jobBId] = startRes.body.ids;
    jobsById.get(jobAId)._state = 'complete';
    await dispatcher.complete(jobAId, jobsById.get(jobAId).data.response);
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.advancedOptions.usePrivateEndpoints).toBe(false);
    expect(tX1X4.endpointReprovision.state).toBe('queued');
    expect(tX1X4.endpointReprovision.deviceA.status).toBe('completed');
    expect(tX1X4.endpointReprovision.deviceB.status).toBe('queued');

    // Readback mid-flight
    const midReadback = await httpRequest({
      method: 'GET',
      urlPath: `/api/tunnels/${tX1X4._id.toString()}/endpoint-reprovision?org=${orgId.toString()}`
    });
    expect(midReadback.status).toBe(200);
    expect(midReadback.body.endpointReprovision.state).toBe('queued');
    expect(midReadback.body.readback.inFlight).toBe(true);
    expect(midReadback.body.readback.converged).toBe(false);
    expect(midReadback.body.readback.deviceA.queueJobState).toBe('complete');
    expect(midReadback.body.readback.deviceB.queueJobState).toBe('inactive');
    assertNoKeysLeaked(midReadback.raw);

    // 3. Complete Device B -> commits atomically and clears pendingTunnelModification
    jobsById.get(jobBId)._state = 'complete';
    await dispatcher.complete(jobBId, jobsById.get(jobBId).data.response);
    expect(tX1X4.pendingTunnelModification).toBe(false);
    expect(tX1X4.endpointReprovision.state).toBe('completed');
    assertCanaryIdentityPreserved(true);
    assertOtherFivePairsUntouched();

    // Readback post-commit
    const doneReadback = await httpRequest({
      method: 'GET',
      urlPath: `/api/tunnels/${tX1X4._id.toString()}/endpoint-reprovision?org=${orgId.toString()}`
    });
    expect(doneReadback.status).toBe(200);
    expect(doneReadback.body.readback.converged).toBe(true);
    expect(doneReadback.body.readback.inFlight).toBe(false);
    expect(doneReadback.body.tunnel.advancedOptions.usePrivateEndpoints).toBe(true);
    assertNoKeysLeaked(doneReadback.raw);

    // 4. Rollback committed canary back to public endpoints
    mockAddJob.mockClear();
    const rbRes = await httpRequest({
      method: 'POST',
      urlPath: rollbackUrl(),
      body: { target: canaryTargetGuard() }
    });
    expect(rbRes.status).toBe(202);
    expect(rbRes.body.status).toBe('pending');
    expect(rbRes.body.reprovisioned).toBe(false);
    expect(rbRes.body.ids).toHaveLength(2);
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.endpointReprovision.state).toBe('rollback_queued');
    assertNoKeysLeaked(rbRes.raw);

    const rbCallA = mockAddJob.mock.calls.find(c => c[0] === 'x1-machine');
    const rbCallB = mockAddJob.mock.calls.find(c => c[0] === 'x4-machine');
    const rbReqsA = extractAgentTasks(rbCallA);
    const rbReqsB = extractAgentTasks(rbCallB);
    expect(rbReqsA[1].params.dst).toBe('129.203.198.205');
    expect(rbReqsA[1].params.dstPort).toBe('51004');
    expect(rbReqsA[1].params.ipsec['local-sa']['crypto-key']).toBe(CANARY_KEYS.key1);
    expect(rbReqsB[1].params.dst).toBe('116.147.67.118');
    expect(rbReqsB[1].params.dstPort).toBe('51001');
    expect(rbReqsB[1].params.ipsec['local-sa']['crypto-key']).toBe(CANARY_KEYS.key3);

    const [rbJobA, rbJobB] = rbRes.body.ids;
    jobsById.get(rbJobA)._state = 'complete';
    jobsById.get(rbJobB)._state = 'complete';
    await dispatcher.complete(rbJobA, jobsById.get(rbJobA).data.response);
    expect(tX1X4.pendingTunnelModification).toBe(true);
    await dispatcher.complete(rbJobB, jobsById.get(rbJobB).data.response);

    expect(tX1X4.pendingTunnelModification).toBe(false);
    expect(tX1X4.endpointReprovision.state).toBe('rolled_back');
    assertCanaryIdentityPreserved(false);
    assertOtherFivePairsUntouched();
    assertNoKeysLeaked(capturedLogs);
  });

  it('handles failures BEFORE Queue A cleanly with zero side effects and lock release',
    async () => {
    // 1. Target guard mismatch (swapped deviceA/deviceB)
      const swappedRes = await httpRequest({
        method: 'POST',
        urlPath: reprovUrl(),
        body: {
          usePrivateEndpoints: true,
          target: {
            ...canaryTargetGuard(),
            deviceA: x4Id.toString(),
            deviceB: x1Id.toString()
          }
        }
      });
      expect(swappedRes.status).toBe(409);
      expect(mockAddJob).not.toHaveBeenCalled();
      expect(tX1X4.pendingTunnelModification).toBe(false);

      // 2. Device disconnected before Queue A
      connectedMap.set('x4-machine', false);
      const disconnectedRes = await httpRequest({
        method: 'POST',
        urlPath: reprovUrl(),
        body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
      });
      expect(disconnectedRes.status).toBe(409);
      expect(mockAddJob).not.toHaveBeenCalled();
      expect(tX1X4.pendingTunnelModification).toBe(false);
      connectedMap.set('x4-machine', true);

      // 3. Missing PSK keys rejected without regenerating keys
      const savedKeys = { ...tX1X4.tunnelKeys };
      tX1X4.tunnelKeys = null;
      const noKeysRes = await httpRequest({
        method: 'POST',
        urlPath: reprovUrl(),
        body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
      });
      expect(noKeysRes.status).toBe(400);
      expect(tX1X4.tunnelKeys).toBeNull();
      expect(mockAddJob).not.toHaveBeenCalled();
      tX1X4.tunnelKeys = savedKeys;

      // 4. Queue A rejects before creating any job -> releases lock cleanly
      mockAddJob.mockRejectedValueOnce(new Error('Redis connection lost before queue A'));
      const failBeforeARes = await httpRequest({
        method: 'POST',
        urlPath: reprovUrl(),
        body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
      });
      expect(failBeforeARes.status).toBe(502);
      expect(tX1X4.pendingTunnelModification).toBe(false);
      expect(tX1X4.endpointReprovision).toBeNull();
      assertCanaryIdentityPreserved(false);
      assertOtherFivePairsUntouched();
    });

  it('handles failure AFTER Queue A / BEFORE Queue B (partial queue failure), blocks duplicates, ' +
     'ignores late A completion, and rolls back cleanly',
  async () => {
    // Queue A succeeds, Queue B throws
    const defaultAddJob = mockAddJob.getMockImplementation();
    mockAddJob
      .mockImplementationOnce(defaultAddJob)
      .mockRejectedValueOnce(new Error('Redis timeout on queue B'));

    const partialRes = await httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });

    expect(partialRes.status).toBe(502);
    expect(partialRes.body.status).toBe('partial_queue_failed');
    expect(partialRes.body.rollbackRequired).toBe(true);
    expect(partialRes.body.ids).toHaveLength(1);
    assertNoKeysLeaked(partialRes.raw);

    // Durable pending MUST remain true and usePrivateEndpoints MUST remain false
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.advancedOptions.usePrivateEndpoints).toBe(false);
    expect(tX1X4.endpointReprovision.state).toBe('partial_queue_failed');
    expect(tX1X4.endpointReprovision.deviceA.jobId).toBe(partialRes.body.ids[0]);
    expect(tX1X4.endpointReprovision.deviceB.jobId).toBeNull();
    expect(tX1X4.endpointReprovision.deviceB.status).toBe('enqueue_failed');

    // Late completion of Job A MUST NOT commit or clear pendingTunnelModification
    const jobAId = partialRes.body.ids[0];
    jobsById.get(jobAId)._state = 'complete';
    await dispatcher.complete(jobAId, jobsById.get(jobAId).data.response);
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.advancedOptions.usePrivateEndpoints).toBe(false);
    expect(tX1X4.endpointReprovision.state).toBe('partial_queue_failed');
    expect(tX1X4.endpointReprovision.deviceA.status).toBe('completed');

    // Duplicate forward request is blocked with 409 (never 200 completed)
    const dupRes = await httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });
    expect(dupRes.status).toBe(409);

    // Rollback restores Device A even if Device B is disconnected (since B was never queued)
    connectedMap.set('x4-machine', false);
    mockAddJob.mockClear();
    const rbRes = await httpRequest({
      method: 'POST',
      urlPath: rollbackUrl(),
      body: { target: canaryTargetGuard() }
    });
    expect(rbRes.status).toBe(202);
    expect(rbRes.body.status).toBe('pending');
    expect(rbRes.body.ids).toHaveLength(1);
    expect(mockAddJob).toHaveBeenCalledTimes(1);
    expect(mockAddJob.mock.calls[0][0]).toBe('x1-machine');
    expect(tX1X4.endpointReprovision.deviceB.status).toBe('not_required');

    const rbReqsA = extractAgentTasks(mockAddJob.mock.calls[0]);
    expect(rbReqsA[1].params.dst).toBe('129.203.198.205');
    expect(rbReqsA[1].params.dstPort).toBe('51004');
    expect(rbReqsA[1].params.ipsec['local-sa']['crypto-key']).toBe(CANARY_KEYS.key1);

    // Completing Device A's rollback finishes exact restoration
    const rbJobA = rbRes.body.ids[0];
    jobsById.get(rbJobA)._state = 'complete';
    await dispatcher.complete(rbJobA, jobsById.get(rbJobA).data.response);
    expect(tX1X4.pendingTunnelModification).toBe(false);
    expect(tX1X4.endpointReprovision.state).toBe('rolled_back');
    assertCanaryIdentityPreserved(false);
    assertOtherFivePairsUntouched();
  });

  it('aborts before Queue B if Device B disconnects after Queue A, ' +
     'leaving durable partial_queue_failed',
  async () => {
    const defaultAddJob = mockAddJob.getMockImplementation();
    mockAddJob.mockImplementationOnce(async (...args) => {
      const job = await defaultAddJob(...args);
      // Device B drops immediately after Queue A succeeds
      connectedMap.set('x4-machine', false);
      return job;
    });

    const res = await httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });

    expect(res.status).toBe(409);
    expect(res.body.status).toBe('partial_queue_failed');
    expect(res.body.rollbackRequired).toBe(true);
    expect(mockAddJob).toHaveBeenCalledTimes(1);
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.advancedOptions.usePrivateEndpoints).toBe(false);
    expect(tX1X4.endpointReprovision.state).toBe('partial_queue_failed');
    expect(tX1X4.endpointReprovision.deviceB.jobId).toBeNull();
  });

  it('handles failure AFTER Queue B (broker error callback on Device B) ' +
     'and rolls back both devices',
  async () => {
    const startRes = await httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });
    expect(startRes.status).toBe(202);
    const [jobAId, jobBId] = startRes.body.ids;

    // A completes, B fails on broker
    jobsById.get(jobAId)._state = 'complete';
    await dispatcher.complete(jobAId, jobsById.get(jobAId).data.response);
    jobsById.get(jobBId)._state = 'failed';
    jobsById.get(jobBId)._error = 'Send Timeout';
    await dispatcher.error(jobBId, jobsById.get(jobBId).data.response);

    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.advancedOptions.usePrivateEndpoints).toBe(false);
    expect(tX1X4.endpointReprovision.state).toBe('failed');
    expect(tX1X4.endpointReprovision.deviceA.status).toBe('completed');
    expect(tX1X4.endpointReprovision.deviceB.status).toBe('failed');

    // Readback reports rollbackRequired
    const readback = await httpRequest({
      method: 'GET',
      urlPath: `/api/tunnels/${tX1X4._id.toString()}/endpoint-reprovision?org=${orgId.toString()}`
    });
    expect(readback.status).toBe(200);
    expect(readback.body.readback.rollbackRequired).toBe(true);
    expect(readback.body.readback.converged).toBe(false);

    // Rollback queues restoration to BOTH A and B
    mockAddJob.mockClear();
    const rbRes = await httpRequest({
      method: 'POST',
      urlPath: rollbackUrl(),
      body: { target: canaryTargetGuard() }
    });
    expect(rbRes.status).toBe(202);
    expect(rbRes.body.ids).toHaveLength(2);
    expect(mockAddJob).toHaveBeenCalledTimes(2);

    const [rbJobA, rbJobB] = rbRes.body.ids;
    await dispatcher.complete(rbJobA, jobsById.get(rbJobA).data.response);
    await dispatcher.complete(rbJobB, jobsById.get(rbJobB).data.response);

    expect(tX1X4.pendingTunnelModification).toBe(false);
    expect(tX1X4.endpointReprovision.state).toBe('rolled_back');
    assertCanaryIdentityPreserved(false);
    assertOtherFivePairsUntouched();
  });

  it('reconciles missed broker error callback via Kue getJobById on readback and rollback',
    async () => {
      const startRes = await httpRequest({
        method: 'POST',
        urlPath: reprovUrl(),
        body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
      });
      expect(startRes.status).toBe(202);
      const [jobAId, jobBId] = startRes.body.ids;

      // Simulate missed broker callbacks: Kue shows A complete and B failed
      jobsById.get(jobAId)._state = 'complete';
      jobsById.get(jobBId)._state = 'failed';
      jobsById.get(jobBId)._error = 'Error: Dangle Waiting';

      const rbStatus = await httpRequest({
        method: 'GET',
        urlPath: `/api/tunnels/${tX1X4._id.toString()}/endpoint-reprovision?org=${orgId.toString()}`
      });
      expect(rbStatus.status).toBe(200);
      expect(rbStatus.body.readback.rollbackRequired).toBe(true);
      expect(rbStatus.body.readback.deviceB.queueJobState).toBe('failed');

      // Rollback reconciles Kue failed state and initiates rollback cleanly
      mockAddJob.mockClear();
      const rbRes = await httpRequest({
        method: 'POST',
        urlPath: rollbackUrl(),
        body: { target: canaryTargetGuard() }
      });
      expect(rbRes.status).toBe(202);
      expect(rbRes.body.ids).toHaveLength(2);
    });

  it('protects against concurrent duplicate reprovision and rollback requests with 409',
    async () => {
    // 1. Concurrent forward requests
      const [r1, r2] = await Promise.all([
        httpRequest({
          method: 'POST',
          urlPath: reprovUrl(),
          body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
        }),
        httpRequest({
          method: 'POST',
          urlPath: reprovUrl(),
          body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
        })
      ]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([202, 409]);
      expect(mockAddJob).toHaveBeenCalledTimes(2);

      // 2. Duplicate while in-flight gets 409 (never 200 completed)
      const inFlightDup = await httpRequest({
        method: 'POST',
        urlPath: reprovUrl(),
        body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
      });
      expect(inFlightDup.status).toBe(409);
      expect(mockAddJob).toHaveBeenCalledTimes(2);

      // 3. Fail job B, then fire two concurrent rollback requests -> exactly one wins CAS
      const winner = r1.status === 202 ? r1 : r2;
      const jobBId = winner.body.ids[1];
      await dispatcher.error(jobBId, jobsById.get(jobBId).data.response);
      mockAddJob.mockClear();

      const [rb1, rb2] = await Promise.all([
        httpRequest({
          method: 'POST',
          urlPath: rollbackUrl(),
          body: { target: canaryTargetGuard() }
        }),
        httpRequest({
          method: 'POST',
          urlPath: rollbackUrl(),
          body: { target: canaryTargetGuard() }
        })
      ]);
      const rbStatuses = [rb1.status, rb2.status].sort((a, b) => a - b);
      expect(rbStatuses).toEqual([202, 409]);
      expect(mockAddJob).toHaveBeenCalledTimes(2);
    });

  it('enforces RBAC, org modify scope, strict schema (no keys over HTTP), and log redaction',
    async () => {
    // Viewer rejected with 403 on write, allowed on GET readback without secrets
      currentUser = {
        _id: 'user-viewer',
        username: 'viewer',
        defaultOrg: { _id: orgId.toString() },
        perms: { ...preDefinedPermissions.organization_viewer }
      };
      const viewerPost = await httpRequest({
        method: 'POST',
        urlPath: reprovUrl(),
        body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
      });
      expect(viewerPost.status).toBe(403);

      const viewerGet = await httpRequest({
        method: 'GET',
        urlPath: `/api/tunnels/${tX1X4._id.toString()}/endpoint-reprovision?org=${orgId.toString()}`
      });
      expect(viewerGet.status).toBe(200);
      assertNoKeysLeaked(viewerGet.raw);

      // Manager without org modify scope rejected with 403
      currentUser = {
        _id: 'user-manager',
        username: 'ops-admin',
        defaultOrg: { _id: orgId.toString() },
        perms: { ...preDefinedPermissions.organization_manager }
      };
      getAccessTokenOrgList.mockResolvedValueOnce([]);
      const scopeRes = await httpRequest({
        method: 'POST',
        urlPath: reprovUrl(),
        body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
      });
      expect(scopeRes.status).toBe(403);

      // Attempting to send tunnelKeys via HTTP rejected with 400
      const badBody = await httpRequest({
        method: 'POST',
        urlPath: reprovUrl(),
        body: {
          usePrivateEndpoints: true,
          target: canaryTargetGuard(),
          tunnelKeys: CANARY_KEYS
        }
      });
      expect(badBody.status).toBe(400);
      expect(mockAddJob).not.toHaveBeenCalled();

      // Redaction defense-in-depth covers IPsec crypto-key and integr-key
      const scrubbed = redact({
        ipsec: {
          'local-sa': {
            'crypto-key': CANARY_KEYS.key1,
            'integr-key': CANARY_KEYS.key2
          }
        }
      });
      expect(scrubbed.ipsec['local-sa']['crypto-key']).toBe('[REDACTED]');
      expect(scrubbed.ipsec['local-sa']['integr-key']).toBe('[REDACTED]');
    });

  it('keeps durable lock when Queue A rejects with JobError containing saved job, ' +
     'and recovers cleanly on rollback',
  async () => {
    const jobErr = new Error('updateSyncState failed after Kue save');
    jobErr.job = { id: 'uncertain-a-1' };
    mockAddJob.mockRejectedValueOnce(jobErr);

    const res = await httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });

    expect(res.status).toBe(502);
    expect(res.body.status).toBe('partial_queue_failed');
    expect(res.body.rollbackRequired).toBe(true);
    expect(res.body.ids).toEqual(['uncertain-a-1']);
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.endpointReprovision.deviceA.status).toBe('enqueue_uncertain');
    expect(tX1X4.endpointReprovision.deviceA.jobId).toBe('uncertain-a-1');
    expect(tX1X4.endpointReprovision.deviceB.status).toBe('not_queued');

    mockAddJob.mockClear();
    const rbRes = await httpRequest({
      method: 'POST',
      urlPath: rollbackUrl(),
      body: { target: canaryTargetGuard() }
    });
    expect(rbRes.status).toBe(202);
    expect(rbRes.body.ids).toHaveLength(1);
    expect(mockAddJob).toHaveBeenCalledTimes(1);
    expect(mockAddJob.mock.calls[0][0]).toBe('x1-machine');

    const rbJobA = rbRes.body.ids[0];
    await dispatcher.complete(rbJobA, jobsById.get(rbJobA).data.response);
    expect(tX1X4.pendingTunnelModification).toBe(false);
    expect(tX1X4.endpointReprovision.state).toBe('rolled_back');
    assertCanaryIdentityPreserved(false);
  });

  it('handles job remove callback, deviceQueue error callback signature, stale operationId ' +
     'callbacks, rollback pre-queue/partial failure + retry, and post-commit no-op',
  async () => {
    // 1. Start reprovision, then trigger deviceQueue remove callback on jobB
    const startRes = await httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });
    expect(startRes.status).toBe(202);
    const [jobAId, jobBId] = startRes.body.ids;
    const oldJobA = jobsById.get(jobAId);
    const oldJobB = jobsById.get(jobBId);

    await registeredRemoveCallbacks.tunnelEndpointReprovision(oldJobB);
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.endpointReprovision.state).toBe('failed');
    expect(tX1X4.endpointReprovision.deviceB.status).toBe('removed');

    // 2. Rollback fails BEFORE Queue A -> MUST preserve pending=true & state=failed
    mockAddJob.mockRejectedValueOnce(new Error('Transient Redis down before rollback Queue A'));
    const rbFailPreA = await httpRequest({
      method: 'POST',
      urlPath: rollbackUrl(),
      body: { target: canaryTargetGuard() }
    });
    expect(rbFailPreA.status).toBe(502);
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.endpointReprovision.state).toBe('failed');

    // 3. Rollback partial queue failure (A queued, B fails) -> rollback_failed, retry ok
    const defaultAddJob = mockAddJob.getMockImplementation();
    mockAddJob
      .mockImplementationOnce(defaultAddJob)
      .mockRejectedValueOnce(new Error('Queue B error during rollback'));
    const rbPartial = await httpRequest({
      method: 'POST',
      urlPath: rollbackUrl(),
      body: { target: canaryTargetGuard() }
    });
    expect(rbPartial.status).toBe(502);
    expect(rbPartial.body.status).toBe('rollback_failed');
    expect(rbPartial.body.rollbackRequired).toBe(true);
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.endpointReprovision.state).toBe('rollback_failed');

    // 4. Retry rollback -> succeeds queueing both; stale callback from op1 is ignored
    mockAddJob.mockClear();
    const rbRetry = await httpRequest({
      method: 'POST',
      urlPath: rollbackUrl(),
      body: { target: canaryTargetGuard() }
    });
    expect(rbRetry.status).toBe(202);
    const [rbJobA, rbJobB] = rbRetry.body.ids;

    // Stale completion from oldJobA (op1) must NOT affect op3
    await dispatcher.complete(oldJobA.id, oldJobA.data.response);
    expect(tX1X4.endpointReprovision.deviceA.status).toBe('queued');
    expect(tX1X4.pendingTunnelModification).toBe(true);

    // Complete rollback jobs
    await dispatcher.complete(rbJobA, jobsById.get(rbJobA).data.response);
    await dispatcher.complete(rbJobB, jobsById.get(rbJobB).data.response);
    expect(tX1X4.pendingTunnelModification).toBe(false);
    expect(tX1X4.endpointReprovision.state).toBe('rolled_back');
    assertCanaryIdentityPreserved(false);

    // 5. Rollback when already at baseline returns 200 no_change with zero jobs
    mockAddJob.mockClear();
    const rbNoOp = await httpRequest({
      method: 'POST',
      urlPath: rollbackUrl(),
      body: { target: canaryTargetGuard() }
    });
    expect(rbNoOp.status).toBe(200);
    expect(rbNoOp.body.status).toBe('no_change');
    expect(rbNoOp.body.reprovisioned).toBe(false);
    expect(mockAddJob).not.toHaveBeenCalled();

    // 6. Test deviceQueue.callErrorRegisteredCallback signature (passes job.data.response wrapper)
    const start2 = await httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });
    expect(start2.status).toBe(202);
    const job2B = jobsById.get(start2.body.ids[1]);
    await registeredErrorCallbacks.tunnelEndpointReprovision(job2B.id, job2B.data.response);
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.endpointReprovision.state).toBe('failed');
    expect(tX1X4.endpointReprovision.deviceB.status).toBe('failed');
  });

  it('keeps pendingTunnelModification locked if DB persistence fails AFTER Queue B, ' +
     'and recovers via fallback/reconcile on rollback',
  async () => {
    const origFindOneAndUpdate = Tunnels.findOneAndUpdate.getMockImplementation();
    let callCount = 0;
    Tunnels.findOneAndUpdate.mockImplementation((filter, update, options) => {
      callCount += 1;
      // Call 1: lock (preparing), Call 2: persist jobA, Call 3: finalizeQueuedState -> throw
      if (callCount === 3) {
        return {
          populate: jest.fn().mockReturnThis(),
          then: (res, rej) =>
            Promise.reject(new Error('Transient Mongo write timeout')).then(res, rej)
        };
      }
      return origFindOneAndUpdate(filter, update, options);
    });

    const res = await httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });

    expect(res.status).toBe(500);
    expect(res.body.status).toBe('state_persist_failed');
    expect(res.body.rollbackRequired).toBe(true);
    expect(res.body.ids).toHaveLength(2);
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.advancedOptions.usePrivateEndpoints).toBe(false);
    expect(tX1X4.endpointReprovision.state).toBe('partial_queue_failed');
    expect(tX1X4.endpointReprovision.deviceB.status).toBe('enqueue_uncertain');

    // Restore normal DB and verify rollback restores both devices cleanly
    Tunnels.findOneAndUpdate.mockImplementation(origFindOneAndUpdate);
    mockAddJob.mockClear();
    const rbRes = await httpRequest({
      method: 'POST',
      urlPath: rollbackUrl(),
      body: { target: canaryTargetGuard() }
    });
    expect(rbRes.status).toBe(202);
    expect(rbRes.body.ids).toHaveLength(2);
    expect(mockAddJob).toHaveBeenCalledTimes(2);

    const [rbJobA, rbJobB] = rbRes.body.ids;
    await dispatcher.complete(rbJobA, jobsById.get(rbJobA).data.response);
    await dispatcher.complete(rbJobB, jobsById.get(rbJobB).data.response);
    expect(tX1X4.pendingTunnelModification).toBe(false);
    expect(tX1X4.endpointReprovision.state).toBe('rolled_back');
    assertCanaryIdentityPreserved(false);
    assertOtherFivePairsUntouched();
  });

  it('F1: fails closed on delete while reprovision/lock active, clears op on clean soft-delete,' +
     ' bumps lifecycleGeneration across delete/recreate, and fences stale callbacks/reconcile',
  async () => {
    // 1. Start reprovision on canary X1<->X4 at lifecycleGeneration 0
    const startRes = await httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });
    expect(startRes.status).toBe(202);
    const [gen0JobAId, gen0JobBId] = startRes.body.ids;
    const gen0JobA = jobsById.get(gen0JobAId);
    const gen0JobB = jobsById.get(gen0JobBId);
    expect(gen0JobA.data.response.data.tunnelGeneration).toBe(0);
    expect(gen0JobB.data.response.data.tunnelGeneration).toBe(0);
    expect(tX1X4.lifecycleGeneration).toBe(0);
    expect(tX1X4.endpointReprovision.tunnelGeneration).toBe(0);

    // 2. DELETE /api/tunnels/:id MUST fail closed (409) and NOT destroy active op or lock
    const delApiActive = await httpRequest({
      method: 'DELETE',
      urlPath: `/api/tunnels/${tX1X4._id.toString()}?org=${orgId.toString()}`
    });
    expect(delApiActive.status).toBe(409);
    expect(tX1X4.isActive).toBe(true);
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.endpointReprovision.state).toBe('queued');
    expect(tX1X4.lifecycleGeneration).toBe(0);

    // 3. Manager apply deltunnels (delTunnel) MUST also fail closed while op is active
    mockAddJob.mockClear();
    const delMgrActive = await httpRequest({
      method: 'POST',
      urlPath: `/api/devices/apply?org=${orgId.toString()}`,
      body: {
        method: 'deltunnels',
        tunnels: { [tX1X4._id.toString()]: true }
      }
    });
    expect(mockAddJob).not.toHaveBeenCalled();
    expect(delMgrActive.body.message).toContain(
      'Cannot delete tunnel while a modification or endpoint reprovision operation is active'
    );
    expect(tX1X4.isActive).toBe(true);
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.endpointReprovision.state).toBe('queued');
    expect(tX1X4.lifecycleGeneration).toBe(0);

    // 4. Fail job B -> still active/recoverable failed op -> BOTH delete paths still fail closed
    await dispatcher.error(gen0JobBId, gen0JobB.data.response);
    expect(tX1X4.endpointReprovision.state).toBe('failed');
    const delApiFailed = await httpRequest({
      method: 'DELETE',
      urlPath: `/api/tunnels/${tX1X4._id.toString()}?org=${orgId.toString()}`
    });
    expect(delApiFailed.status).toBe(409);
    expect(tX1X4.isActive).toBe(true);
    expect(tX1X4.endpointReprovision.state).toBe('failed');

    // 5. Roll back to terminal rolled_back state -> now explicitly no active op
    mockAddJob.mockClear();
    const rbRes = await httpRequest({
      method: 'POST',
      urlPath: rollbackUrl(),
      body: { target: canaryTargetGuard() }
    });
    expect(rbRes.status).toBe(202);
    const [rbJobA, rbJobB] = rbRes.body.ids;
    await dispatcher.complete(rbJobA, jobsById.get(rbJobA).data.response);
    await dispatcher.complete(rbJobB, jobsById.get(rbJobB).data.response);
    expect(tX1X4.pendingTunnelModification).toBe(false);
    expect(tX1X4.endpointReprovision.state).toBe('rolled_back');

    // 6. Now soft-delete via delTunnel succeeds, clears endpointReprovision, bumps generation
    mockAddJob.mockClear();
    const delClean = await httpRequest({
      method: 'POST',
      urlPath: `/api/devices/apply?org=${orgId.toString()}`,
      body: {
        method: 'deltunnels',
        tunnels: { [tX1X4._id.toString()]: true }
      }
    });
    expect(delClean.status).toBe(202);
    expect(tX1X4.isActive).toBe(false);
    expect(tX1X4.pendingTunnelModification).toBe(false);
    expect(tX1X4.endpointReprovision).toBeNull();
    expect(tX1X4.lifecycleGeneration).toBe(1);

    // Stale callbacks while inactive MUST be ignored
    expect(await dispatcher.complete(gen0JobAId, gen0JobA.data.response)).toBeNull();
    expect(await dispatcher.error(gen0JobBId, gen0JobB.data.response)).toBeNull();
    expect(await registeredRemoveCallbacks.tunnelEndpointReprovision(gen0JobB)).toBeNull();
    expect(tX1X4.isActive).toBe(false);
    expect(tX1X4.endpointReprovision).toBeNull();

    // 7. Reactivate the SAME _id and num=4 via addTunnel -> generation increments, zero inheritance
    mockAddJob.mockClear();
    const recreateRes = await httpRequest({
      method: 'POST',
      urlPath: `/api/devices/apply?org=${orgId.toString()}`,
      body: {
        method: 'tunnels',
        devices: { [x1Id.toString()]: true, [x4Id.toString()]: true },
        meta: {
          tunnelType: 'site-to-site',
          pathLabels: [],
          topology: 'fullMesh',
          advancedOptions: {
            routing: 'ospf',
            usePrivateEndpoints: false
          }
        }
      }
    });
    expect(recreateRes.status).toBe(202);
    expect(tX1X4._id.toString()).toBe(origCanarySnapshot._id);
    expect(tX1X4.num).toBe(4);
    expect(tX1X4.isActive).toBe(true);
    expect(tX1X4.pendingTunnelModification).toBe(false);
    expect(tX1X4.endpointReprovision).toBeNull();
    expect(tX1X4.lifecycleGeneration).toBeGreaterThanOrEqual(2);
    const recreatedGen = tX1X4.lifecycleGeneration;

    // 8. Start a new reprovision on reactivated tunnel -> uses new lifecycleGeneration
    //    Restore canary keys for reprovision test
    tX1X4.tunnelKeys = { ...CANARY_KEYS };
    mockAddJob.mockClear();
    const gen2Start = await httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });
    expect(gen2Start.status).toBe(202);
    expect(tX1X4.endpointReprovision.tunnelGeneration).toBe(recreatedGen);
    const [gen2JobAId, gen2JobBId] = gen2Start.body.ids;
    const gen2JobA = jobsById.get(gen2JobAId);
    const gen2JobB = jobsById.get(gen2JobBId);

    // Stale-generation and missing-generation callbacks (even with matching operationId!) ignored
    const wrongGenPayload = {
      ...gen2JobA.data.response,
      data: { ...gen2JobA.data.response.data, tunnelGeneration: 0 }
    };
    const missingGenPayload = {
      ...gen2JobA.data.response,
      data: { ...gen2JobA.data.response.data }
    };
    delete missingGenPayload.data.tunnelGeneration;
    expect(await dispatcher.complete(gen2JobAId, wrongGenPayload)).toBeNull();
    expect(await dispatcher.complete(gen2JobAId, missingGenPayload)).toBeNull();
    expect(await dispatcher.error(gen2JobBId, wrongGenPayload)).toBeNull();
    expect(await registeredRemoveCallbacks.tunnelEndpointReprovision({
      ...gen2JobB,
      data: { response: wrongGenPayload }
    })).toBeNull();
    expect(tX1X4.endpointReprovision.deviceA.status).toBe('queued');
    expect(tX1X4.endpointReprovision.deviceB.status).toBe('queued');
    expect(tX1X4.endpointReprovision.state).toBe('queued');

    // tryCommitOperation and reconcileOperationFromQueue refuse mismatched generation
    const staleSnapshot = {
      ...cloneDoc(tX1X4),
      endpointReprovision: {
        ...cloneDoc(tX1X4).endpointReprovision,
        tunnelGeneration: 0,
        deviceA: { ...tX1X4.endpointReprovision.deviceA, status: 'completed' },
        deviceB: { ...tX1X4.endpointReprovision.deviceB, status: 'completed' }
      }
    };
    await tunnelEndpointReprovision.tryCommitOperation(
      staleSnapshot,
      tX1X4.endpointReprovision.operationId,
      'queued'
    );
    expect(tX1X4.endpointReprovision.state).toBe('queued');
    expect(tX1X4.advancedOptions.usePrivateEndpoints).toBe(false);

    jobsById.get(gen2JobAId)._state = 'complete';
    jobsById.get(gen2JobBId)._state = 'complete';
    await tunnelEndpointReprovision.reconcileOperationFromQueue(
      { ...cloneDoc(tX1X4), lifecycleGeneration: recreatedGen + 1 },
      [orgId.toString()]
    );
    expect(tX1X4.endpointReprovision.state).toBe('queued');
    expect(tX1X4.advancedOptions.usePrivateEndpoints).toBe(false);

    // Matching generation completes and commits cleanly
    await dispatcher.complete(gen2JobAId, gen2JobA.data.response);
    await dispatcher.complete(gen2JobBId, gen2JobB.data.response);
    expect(tX1X4.pendingTunnelModification).toBe(false);
    expect(tX1X4.endpointReprovision.state).toBe('completed');
    expect(tX1X4.advancedOptions.usePrivateEndpoints).toBe(true);

    // 9. Clean DELETE /api/tunnels/:id clears terminal op and increments lifecycleGeneration
    const delApiClean = await httpRequest({
      method: 'DELETE',
      urlPath: `/api/tunnels/${tX1X4._id.toString()}?org=${orgId.toString()}`
    });
    expect(delApiClean.status).toBe(200);
    expect(tX1X4.isActive).toBe(false);
    expect(tX1X4.endpointReprovision).toBeNull();
    expect(tX1X4.pendingTunnelModification).toBe(false);
    expect(tX1X4.lifecycleGeneration).toBe(recreatedGen + 1);

    // 10. Reactivation denied if an inactive slot somehow still carries an active op/lock
    tX1X4.pendingTunnelModification = true;
    tX1X4.endpointReprovision = {
      operationId: 'orphaned-op',
      tunnelGeneration: tX1X4.lifecycleGeneration,
      action: 'reprovision',
      state: 'queued'
    };
    const genBeforeBlockedReactivate = tX1X4.lifecycleGeneration;
    mockAddJob.mockClear();
    const newSlotRes = await httpRequest({
      method: 'POST',
      urlPath: `/api/devices/apply?org=${orgId.toString()}`,
      body: {
        method: 'tunnels',
        devices: { [x1Id.toString()]: true, [x4Id.toString()]: true },
        meta: {
          tunnelType: 'site-to-site',
          pathLabels: [],
          topology: 'fullMesh',
          advancedOptions: { routing: 'ospf', usePrivateEndpoints: false }
        }
      }
    });
    expect(newSlotRes.status).toBe(202);
    // Locked inactive slot num=4 was NOT reactivated or overwritten; new slot num=7 was allocated
    expect(tX1X4.isActive).toBe(false);
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.endpointReprovision.operationId).toBe('orphaned-op');
    expect(tX1X4.lifecycleGeneration).toBe(genBeforeBlockedReactivate);
    const allocatedNew = tunnelStore.find(t => t.num === 7);
    expect(allocatedNew).toBeDefined();
    expect(allocatedNew.isActive).toBe(true);
    expect(allocatedNew.endpointReprovision).toBeNull();
    assertOtherFivePairsUntouched();
  });

  it('F4: concurrent fast callbacks during persistA and finalizeQueuedState never clobber ' +
     'completed/failed/removed/enqueue_uncertain and commit only when both satisfied',
  async () => {
    const defaultAddJob = mockAddJob.getMockImplementation();

    // Case 1: Ultra-fast complete for BOTH A and B fires BEFORE finalizeQueuedState writes side B
    mockAddJob
      .mockImplementationOnce(async (...args) => {
        const jobA = await defaultAddJob(...args);
        jobA._state = 'complete';
        // Fire fast Device A complete BEFORE persist jobA runs
        await dispatcher.complete(jobA.id, jobA.data.response);
        return jobA;
      })
      .mockImplementationOnce(async (...args) => {
        const jobB = await defaultAddJob(...args);
        jobB._state = 'complete';
        // Fire fast Device B complete BEFORE finalizeQueuedState writes deviceB
        await dispatcher.complete(jobB.id, jobB.data.response);
        return jobB;
      });

    const fastBothRes = await httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });
    expect(fastBothRes.status).toBe(202);
    // Neither deviceA nor deviceB was clobbered back to 'queued'; both converged and committed!
    expect(tX1X4.endpointReprovision.deviceA.status).toBe('completed');
    expect(tX1X4.endpointReprovision.deviceB.status).toBe('completed');
    expect(tX1X4.endpointReprovision.deviceA.jobId).toBe(fastBothRes.body.ids[0]);
    expect(tX1X4.endpointReprovision.deviceB.jobId).toBe(fastBothRes.body.ids[1]);
    expect(tX1X4.endpointReprovision.state).toBe('completed');
    expect(tX1X4.pendingTunnelModification).toBe(false);
    assertCanaryIdentityPreserved(true);

    // Case 2: Rollback where ONLY Device B completes ultra-fast before finalizeQueuedState;
    //         deviceB must remain 'completed' (never clobbered to 'queued') and NOT commit early
    mockAddJob.mockClear();
    mockAddJob
      .mockImplementationOnce(defaultAddJob)
      .mockImplementationOnce(async (...args) => {
        const jobB = await defaultAddJob(...args);
        jobB._state = 'complete';
        await dispatcher.complete(jobB.id, jobB.data.response);
        return jobB;
      });

    const fastBOnlyRb = await httpRequest({
      method: 'POST',
      urlPath: rollbackUrl(),
      body: { target: canaryTargetGuard() }
    });
    expect(fastBOnlyRb.status).toBe(202);
    expect(tX1X4.endpointReprovision.state).toBe('rollback_queued');
    expect(tX1X4.endpointReprovision.deviceA.status).toBe('queued');
    expect(tX1X4.endpointReprovision.deviceB.status).toBe('completed');
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.advancedOptions.usePrivateEndpoints).toBe(true);

    // Completing A now finishes rollback cleanly
    const fastBOnlyJobA = fastBOnlyRb.body.ids[0];
    await dispatcher.complete(fastBOnlyJobA, jobsById.get(fastBOnlyJobA).data.response);
    expect(tX1X4.endpointReprovision.state).toBe('rolled_back');
    expect(tX1X4.pendingTunnelModification).toBe(false);
    assertCanaryIdentityPreserved(false);

    // Case 3: Ultra-fast Device B error callback fires BEFORE finalizeQueuedState writes side B
    mockAddJob.mockClear();
    mockAddJob
      .mockImplementationOnce(defaultAddJob)
      .mockImplementationOnce(async (...args) => {
        const jobB = await defaultAddJob(...args);
        jobB._state = 'failed';
        await dispatcher.error(jobB.id, {
          ...jobB.data.response,
          data: {
            ...jobB.data.response.data,
            error: 'Fast broker reject on B'
          }
        });
        return jobB;
      });

    const fastBErrRes = await httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });
    expect(fastBErrRes.status).toBe(502);
    expect(fastBErrRes.body.status).toBe('failed');
    expect(fastBErrRes.body.reprovisioned).toBe(false);
    expect(fastBErrRes.body.rollbackRequired).toBe(true);
    expect(fastBErrRes.body.message).toContain('Fast broker reject on B');
    expect(tX1X4.endpointReprovision.deviceB.status).toBe('failed');
    expect(tX1X4.endpointReprovision.deviceB.error).toBe('Fast broker reject on B');
    expect(tX1X4.endpointReprovision.state).toBe('failed');
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.advancedOptions.usePrivateEndpoints).toBe(false);

    // Reset to clean state via rollback
    mockAddJob.mockClear();
    const rbReset1 = await httpRequest({
      method: 'POST',
      urlPath: rollbackUrl(),
      body: { target: canaryTargetGuard() }
    });
    const [rb1A, rb1B] = rbReset1.body.ids;
    await dispatcher.complete(rb1A, jobsById.get(rb1A).data.response);
    await dispatcher.complete(rb1B, jobsById.get(rb1B).data.response);
    expect(tX1X4.endpointReprovision.state).toBe('rolled_back');

    // Case 4: Mid-finalize race — Device B remove callback fires BETWEEN side B write
    //         and CAS transition preparing -> queued
    mockAddJob.mockClear();
    const origFindOneAndUpdate = Tunnels.findOneAndUpdate.getMockImplementation();
    let injectedMidRace = false;
    let capturedJobB = null;
    mockAddJob
      .mockImplementationOnce(defaultAddJob)
      .mockImplementationOnce(async (...args) => {
        capturedJobB = await defaultAddJob(...args);
        return capturedJobB;
      });
    Tunnels.findOneAndUpdate.mockImplementation((filter, update, options) => {
      // Intercept the CAS transition from preparing -> queued right before it executes
      if (!injectedMidRace &&
          filter['endpointReprovision.state'] === 'preparing' &&
          update.$set?.['endpointReprovision.state'] === 'queued' &&
          capturedJobB) {
        injectedMidRace = true;
        // Simulate concurrent remove callback mutating deviceB to 'removed' mid-flight
        tX1X4.endpointReprovision.deviceB.status = 'removed';
        tX1X4.endpointReprovision.deviceB.error = 'Job removed mid-finalize';
      }
      return origFindOneAndUpdate(filter, update, options);
    });

    const midRaceRes = await httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });
    Tunnels.findOneAndUpdate.mockImplementation(origFindOneAndUpdate);
    expect(midRaceRes.status).toBe(502);
    expect(midRaceRes.body.status).toBe('failed');
    expect(midRaceRes.body.reprovisioned).toBe(false);
    expect(midRaceRes.body.rollbackRequired).toBe(true);
    expect(injectedMidRace).toBe(true);
    // CAS refused preparing -> queued and reconciled to failed!
    expect(tX1X4.endpointReprovision.deviceB.status).toBe('removed');
    expect(tX1X4.endpointReprovision.state).toBe('failed');
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.advancedOptions.usePrivateEndpoints).toBe(false);

    // Case 5: Direct finalizeQueuedState MUST NOT overwrite enqueue_uncertain on deviceB
    tX1X4.endpointReprovision.state = 'preparing';
    tX1X4.endpointReprovision.deviceB.status = 'enqueue_uncertain';
    tX1X4.endpointReprovision.deviceB.error = 'Uncertain queue save';
    const uncertainFinal = await tunnelEndpointReprovision.finalizeQueuedState({
      tunnelId: tX1X4._id.toString(),
      orgId: orgId.toString(),
      operationId: tX1X4.endpointReprovision.operationId,
      tunnelGeneration: tX1X4.lifecycleGeneration,
      preparingState: 'preparing',
      queuedState: 'queued',
      failedState: 'failed',
      sideBUpdate: { jobId: '9999', status: 'queued' }
    });
    expect(uncertainFinal.endpointReprovision.deviceB.status).toBe('enqueue_uncertain');
    expect(uncertainFinal.endpointReprovision.state).toBe('failed');
    expect(tX1X4.advancedOptions.usePrivateEndpoints).toBe(false);

    // Reset to clean state via rollback
    mockAddJob.mockClear();
    const rbReset2 = await httpRequest({
      method: 'POST',
      urlPath: rollbackUrl(),
      body: { target: canaryTargetGuard() }
    });
    const [rb2A, rb2B] = rbReset2.body.ids;
    await dispatcher.complete(rb2A, jobsById.get(rb2A).data.response);
    await dispatcher.complete(rb2B, jobsById.get(rb2B).data.response);
    expect(tX1X4.endpointReprovision.state).toBe('rolled_back');

    // Case 6: Ultra-fast Device A error callback BEFORE persist jobA aborts before Device B
    mockAddJob.mockClear();
    mockAddJob.mockImplementationOnce(async (...args) => {
      const jobA = await defaultAddJob(...args);
      jobA._state = 'failed';
      await dispatcher.error(jobA.id, {
        ...jobA.data.response,
        data: {
          ...jobA.data.response.data,
          error: 'Fast broker reject on A'
        }
      });
      return jobA;
    });

    const fastAErrRes = await httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });
    expect(fastAErrRes.status).toBe(502);
    expect(mockAddJob).toHaveBeenCalledTimes(1); // Device B never enqueued!
    expect(tX1X4.endpointReprovision.deviceA.status).toBe('failed');
    expect(tX1X4.endpointReprovision.deviceB.status).toBe('not_queued');
    expect(tX1X4.endpointReprovision.state).toBe('failed');
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.advancedOptions.usePrivateEndpoints).toBe(false);
    assertOtherFivePairsUntouched();
  });

  it('R1: duplicate POST during live preparing/finalize (fast callback or >30s active lease) ' +
     'returns 409 without mutation; abandoned expired lease recovers via rollback',
  async () => {
    const defaultAddJob = mockAddJob.getMockImplementation();
    let releaseQueueB;
    const queueBStarted = new Promise((resolve) => {
      mockAddJob
        .mockImplementationOnce(async (...args) => {
          const jobA = await defaultAddJob(...args);
          jobA._state = 'complete';
          // Fast callback completes Device A while Request 1 is still preparing
          await dispatcher.complete(jobA.id, jobA.data.response);
          return jobA;
        })
        .mockImplementationOnce(async (...args) => {
          const jobB = await defaultAddJob(...args);
          resolve();
          await new Promise(resolve => { releaseQueueB = resolve; });
          jobB._state = 'complete';
          await dispatcher.complete(jobB.id, jobB.data.response);
          return jobB;
        });
    });

    const req1Promise = httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });
    let req1Res;
    try {
      await queueBStarted;

      // Simulate >30s elapsed on updatedAt while preparing lease is still active
      expect(tX1X4.endpointReprovision.state).toBe('preparing');
      expect(tX1X4.endpointReprovision.deviceA.status).toBe('completed');
      expect(tX1X4.endpointReprovision.leaseExpiresAt).toBeTruthy();
      tX1X4.endpointReprovision.updatedAt = new Date(Date.now() - 45000).toISOString();

      const opSnapshotBeforeDup = JSON.stringify(tX1X4.endpointReprovision);
      const getJobCallsBefore = mockGetJobById.mock.calls.length;

      // Duplicate POST during live preparing/finalize returns 409 with zero mutation
      const dupRes = await httpRequest({
        method: 'POST',
        urlPath: reprovUrl(),
        body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
      });
      expect(dupRes.status).toBe(409);
      expect(mockGetJobById.mock.calls.length).toBe(getJobCallsBefore);
      expect(JSON.stringify(tX1X4.endpointReprovision)).toBe(opSnapshotBeforeDup);
      expect(tX1X4.endpointReprovision.state).toBe('preparing');

      // Concurrent rollback while preparing lease is active also returns 409 without mutation
      const rbWhileActive = await httpRequest({
        method: 'POST',
        urlPath: rollbackUrl(),
        body: { target: canaryTargetGuard() }
      });
      expect(rbWhileActive.status).toBe(409);
      expect(tX1X4.endpointReprovision.state).toBe('preparing');
    } finally {
      if (releaseQueueB) releaseQueueB();
      req1Res = await req1Promise;
    }
    expect(req1Res.status).toBe(202);
    expect(tX1X4.endpointReprovision.state).toBe('completed');
    expect(tX1X4.pendingTunnelModification).toBe(false);
    expect(tX1X4.endpointReprovision.leaseExpiresAt).toBeNull();
    assertCanaryIdentityPreserved(true);

    // Abandoned preparing recovery: simulate crashed process whose lease expired
    const staleIso = new Date(Date.now() - 120000).toISOString();
    tX1X4.pendingTunnelModification = true;
    tX1X4.advancedOptions.usePrivateEndpoints = false;
    tX1X4.endpointReprovision = {
      operationId: 'abandoned-op-1',
      tunnelGeneration: 0,
      action: 'reprovision',
      state: 'preparing',
      previousUsePrivateEndpoints: false,
      targetUsePrivateEndpoints: true,
      requestedBy: 'ops-admin',
      startedAt: staleIso,
      updatedAt: staleIso,
      leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
      completedAt: null,
      lastError: '',
      deviceA: {
        machineId: 'x1-machine',
        jobId: 'abandoned-a',
        status: 'queued',
        error: '',
        updatedAt: staleIso
      },
      deviceB: {
        machineId: 'x4-machine',
        jobId: null,
        status: 'pending',
        error: '',
        updatedAt: staleIso
      }
    };

    // Duplicate forward POST still returns 409 without mutating abandoned op
    const dupAbandoned = await httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });
    expect(dupAbandoned.status).toBe(409);
    expect(tX1X4.endpointReprovision.state).toBe('preparing');

    // Readback reports rollbackRequired=true, inFlight=false for expired lease
    const abandonedReadback = await httpRequest({
      method: 'GET',
      urlPath: `/api/tunnels/${tX1X4._id.toString()}/endpoint-reprovision?org=${orgId.toString()}`
    });
    expect(abandonedReadback.status).toBe(200);
    expect(abandonedReadback.body.readback.rollbackRequired).toBe(true);
    expect(abandonedReadback.body.readback.inFlight).toBe(false);

    // Rollback recovers abandoned preparing op and restores both devices
    mockAddJob.mockClear();
    const rbRecovered = await httpRequest({
      method: 'POST',
      urlPath: rollbackUrl(),
      body: { target: canaryTargetGuard() }
    });
    expect(rbRecovered.status).toBe(202);
    expect(rbRecovered.body.ids).toHaveLength(2);
    const [rbA, rbB] = rbRecovered.body.ids;
    await dispatcher.complete(rbA, jobsById.get(rbA).data.response);
    await dispatcher.complete(rbB, jobsById.get(rbB).data.response);
    expect(tX1X4.endpointReprovision.state).toBe('rolled_back');
    expect(tX1X4.pendingTunnelModification).toBe(false);
    assertCanaryIdentityPreserved(false);
    assertOtherFivePairsUntouched();
  });

  it('R4: distinguishes Redis/queue getJobById error (unknown) from confirmed absence (missing)',
    async () => {
      const startRes = await httpRequest({
        method: 'POST',
        urlPath: reprovUrl(),
        body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
      });
      expect(startRes.status).toBe(202);

      // Simulate Redis error during strict getJobById lookup
      mockGetJobById.mockRejectedValue(new Error('ECONNREFUSED redis unavailable'));

      const statusRes = await httpRequest({
        method: 'GET',
        urlPath: `/api/tunnels/${tX1X4._id.toString()}/endpoint-reprovision?org=${orgId.toString()}`
      });
      expect(statusRes.status).toBe(200);
      expect(statusRes.body.readback.deviceA.queueJobState).toBe('unknown');
      expect(statusRes.body.readback.deviceB.queueJobState).toBe('unknown');
      expect(statusRes.body.readback.rollbackRequired).toBe(false);
      expect(statusRes.body.readback.inFlight).toBe(true);

      // Strict lookup flag must be passed to getJobById
      expect(mockGetJobById).toHaveBeenCalledWith(startRes.body.ids[0], true);

      // Reconcile / rollback during Redis outage MUST NOT falsely mark sides removed/failed
      const rbDuringOutage = await httpRequest({
        method: 'POST',
        urlPath: rollbackUrl(),
        body: { target: canaryTargetGuard() }
      });
      expect(rbDuringOutage.status).toBe(409);
      expect(tX1X4.endpointReprovision.state).toBe('queued');
      expect(tX1X4.endpointReprovision.deviceA.status).toBe('queued');
      expect(tX1X4.endpointReprovision.deviceB.status).toBe('queued');
    });

  it('R5: uses bounded retention (removeOnComplete:false) with secret-scrubbed terminal markers ' +
     'on both completion and failure',
  async () => {
    const startRes = await httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });
    expect(startRes.status).toBe(202);
    expect(mockAddJob).toHaveBeenCalledTimes(2);
    for (const call of mockAddJob.mock.calls) {
      expect(call[5].removeOnComplete).toBe(false);
    }

    const [jobAId, jobBId] = startRes.body.ids;
    const jobA = jobsById.get(jobAId);
    const jobB = jobsById.get(jobBId);

    // Complete both jobs -> retained in Kue as secret-scrubbed terminal markers (zero PSK keys)
    jobA._state = 'complete';
    await dispatcher.complete(jobAId, jobA.data.response);
    jobB._state = 'complete';
    await dispatcher.complete(jobBId, jobB.data.response);

    expect(jobA.set).toHaveBeenCalledWith('data', expect.any(String), expect.any(Function));
    expect(jobB.set).toHaveBeenCalledWith('data', expect.any(String), expect.any(Function));
    assertNoKeysLeaked(jobA.data);
    assertNoKeysLeaked(jobB.data);

    // Durable terminal status preserved in DB; readback shows retained complete markers
    expect(tX1X4.endpointReprovision.state).toBe('completed');
    expect(tX1X4.pendingTunnelModification).toBe(false);
    const retainedReadback = await httpRequest({
      method: 'GET',
      urlPath: `/api/tunnels/${tX1X4._id.toString()}/endpoint-reprovision?org=${orgId.toString()}`
    });
    expect(retainedReadback.status).toBe(200);
    expect(retainedReadback.body.readback.converged).toBe(true);
    expect(retainedReadback.body.readback.rollbackRequired).toBe(false);
    expect(retainedReadback.body.readback.deviceA.dbStatus).toBe('completed');
    expect(retainedReadback.body.readback.deviceA.queueJobState).toBe('complete');
    expect(retainedReadback.body.readback.deviceB.queueJobState).toBe('complete');
    assertNoKeysLeaked(retainedReadback.raw);

    // After periodic bounded retention prunes completed markers, readback still reports converged
    jobsById.delete(jobAId);
    jobsById.delete(jobBId);
    const prunedReadback = await httpRequest({
      method: 'GET',
      urlPath: `/api/tunnels/${tX1X4._id.toString()}/endpoint-reprovision?org=${orgId.toString()}`
    });
    expect(prunedReadback.status).toBe(200);
    expect(prunedReadback.body.readback.converged).toBe(true);
    expect(prunedReadback.body.readback.rollbackRequired).toBe(false);
    expect(prunedReadback.body.readback.deviceA.queueJobState).toBe('pruned');
    expect(prunedReadback.body.readback.deviceB.queueJobState).toBe('pruned');

    // Start rollback and fail Job B -> failed job remaining in Redis MUST have PSK scrubbed
    mockAddJob.mockClear();
    const rbRes = await httpRequest({
      method: 'POST',
      urlPath: rollbackUrl(),
      body: { target: canaryTargetGuard() }
    });
    expect(rbRes.status).toBe(202);
    const [, rbJobBId] = rbRes.body.ids;
    const rbJobB = jobsById.get(rbJobBId);
    rbJobB._state = 'failed';
    await dispatcher.error(rbJobBId, rbJobB.data.response);

    expect(rbJobB.set).toHaveBeenCalledWith('data', expect.any(String), expect.any(Function));
    assertNoKeysLeaked(rbJobB.data);
  });

  it('R6: fast side failure during rollback finalize reports 502 rollback_failed, not 202 pending',
    async () => {
      // Move canary to private first
      const fwd = await httpRequest({
        method: 'POST',
        urlPath: reprovUrl(),
        body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
      });
      await dispatcher.complete(fwd.body.ids[0], jobsById.get(fwd.body.ids[0]).data.response);
      await dispatcher.complete(fwd.body.ids[1], jobsById.get(fwd.body.ids[1]).data.response);
      expect(tX1X4.endpointReprovision.state).toBe('completed');

      const defaultAddJob = mockAddJob.getMockImplementation();
      mockAddJob.mockClear();
      mockAddJob
        .mockImplementationOnce(defaultAddJob)
        .mockImplementationOnce(async (...args) => {
          const jobB = await defaultAddJob(...args);
          jobB._state = 'failed';
          await dispatcher.error(jobB.id, {
            ...jobB.data.response,
            data: {
              ...jobB.data.response.data,
              error: 'Fast rollback failure on B'
            }
          });
          return jobB;
        });

      const rbFastFail = await httpRequest({
        method: 'POST',
        urlPath: rollbackUrl(),
        body: { target: canaryTargetGuard() }
      });
      expect(rbFastFail.status).toBe(502);
      expect(rbFastFail.body.status).toBe('rollback_failed');
      expect(rbFastFail.body.reprovisioned).toBe(false);
      expect(rbFastFail.body.rollbackRequired).toBe(true);
      expect(rbFastFail.body.message).toContain('Fast rollback failure on B');
      expect(tX1X4.endpointReprovision.state).toBe('rollback_failed');
      expect(tX1X4.pendingTunnelModification).toBe(true);
    });

  it('R7: backward-compatibility for legacy tunnels missing lifecycleGeneration/tunnelGeneration',
    async () => {
      // 1. Legacy active tunnel with missing lifecycleGeneration completes reprovision + rollback
      delete tX1X4.lifecycleGeneration;
      const startLegacy = await httpRequest({
        method: 'POST',
        urlPath: reprovUrl(),
        body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
      });
      expect(startLegacy.status).toBe(202);
      const [legA, legB] = startLegacy.body.ids;
      await dispatcher.complete(legA, jobsById.get(legA).data.response);
      await dispatcher.complete(legB, jobsById.get(legB).data.response);
      expect(tX1X4.endpointReprovision.state).toBe('completed');
      expect(tX1X4.pendingTunnelModification).toBe(false);
      assertCanaryIdentityPreserved(true);

      // 2. Legacy in-flight doc missing both lifecycleGeneration and op tunnelGeneration
      const nowIso = new Date().toISOString();
      delete tX1X4.lifecycleGeneration;
      tX1X4.pendingTunnelModification = true;
      tX1X4.advancedOptions.usePrivateEndpoints = false;
      tX1X4.endpointReprovision = {
        operationId: 'legacy-inflight-op',
        action: 'reprovision',
        state: 'queued',
        previousUsePrivateEndpoints: false,
        targetUsePrivateEndpoints: true,
        requestedBy: 'ops-admin',
        startedAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
        lastError: '',
        deviceA: {
          machineId: 'x1-machine',
          jobId: 'leg-job-a',
          status: 'queued',
          error: '',
          updatedAt: nowIso
        },
        deviceB: {
          machineId: 'x4-machine',
          jobId: 'leg-job-b',
          status: 'queued',
          error: '',
          updatedAt: nowIso
        }
      };

      // Legacy callback missing tunnelGeneration on gen-0 legacy doc completes and commits cleanly
      await dispatcher.complete('leg-job-a', {
        method: 'tunnelEndpointReprovision',
        data: {
          tunnelId: tX1X4._id.toString(),
          org: orgId.toString(),
          operationId: 'legacy-inflight-op',
          side: 'deviceA'
        }
      });
      expect(tX1X4.endpointReprovision.deviceA.status).toBe('completed');
      await dispatcher.complete('leg-job-b', {
        method: 'tunnelEndpointReprovision',
        data: {
          tunnelId: tX1X4._id.toString(),
          org: orgId.toString(),
          operationId: 'legacy-inflight-op',
          side: 'deviceB'
        }
      });
      expect(tX1X4.endpointReprovision.state).toBe('completed');
      expect(tX1X4.pendingTunnelModification).toBe(false);
      assertCanaryIdentityPreserved(true);

      // 3. Legacy failed doc missing lifecycleGeneration + tunnelGeneration rolls back cleanly
      delete tX1X4.lifecycleGeneration;
      tX1X4.pendingTunnelModification = true;
      tX1X4.advancedOptions.usePrivateEndpoints = false;
      tX1X4.endpointReprovision = {
        operationId: 'legacy-failed-op',
        action: 'reprovision',
        state: 'queued',
        previousUsePrivateEndpoints: false,
        targetUsePrivateEndpoints: true,
        requestedBy: 'ops-admin',
        startedAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
        lastError: '',
        deviceA: {
          machineId: 'x1-machine',
          jobId: 'leg-fail-a',
          status: 'completed',
          error: '',
          updatedAt: nowIso
        },
        deviceB: {
          machineId: 'x4-machine',
          jobId: 'leg-fail-b',
          status: 'queued',
          error: '',
          updatedAt: nowIso
        }
      };
      jobsById.set('leg-fail-b', { id: 'leg-fail-b', _state: 'failed', _error: 'Timeout' });

      mockAddJob.mockClear();
      const rbLegacy = await httpRequest({
        method: 'POST',
        urlPath: rollbackUrl(),
        body: { target: canaryTargetGuard() }
      });
      expect(rbLegacy.status).toBe(202);
      const [rbLA, rbLB] = rbLegacy.body.ids;
      await dispatcher.complete(rbLA, jobsById.get(rbLA).data.response);
      await dispatcher.complete(rbLB, jobsById.get(rbLB).data.response);
      expect(tX1X4.endpointReprovision.state).toBe('rolled_back');
      expect(tX1X4.pendingTunnelModification).toBe(false);
      assertCanaryIdentityPreserved(false);
      assertOtherFivePairsUntouched();
    });

  it('F4-lease: enforces unexpired lease+operationId CAS before each enqueue and on persist; ' +
     'stale worker refuses to enqueue after lease expiry or recovery',
  async () => {
    const defaultAddJob = mockAddJob.getMockImplementation();

    // Case 1: Lease expires BEFORE Device A enqueue (and recovery has not yet run) ->
    //         stale worker MUST refuse to enqueue A or B and leave DB untouched
    const origFindOneAndUpdate = Tunnels.findOneAndUpdate.getMockImplementation();
    let expiredBeforeA = false;
    Tunnels.findOneAndUpdate.mockImplementation((filter, update, options) => {
      const res = origFindOneAndUpdate(filter, update, options);
      if (!expiredBeforeA && update.$set?.endpointReprovision?.state === 'preparing') {
        expiredBeforeA = true;
        // Simulate worker stalling past leaseExpiresAt right after acquiring lock
        tX1X4.endpointReprovision.leaseExpiresAt = new Date(Date.now() - 5000).toISOString();
      }
      return res;
    });

    const staleBeforeARes = await httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });
    Tunnels.findOneAndUpdate.mockImplementation(origFindOneAndUpdate);

    expect(staleBeforeARes.status).toBe(409);
    expect(mockAddJob).not.toHaveBeenCalled();
    expect(tX1X4.endpointReprovision.state).toBe('preparing');

    // Recover the expired op cleanly via rollback
    const recover1 = await httpRequest({
      method: 'POST',
      urlPath: rollbackUrl(),
      body: { target: canaryTargetGuard() }
    });
    expect(recover1.status).toBe(202);
    for (const jid of recover1.body.ids) {
      await dispatcher.complete(jid, jobsById.get(jid).data.response);
    }
    expect(tX1X4.endpointReprovision.state).toBe('rolled_back');
    expect(tX1X4.pendingTunnelModification).toBe(false);

    // Case 2: Worker 1 queues Device A, then stalls -> lease expires -> recovery/rollback
    //         takes over with new operationId -> stale Worker 1 wakes up before Device B enqueue:
    //         MUST refuse to enqueue Device B and MUST NOT clobber Worker 2's rollback!
    mockAddJob.mockClear();
    let releaseWorker1;
    const worker1AtPause = new Promise((resolve) => {
      mockAddJob.mockImplementationOnce(async (...args) => {
        const jobA = await defaultAddJob(...args);
        resolve(jobA);
        await new Promise((resolve) => { releaseWorker1 = resolve; });
        return jobA;
      });
    });

    const worker1Promise = httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });

    await worker1AtPause;
    // Expire Worker 1's lease and run rollback recovery (Worker 2)
    tX1X4.endpointReprovision.leaseExpiresAt = new Date(Date.now() - 5000).toISOString();

    const worker2Rb = await httpRequest({
      method: 'POST',
      urlPath: rollbackUrl(),
      body: { target: canaryTargetGuard() }
    });
    expect(worker2Rb.status).toBe(202);
    const worker2OpId = worker2Rb.body.operationId;
    const worker2Jobs = [...worker2Rb.body.ids];
    const addJobCallsAfterWorker2 = mockAddJob.mock.calls.length;

    // Now wake stale Worker 1 -> MUST refuse to enqueue Device B and MUST NOT clobber Worker 2!
    releaseWorker1();
    const worker1Res = await worker1Promise;

    expect(worker1Res.status).toBe(409);
    // ZERO additional jobs enqueued by stale Worker 1 after Worker 2 took over!
    expect(mockAddJob.mock.calls.length).toBe(addJobCallsAfterWorker2);
    expect(tX1X4.endpointReprovision.operationId).toBe(worker2OpId);
    expect(tX1X4.endpointReprovision.state).toBe('rollback_queued');

    // Worker 2 completes cleanly
    for (const jid of worker2Jobs) {
      await dispatcher.complete(jid, jobsById.get(jid).data.response);
    }
    expect(tX1X4.endpointReprovision.state).toBe('rolled_back');
    expect(tX1X4.pendingTunnelModification).toBe(false);

    // Case 3: Lease expires AFTER Device B enqueue, BEFORE finalizeQueuedState ->
    //         finalizeQueuedState MUST refuse stale owner and NOT transition to queued/completed
    mockAddJob.mockClear();
    mockAddJob
      .mockImplementationOnce(defaultAddJob)
      .mockImplementationOnce(async (...args) => {
        const jobB = await defaultAddJob(...args);
        // Lease expires right before finalizeQueuedState runs
        tX1X4.endpointReprovision.leaseExpiresAt = new Date(Date.now() - 5000).toISOString();
        return jobB;
      });

    const staleFinalizeRes = await httpRequest({
      method: 'POST',
      urlPath: reprovUrl(),
      body: { usePrivateEndpoints: true, target: canaryTargetGuard() }
    });
    expect(staleFinalizeRes.status).toBe(409);
    expect(tX1X4.endpointReprovision.state).not.toBe('queued');
    expect(tX1X4.endpointReprovision.state).not.toBe('completed');
    expect(tX1X4.pendingTunnelModification).toBe(true);
    expect(tX1X4.advancedOptions.usePrivateEndpoints).toBe(false);
    assertOtherFivePairsUntouched();
  });
});
