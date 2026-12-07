/** @jest-environment node */
'use strict';

// Load ESM cidr-tools through Node rather than Jest 29's CJS loader.
jest.mock(
  'cidr-tools',
  () => process.getBuiltinModule('module').createRequire(__filename)('cidr-tools')
);

// Keep strictly offline: prevent Mongoose models from opening live MongoDB connections.
jest.mock('../mongoConns', () => {
  const mongoose = require('mongoose');
  const main = mongoose.createConnection();
  const analytics = mongoose.createConnection();
  const vpn = mongoose.createConnection();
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

jest.mock('redis', () => ({
  createClient: jest.fn(() => ({
    on: jest.fn(),
    auth: jest.fn(),
    quit: jest.fn(),
    connect: jest.fn()
  }))
}));

const CANARY_KEYS = {
  key1: 'aa11bb22cc33dd44ee55ff6677889900',
  key2: '11223344556677889900aabbccddeeff',
  key3: 'ffeeddccbbaa00998877665544332211',
  key4: '00998877665544332211ffeeddccbbaa'
};

let mockFenceEnabled = false;
let mockRelayEnabled = false;

jest.mock('../configs', () => () => ({
  get: (key) => {
    if (key === 'brokerPreDispatchFenceEnabled') return mockFenceEnabled;
    if (key === 'brokerOutboxRelayEnabled') return mockRelayEnabled;
    return {
      kuePrefix: 'testq',
      redisUrl: 'redis://127.0.0.1:6379',
      redisTotalRetryTime: 1000,
      redisTotalAttempts: 1,
      jobTimeout: 60000,
      tunnelPort: '4789',
      globalTunnelMtu: 1500,
      defaultTunnelOspfCost: 100,
      tcpClampingHeaderSize: 40,
      ikev2Lifetime: 3600,
      ikev2LifetimePhase1: 28800,
      ikev2Pfs: true
    }[key];
  }
}));

const capturedLogs = [];
jest.mock('../logging/logging', () => () => ({
  error: jest.fn((msg, ctx) => capturedLogs.push({ level: 'error', msg, ctx })),
  warn: jest.fn((msg, ctx) => capturedLogs.push({ level: 'warn', msg, ctx })),
  info: jest.fn((msg, ctx) => capturedLogs.push({ level: 'info', msg, ctx })),
  debug: jest.fn((msg, ctx) => capturedLogs.push({ level: 'debug', msg, ctx })),
  verbose: jest.fn((msg, ctx) => capturedLogs.push({ level: 'verbose', msg, ctx }))
}));

const mockIsConnected = jest.fn(() => true);
const mockDeviceSendMessage = jest.fn();
jest.mock('../websocket/Connections', () => () => ({
  isConnected: mockIsConnected,
  isSocketAlive: jest.fn(() => true),
  deviceSendMessage: mockDeviceSendMessage,
  getDeviceInfo: jest.fn(() => ({ socket: {}, deviceObj: { _id: 'devA' } })),
  deviceDisconnect: jest.fn(),
  devices: { updateDeviceInfo: jest.fn() }
}));

const mockAddJob = jest.fn();
const mockGetJobById = jest.fn();
jest.mock('../utils/deviceQueue', () => () => ({
  addJob: mockAddJob,
  getJobById: mockGetJobById,
  registerJobRemoveCallback: jest.fn(),
  registerJobErrorCallback: jest.fn()
}));

jest.mock('../periodic/deviceStatus', () => () => ({
  getTunnelStatus: jest.fn(() => ({})),
  getDeviceStatus: jest.fn(() => ({})),
  clearTunnelStatus: jest.fn()
}));

jest.mock('../periodic/statusesInDb', () => () => ({}));
jest.mock('../notifications/notifications', () => () => ({
  resolveNotificationsOfDeletedTunnels: jest.fn(async () => {})
}));
jest.mock('../deviceLogic/publicAddressLimiter', () => ({
  release: jest.fn(async () => {})
}));

const mongoose = require('mongoose');
const Tunnels = require('../models/tunnels');
const Organizations = require('../models/organizations');
const { devices: DevicesModel } = require('../models/devices');
const DeviceDispatchOutbox = require('../models/deviceDispatchOutbox');
const tunnelEndpointReprovision = require('../deviceLogic/tunnelEndpointReprovision');
const { assertMetadataOnlyPayload } = require('../broker/dispatchOutbox');
const { createTunnelOperationHydrator } = require('../broker/tunnelOperationHydrator');
const { prepareTunnelAddJob, prepareTunnelRemoveJob } = require('../deviceLogic/tunnels');

const orgId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439001');
const tunnelId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439100');
const devAId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439201');
const devBId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439202');
const ifcAId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439301');
const ifcBId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439302');

const MACHINE_A = 'device-machine-a-0001';
const MACHINE_B = 'device-machine-b-0002';

function makeOrgDoc () {
  return {
    _id: orgId,
    name: 'OutboxLabOrg',
    encryptionMethod: 'psk',
    tunnelRange: '10.100.0.0',
    vxlanPort: '4789'
  };
}

function makeWanIfc (id, ipv4, publicIp, publicPort) {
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
    bandwidthMbps: { tx: 100, rx: 100 }
  };
  ifc.toObject = () => ({ ...ifc });
  return ifc;
}

function makeDeviceDoc (id, machineId, hostname, ifc) {
  return {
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
        interfaces: this.interfaces.map((i) => (i.toObject ? i.toObject() : { ...i }))
      };
    }
  };
}

function getPath (obj, dotted) {
  return dotted.split('.').reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
}

function setPath (obj, dotted, value) {
  const parts = dotted.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (cur[p] == null || typeof cur[p] !== 'object') cur[p] = {};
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
  if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) return Date.parse(v);
  return v;
}

function matchCondition (actual, expected) {
  if (
    expected &&
    typeof expected === 'object' &&
    !(expected instanceof mongoose.Types.ObjectId) &&
    !(expected instanceof Date) &&
    !Array.isArray(expected)
  ) {
    if ('$exists' in expected) {
      const exists = actual !== undefined;
      if (exists !== expected.$exists) return false;
    }
    if ('$ne' in expected && normVal(actual) === normVal(expected.$ne)) return false;
    if ('$in' in expected) {
      const list = expected.$in.map(normVal);
      if (!list.includes(normVal(actual))) return false;
    }
    if ('$nin' in expected) {
      const list = expected.$nin.map(normVal);
      if (list.includes(normVal(actual))) return false;
    }
    if ('$gt' in expected) {
      if (actual == null || !(toComparable(actual) > toComparable(expected.$gt))) return false;
    }
    if ('$gte' in expected) {
      if (actual == null || !(toComparable(actual) >= toComparable(expected.$gte))) return false;
    }
    if ('$lt' in expected) {
      if (actual == null || !(toComparable(actual) < toComparable(expected.$lt))) return false;
    }
    if ('$lte' in expected) {
      if (actual == null || !(toComparable(actual) <= toComparable(expected.$lte))) return false;
    }
    return true;
  }
  if (expected === null) return actual === null || actual === undefined;
  return normVal(actual) === normVal(expected);
}

function matchesDoc (doc, filter = {}) {
  for (const [key, expected] of Object.entries(filter)) {
    if (key === '$and') {
      if (!expected.every((sub) => matchesDoc(doc, sub))) return false;
      continue;
    }
    if (key === '$or') {
      if (!expected.some((sub) => matchesDoc(doc, sub))) return false;
      continue;
    }
    if (!matchCondition(getPath(doc, key), expected)) return false;
  }
  return true;
}

function applyMongoUpdate (doc, update = {}) {
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      setPath(doc, k, v === null ? null : JSON.parse(JSON.stringify(v)));
    }
  }
  if (update.$inc) {
    for (const [k, delta] of Object.entries(update.$inc)) {
      const cur = getPath(doc, k) || 0;
      setPath(doc, k, cur + delta);
    }
  }
}

function createInMemoryOutboxStore () {
  const docs = [];

  return {
    _docs: docs,
    async create (doc) {
      const dupOp = docs.find((d) => d.opId === doc.opId && d.machineId === doc.machineId);
      if (dupOp) {
        const err = new Error('E11000 duplicate key error: opId+machineId');
        err.code = 11000;
        throw err;
      }
      const dupRev = docs.find((d) =>
        d.entityType === doc.entityType &&
        d.entityId === doc.entityId &&
        d.machineId === doc.machineId &&
        d.revision === doc.revision
      );
      if (dupRev) {
        const err = new Error('E11000 duplicate key error: entity+revision');
        err.code = 11000;
        throw err;
      }
      const stored = JSON.parse(JSON.stringify(doc));
      stored._id = new mongoose.Types.ObjectId().toString();
      stored.createdAt = doc.createdAt instanceof Date ? new Date(doc.createdAt) : doc.createdAt;
      stored.updatedAt = doc.updatedAt instanceof Date ? new Date(doc.updatedAt) : doc.updatedAt;
      docs.push(stored);
      return stored;
    },
    async findOne (filter) {
      return docs.find((d) => matchesDoc(d, filter)) || null;
    },
    async updateOne (filter, update) {
      const found = docs.find((d) => matchesDoc(d, filter));
      if (!found) return { matchedCount: 0, modifiedCount: 0 };
      applyMongoUpdate(found, update);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async updateMany (filter, update) {
      let count = 0;
      for (const d of docs) {
        if (matchesDoc(d, filter)) {
          applyMongoUpdate(d, update);
          count += 1;
        }
      }
      return { matchedCount: count, modifiedCount: count };
    },
    async findOneAndUpdate (filter, update, opts = {}) {
      const found = docs.find((d) => matchesDoc(d, filter));
      if (!found) return null;
      const before = JSON.parse(JSON.stringify(found));
      applyMongoUpdate(found, update);
      return opts.new ? found : before;
    }
  };
}

function assertNoSecretsOrTasksAnywhere (value) {
  const serialized = JSON.stringify(value);
  for (const secret of Object.values(CANARY_KEYS)) {
    expect(serialized).not.toContain(secret);
  }
  expect(serialized).not.toContain('crypto-key');
  expect(serialized).not.toContain('integr-key');
  expect(serialized).not.toContain('add-tunnel');
  expect(serialized).not.toContain('remove-tunnel');
  expect(serialized).not.toContain('"tasks"');
}

describe('tunnelEndpointReprovision durable outbox handoff (feature-gated)', () => {
  let orgDoc;
  let devA;
  let devB;
  let tunnelDoc;
  let outboxStore;
  let nextJobId;
  let queuedJobs;
  let targetGuard;

  function makeQuery (result) {
    const q = {
      populate () { return q; },
      select () { return q; },
      lean () { return q; },
      exec () { return Promise.resolve(result); },
      then (resolve, reject) { return Promise.resolve(result).then(resolve, reject); },
      catch (reject) { return Promise.resolve(result).catch(reject); }
    };
    return q;
  }

  function hydrateTunnelView (doc) {
    if (!doc) return null;
    const clone = {
      ...doc,
      deviceA: devA,
      deviceB: devB,
      org: orgDoc,
      tunnelKeys: doc.tunnelKeys ? { ...doc.tunnelKeys } : null,
      advancedOptions: doc.advancedOptions ? { ...doc.advancedOptions } : null,
      endpointReprovision: doc.endpointReprovision
        ? JSON.parse(JSON.stringify(doc.endpointReprovision))
        : null
    };
    clone.toObject = () => ({ ...clone });
    return clone;
  }

  beforeEach(() => {
    jest.restoreAllMocks();
    capturedLogs.length = 0;
    mockFenceEnabled = false;
    mockRelayEnabled = false;
    mockIsConnected.mockReset();
    mockIsConnected.mockReturnValue(true);
    mockDeviceSendMessage.mockReset();
    nextJobId = 1;
    queuedJobs = [];

    orgDoc = makeOrgDoc();
    devA = makeDeviceDoc(
      devAId,
      MACHINE_A,
      'edge-a',
      makeWanIfc(ifcAId, '192.168.100.10', '203.0.113.10', 4789)
    );
    devB = makeDeviceDoc(
      devBId,
      MACHINE_B,
      'edge-b',
      makeWanIfc(ifcBId, '192.168.100.20', '198.51.100.20', 4789)
    );

    tunnelDoc = {
      _id: tunnelId,
      org: orgId,
      num: 7,
      isActive: true,
      lifecycleGeneration: 2,
      dispatchRevision: 0,
      isPending: false,
      pendingTunnelModification: false,
      pendingTunnelModificationToken: null,
      encryptionMethod: 'psk',
      deviceA: devAId,
      deviceB: devBId,
      interfaceA: ifcAId,
      interfaceB: ifcBId,
      peer: null,
      tunnelKeys: { ...CANARY_KEYS },
      advancedOptions: {
        mtu: '',
        mssClamp: '',
        ospfCost: '',
        ospfArea: '',
        routing: 'ospf',
        usePrivateEndpoints: false
      },
      endpointReprovision: null
    };

    targetGuard = {
      num: 7,
      deviceA: devAId.toString(),
      deviceB: devBId.toString(),
      interfaceA: ifcAId.toString(),
      interfaceB: ifcBId.toString()
    };

    outboxStore = createInMemoryOutboxStore();
    if (typeof tunnelEndpointReprovision.configureOutboxRuntime === 'function') {
      tunnelEndpointReprovision.configureOutboxRuntime({ outboxStore });
    }

    mockAddJob.mockReset();
    mockAddJob.mockImplementation(async (machineId, username, org, message, response, opts) => {
      const id = String(nextJobId++);
      const jobRecord = {
        id,
        machineId,
        username,
        org,
        message: JSON.parse(JSON.stringify(message)),
        response: JSON.parse(JSON.stringify(response)),
        opts: opts ? JSON.parse(JSON.stringify(opts)) : null,
        _state: 'inactive',
        _error: null
      };
      queuedJobs.push(jobRecord);
      return { id, data: { message: jobRecord.message, response: jobRecord.response } };
    });

    mockGetJobById.mockReset();
    mockGetJobById.mockImplementation(async (id) => {
      const found = queuedJobs.find((j) => j.id === String(id));
      if (!found) return null;
      return {
        id: found.id,
        _state: found._state,
        _error: found._error,
        data: { message: found.message, response: found.response }
      };
    });

    jest.spyOn(Organizations, 'findOne').mockImplementation(() => makeQuery(orgDoc));
    jest.spyOn(Organizations, 'findById').mockImplementation(() => makeQuery(orgDoc));
    jest.spyOn(DevicesModel, 'find').mockImplementation(() => makeQuery([devA, devB]));
    jest.spyOn(DevicesModel, 'aggregate').mockReturnValue({
      allowDiskUse: jest.fn().mockResolvedValue([])
    });
    jest.spyOn(DevicesModel, 'findOne').mockImplementation((filter = {}) => {
      const target = [devA, devB].find((d) => matchesDoc(d, filter)) || null;
      return makeQuery(target);
    });
    jest.spyOn(DevicesModel, 'findById').mockImplementation((id) => {
      const s = String(id);
      const target = s === devA._id.toString() ? devA : (s === devB._id.toString() ? devB : null);
      return makeQuery(target);
    });
    jest.spyOn(Tunnels, 'find').mockImplementation((filter = {}) => {
      return makeQuery(matchesDoc(tunnelDoc, filter) ? [hydrateTunnelView(tunnelDoc)] : []);
    });
    jest.spyOn(Tunnels, 'findOne').mockImplementation((filter) => {
      return makeQuery(matchesDoc(tunnelDoc, filter) ? hydrateTunnelView(tunnelDoc) : null);
    });
    jest.spyOn(Tunnels, 'findOneAndUpdate').mockImplementation((filter, update, opts = {}) => {
      if (!matchesDoc(tunnelDoc, filter)) return makeQuery(null);
      const before = hydrateTunnelView(tunnelDoc);
      applyMongoUpdate(tunnelDoc, update);
      return makeQuery(opts.new ? hydrateTunnelView(tunnelDoc) : before);
    });
    jest.spyOn(Tunnels, 'updateOne').mockImplementation(async (filter, update) => {
      if (!matchesDoc(tunnelDoc, filter)) return { matchedCount: 0, modifiedCount: 0 };
      applyMongoUpdate(tunnelDoc, update);
      return { matchedCount: 1, modifiedCount: 1 };
    });
  });

  afterEach(() => {
    if (typeof tunnelEndpointReprovision.resetOutboxRuntime === 'function') {
      tunnelEndpointReprovision.resetOutboxRuntime();
    }
    jest.restoreAllMocks();
  });

  test('Tunnels schema declares monotonic dispatchRevision and endpointReprovision.revision',
    () => {
      expect(Tunnels.schema.path('dispatchRevision')).toBeDefined();
      expect(Tunnels.schema.path('endpointReprovision').schema.path('revision')).toBeDefined();
    });

  test('maintains exact legacy path when default-OFF flags are disabled (both or either OFF)',
    async () => {
      // Both OFF by default
      const resLegacy = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: targetGuard,
        user: { username: 'admin' }
      });

      expect(resLegacy.code).toBe(202);
      expect(outboxStore._docs).toHaveLength(0);
      expect(queuedJobs).toHaveLength(2);
      expect(queuedJobs[0].response.method).toBe('tunnelEndpointReprovision');
      expect(Array.isArray(queuedJobs[0].message.tasks)).toBe(true);
      expect(queuedJobs[0].message.fence).toBeUndefined();
      expect(tunnelDoc.dispatchRevision).toBe(0);

      // Only brokerPreDispatchFenceEnabled ON, brokerOutboxRelayEnabled OFF -> still legacy!
      tunnelDoc.pendingTunnelModification = false;
      tunnelDoc.endpointReprovision = null;
      queuedJobs.length = 0;
      mockFenceEnabled = true;
      mockRelayEnabled = false;

      const resHalfFlag = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: targetGuard,
        user: { username: 'admin' }
      });

      expect(resHalfFlag.code).toBe(202);
      expect(outboxStore._docs).toHaveLength(0);
      expect(queuedJobs).toHaveLength(2);
      expect(queuedJobs[0].response.method).toBe('tunnelEndpointReprovision');
      expect(Array.isArray(queuedJobs[0].message.tasks)).toBe(true);
    });

  test('creates immutable per-side outbox intents and metadata-only Kue envelopes when flags ON',
    async () => {
      mockFenceEnabled = true;
      mockRelayEnabled = true;

      const res = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: targetGuard,
        user: { username: 'operator1' }
      });

      expect(res.code).toBe(202);
      expect(res.body.ids).toEqual(['1', '2']);
      expect(tunnelDoc.dispatchRevision).toBe(1);
      expect(tunnelDoc.endpointReprovision.revision).toBe(1);
      expect(tunnelDoc.endpointReprovision.tunnelGeneration).toBe(2);
      expect(tunnelDoc.endpointReprovision.state).toBe('queued');

      const opId = res.body.operationId;
      expect(outboxStore._docs).toHaveLength(2);

      const recA = outboxStore._docs.find((d) => d.side === 'deviceA');
      const recB = outboxStore._docs.find((d) => d.side === 'deviceB');
      expect(recA).toMatchObject({
        opId,
        org: orgId.toString(),
        entityType: 'tunnel',
        entityId: tunnelId.toString(),
        machineId: MACHINE_A,
        side: 'deviceA',
        revision: 1,
        action: 'reprovision',
        status: 'queued',
        kueJobId: '1',
        intent: {
          targetUsePrivateEndpoints: true,
          previousUsePrivateEndpoints: false,
          lifecycleGeneration: 2,
          tunnelNum: 7,
          encryptionMethod: 'psk',
          trigger: 'reprovision'
        }
      });
      expect(recB).toMatchObject({
        opId,
        org: orgId.toString(),
        entityType: 'tunnel',
        entityId: tunnelId.toString(),
        machineId: MACHINE_B,
        side: 'deviceB',
        revision: 1,
        action: 'reprovision',
        status: 'queued',
        kueJobId: '2',
        intent: {
          targetUsePrivateEndpoints: true,
          previousUsePrivateEndpoints: false,
          lifecycleGeneration: 2,
          tunnelNum: 7,
          encryptionMethod: 'psk',
          trigger: 'reprovision'
        }
      });

      // Validate every Kue job envelope strictly matches allowlisted metadata-only schema
      expect(queuedJobs).toHaveLength(2);
      for (const job of queuedJobs) {
        expect(job.response).toEqual({ method: 'fencedOutbox', data: {} });
        expect(job.message.tasks).toBeUndefined();
        expect(job.message.fence).toMatchObject({
          version: 1,
          opId,
          revision: 1,
          entityType: 'tunnel',
          entityId: tunnelId.toString(),
          action: 'reprovision'
        });
        assertMetadataOnlyPayload({
          message: job.message,
          response: job.response,
          metadata: {
            target: job.machineId,
            username: job.username,
            org: job.org,
            init: false,
            jobUpdated: false
          }
        });
      }

      // Zero PSKs or tasks in outbox docs, Kue payloads, API response, or logs
      assertNoSecretsOrTasksAnywhere(outboxStore._docs);
      assertNoSecretsOrTasksAnywhere(queuedJobs);
      assertNoSecretsOrTasksAnywhere(res);
      assertNoSecretsOrTasksAnywhere(capturedLogs);

      // Verify Mongoose schema validator accepts both created outbox records
      for (const doc of outboxStore._docs) {
        const modelDoc = new DeviceDispatchOutbox(doc);
        await expect(modelDoc.validate()).resolves.toBeUndefined();
      }

      // Verify Phase 3 tunnelOperationHydrator can hydrate both per-side outbox intents cleanly
      const hydrator = createTunnelOperationHydrator({
        tunnelsModel: Tunnels,
        prepareTunnelAddJob,
        prepareTunnelRemoveJob
      });
      for (const rec of [recA, recB]) {
        const tasks = await hydrator(
          rec,
          {
            version: 1,
            opId: rec.opId,
            revision: rec.revision,
            entityType: rec.entityType,
            entityId: rec.entityId,
            machineId: rec.machineId,
            side: rec.side,
            action: rec.action
          },
          { outboxStore }
        );
        expect(Array.isArray(tasks)).toBe(true);
        expect(tasks.length).toBeGreaterThan(0);
      }
    });

  test('supersedes prior claimable per-side outbox intents on rollback with monotonic revision',
    async () => {
      mockFenceEnabled = true;
      mockRelayEnabled = true;

      // Step 1: Initial reprovision creates rev=1 for both A and B, then B fails in Kue
      const reprovRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: targetGuard,
        user: { username: 'operator1' }
      });
      expect(reprovRes.code).toBe(202);
      const op1 = reprovRes.body.operationId;

      // Simulate abandoned preparing lease (recoverable without inferring device failure from Kue)
      // while both rev=1 per-side outbox intents remain claimable ('queued')
      tunnelDoc.endpointReprovision.state = 'preparing';
      tunnelDoc.endpointReprovision.leaseExpiresAt = new Date(Date.now() - 120000);

      // Step 2: Rollback allocates rev=2 on same lifecycleGeneration=2 and supersedes rev=1
      const rbRes = await tunnelEndpointReprovision.startRollback({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        target: targetGuard,
        user: { username: 'operator2' }
      });

      expect(rbRes.code).toBe(202);
      const op2 = rbRes.body.operationId;
      expect(op2).not.toBe(op1);
      expect(tunnelDoc.dispatchRevision).toBe(2);
      expect(tunnelDoc.endpointReprovision.revision).toBe(2);
      expect(tunnelDoc.lifecycleGeneration).toBe(2);

      const oldA = outboxStore._docs.find((d) => d.opId === op1 && d.side === 'deviceA');
      const oldB = outboxStore._docs.find((d) => d.opId === op1 && d.side === 'deviceB');
      const newA = outboxStore._docs.find((d) => d.opId === op2 && d.side === 'deviceA');
      const newB = outboxStore._docs.find((d) => d.opId === op2 && d.side === 'deviceB');

      expect(oldA.status).toBe('superseded');
      expect(oldB.status).toBe('superseded');
      expect(newA).toMatchObject({
        opId: op2,
        machineId: MACHINE_A,
        side: 'deviceA',
        revision: 2,
        action: 'rollback',
        status: 'queued',
        intent: {
          targetUsePrivateEndpoints: false,
          previousUsePrivateEndpoints: false,
          lifecycleGeneration: 2,
          tunnelNum: 7,
          encryptionMethod: 'psk',
          trigger: 'rollback'
        }
      });
      expect(newB).toMatchObject({
        opId: op2,
        machineId: MACHINE_B,
        side: 'deviceB',
        revision: 2,
        action: 'rollback',
        status: 'queued'
      });

      assertNoSecretsOrTasksAnywhere(outboxStore._docs);
      assertNoSecretsOrTasksAnywhere(queuedJobs);
    });

  test('failure rollback safety: pre-outbox error restores lock while burning dispatchRevision',
    async () => {
      mockFenceEnabled = true;
      mockRelayEnabled = true;

      // Fail outbox creation on deviceA before any outbox record is persisted
      const failingStore = {
        ...outboxStore,
        create: jest.fn(async () => {
          throw new Error('Mongo write failed before insert');
        })
      };
      tunnelEndpointReprovision.configureOutboxRuntime({ outboxStore: failingStore });

      await expect(
        tunnelEndpointReprovision.startReprovision({
          tunnelId: tunnelId.toString(),
          orgList: [orgId.toString()],
          usePrivateEndpoints: true,
          target: targetGuard,
          user: { username: 'operator1' }
        })
      ).rejects.toMatchObject({ status: 502 });

      // Lock restored cleanly, zero outbox docs/Kue jobs, dispatchRevision monotonically burned
      expect(tunnelDoc.pendingTunnelModification).toBe(false);
      expect(tunnelDoc.endpointReprovision).toBeNull();
      expect(tunnelDoc.dispatchRevision).toBe(1);
      expect(outboxStore._docs).toHaveLength(0);
      expect(queuedJobs).toHaveLength(0);

      // Next attempt succeeds with revision=2 without collision
      tunnelEndpointReprovision.configureOutboxRuntime({ outboxStore });
      const retryRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: targetGuard,
        user: { username: 'operator1' }
      });
      expect(retryRes.code).toBe(202);
      expect(tunnelDoc.dispatchRevision).toBe(2);
      expect(outboxStore._docs.map((d) => d.revision)).toEqual([2, 2]);
    });

  test('failure rollback safety: deviceA enqueue failure preserves lock and supersedes on rollback',
    async () => {
      mockFenceEnabled = true;
      mockRelayEnabled = true;

      mockAddJob.mockRejectedValueOnce(new Error('Redis ECONNREFUSED'));

      const failRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: targetGuard,
        user: { username: 'operator1' }
      });

      expect(failRes.code).toBe(502);
      expect(failRes.body.rollbackRequired).toBe(true);
      expect(failRes.body.status).toBe('partial_queue_failed');

      // Durable lock MUST NOT be released because deviceA outbox intent is in pending_enqueue
      expect(tunnelDoc.pendingTunnelModification).toBe(true);
      expect(tunnelDoc.endpointReprovision.state).toBe('partial_queue_failed');
      expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('enqueue_uncertain');
      expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('not_queued');

      expect(outboxStore._docs).toHaveLength(1);
      expect(outboxStore._docs[0]).toMatchObject({
        side: 'deviceA',
        revision: 1,
        status: 'pending_enqueue',
        enqueueAttempts: 1
      });

      // Subsequent rollback supersedes deviceA rev=1 with rev=2 without touching unqueued deviceB
      const rbRes = await tunnelEndpointReprovision.startRollback({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        target: targetGuard,
        user: { username: 'operator1' }
      });

      expect(rbRes.code).toBe(202);
      expect(tunnelDoc.dispatchRevision).toBe(2);
      expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('not_required');
      const rev1A = outboxStore._docs.find((d) => d.revision === 1 && d.side === 'deviceA');
      const rev2A = outboxStore._docs.find((d) => d.revision === 2 && d.side === 'deviceA');
      expect(rev1A.status).toBe('superseded');
      expect(rev2A.status).toBe('queued');
      expect(rev2A.action).toBe('rollback');
      expect(outboxStore._docs.filter((d) => d.side === 'deviceB')).toHaveLength(0);
    });

  test('failure rollback safety: deviceB enqueue failure marks B uncertain so rollback covers both',
    async () => {
      mockFenceEnabled = true;
      mockRelayEnabled = true;

      let callNum = 0;
      const origImpl = mockAddJob.getMockImplementation();
      mockAddJob.mockImplementation(async (...args) => {
        callNum += 1;
        if (callNum === 2) {
          throw new Error('Redis timeout on deviceB');
        }
        return origImpl(...args);
      });

      const failRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: targetGuard,
        user: { username: 'operator1' }
      });

      expect(failRes.code).toBe(502);
      expect(failRes.body.rollbackRequired).toBe(true);
      expect(tunnelDoc.pendingTunnelModification).toBe(true);
      expect(tunnelDoc.endpointReprovision.state).toBe('partial_queue_failed');
      expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('queued');
      // Critical invariant: deviceB outbox intent WAS persisted -> MUST be enqueue_uncertain
      expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('enqueue_uncertain');

      expect(outboxStore._docs).toHaveLength(2);
      expect(outboxStore._docs.find((d) => d.side === 'deviceA').status).toBe('queued');
      expect(outboxStore._docs.find((d) => d.side === 'deviceB').status).toBe('pending_enqueue');

      // Rollback MUST create rev=2 for BOTH deviceA and deviceB, superseding both rev=1 intents!
      const rbRes = await tunnelEndpointReprovision.startRollback({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        target: targetGuard,
        user: { username: 'operator1' }
      });

      expect(rbRes.code).toBe(202);
      expect(tunnelDoc.dispatchRevision).toBe(2);
      expect(outboxStore._docs.find((d) => d.revision === 1 && d.side === 'deviceA').status)
        .toBe('superseded');
      expect(outboxStore._docs.find((d) => d.revision === 1 && d.side === 'deviceB').status)
        .toBe('superseded');
      expect(outboxStore._docs.find((d) => d.revision === 2 && d.side === 'deviceA').status)
        .toBe('queued');
      expect(outboxStore._docs.find((d) => d.revision === 2 && d.side === 'deviceB').status)
        .toBe('queued');
      assertNoSecretsOrTasksAnywhere(outboxStore._docs);
      assertNoSecretsOrTasksAnywhere(queuedJobs);
    });

  test('failure rollback safety: deviceB disconnect before outbox creation leaves B without outbox',
    async () => {
      mockFenceEnabled = true;
      mockRelayEnabled = true;

      let bChecks = 0;
      mockIsConnected.mockImplementation((machineId) => {
        if (machineId === MACHINE_B) {
          bChecks += 1;
          // Connected at startReprovision (#1) and pre-A (#2), disconnected before B (#3)
          return bChecks < 3;
        }
        return true;
      });

      const failRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: targetGuard,
        user: { username: 'operator1' }
      });

      expect(failRes.code).toBe(409);
      expect(failRes.body.rollbackRequired).toBe(true);
      expect(tunnelDoc.endpointReprovision.state).toBe('partial_queue_failed');
      expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('queued');
      expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('enqueue_failed');
      expect(tunnelDoc.endpointReprovision.deviceB.jobId).toBeNull();
      // Only deviceA outbox record was created; deviceB has none
      expect(outboxStore._docs).toHaveLength(1);
      expect(outboxStore._docs[0].side).toBe('deviceA');

      // Even while deviceB remains disconnected, rollback restores deviceA and supersedes A rev=1
      const rbRes = await tunnelEndpointReprovision.startRollback({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        target: targetGuard,
        user: { username: 'operator1' }
      });

      expect(rbRes.code).toBe(202);
      expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('not_required');
      expect(outboxStore._docs.find((d) => d.revision === 1 && d.side === 'deviceA').status)
        .toBe('superseded');
      expect(outboxStore._docs.find((d) => d.revision === 2 && d.side === 'deviceA').status)
        .toBe('queued');
    });

  test('preserves monotonic dispatchRevision across tunnel deactivation/reactivation slot reuse',
    async () => {
      mockFenceEnabled = true;
      mockRelayEnabled = true;

      const res1 = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: targetGuard,
        user: { username: 'operator1' }
      });
      expect(res1.code).toBe(202);
      expect(tunnelDoc.dispatchRevision).toBe(1);

      // Simulate deactivation + reactivation of same tunnel slot _id (lifecycleGeneration 2 -> 4)
      tunnelDoc.pendingTunnelModification = false;
      tunnelDoc.endpointReprovision = null;
      tunnelDoc.lifecycleGeneration = 4;
      tunnelDoc.advancedOptions.usePrivateEndpoints = false;

      const res2 = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: targetGuard,
        user: { username: 'operator1' }
      });

      expect(res2.code).toBe(202);
      expect(tunnelDoc.dispatchRevision).toBe(2);
      expect(outboxStore._docs.find((d) => d.revision === 1 && d.side === 'deviceA').status)
        .toBe('superseded');
      expect(outboxStore._docs.find((d) => d.revision === 2 && d.side === 'deviceA').intent)
        .toMatchObject({ lifecycleGeneration: 4 });
    });

  test('buildSideOutboxIntent produces frozen authoritative intent and rejects invalid state',
    () => {
      expect(typeof tunnelEndpointReprovision.buildSideOutboxIntent).toBe('function');

      tunnelDoc.dispatchRevision = 3;
      tunnelDoc.endpointReprovision = {
        operationId: 'op-auth-3',
        tunnelGeneration: 2,
        revision: 3,
        action: 'reprovision',
        state: 'preparing',
        previousUsePrivateEndpoints: false,
        targetUsePrivateEndpoints: true,
        deviceA: { machineId: MACHINE_A, jobId: null, status: 'pending' },
        deviceB: { machineId: MACHINE_B, jobId: null, status: 'pending' }
      };

      const intentA = tunnelEndpointReprovision.buildSideOutboxIntent({
        tunnel: hydrateTunnelView(tunnelDoc),
        side: 'deviceA'
      });

      expect(Object.isFrozen(intentA)).toBe(true);
      expect(Object.isFrozen(intentA.intent)).toBe(true);
      expect(intentA).toEqual({
        org: orgId.toString(),
        entityType: 'tunnel',
        entityId: tunnelId.toString(),
        machineId: MACHINE_A,
        side: 'deviceA',
        opId: 'op-auth-3',
        revision: 3,
        action: 'reprovision',
        intent: {
          targetUsePrivateEndpoints: true,
          previousUsePrivateEndpoints: false,
          lifecycleGeneration: 2,
          tunnelNum: 7,
          encryptionMethod: 'psk',
          trigger: 'reprovision'
        }
      });

      // Generation mismatch must fail closed
      tunnelDoc.endpointReprovision.tunnelGeneration = 1;
      expect(() => tunnelEndpointReprovision.buildSideOutboxIntent({
        tunnel: hydrateTunnelView(tunnelDoc),
        side: 'deviceA'
      })).toThrow(/lifecycleGeneration/i);

      // Revision mismatch must fail closed
      tunnelDoc.endpointReprovision.tunnelGeneration = 2;
      tunnelDoc.endpointReprovision.revision = 99;
      expect(() => tunnelEndpointReprovision.buildSideOutboxIntent({
        tunnel: hydrateTunnelView(tunnelDoc),
        side: 'deviceA'
      })).toThrow(/dispatchRevision/i);
    });

  test('handles legacy tunnel doc without dispatchRevision and allocates revision=1 atomically',
    async () => {
      mockFenceEnabled = true;
      mockRelayEnabled = true;
      delete tunnelDoc.dispatchRevision;

      const res = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: targetGuard,
        user: { username: 'operator1' }
      });

      expect(res.code).toBe(202);
      expect(tunnelDoc.dispatchRevision).toBe(1);
      expect(tunnelDoc.endpointReprovision.revision).toBe(1);
      expect(outboxStore._docs).toHaveLength(2);
      expect(outboxStore._docs.map((d) => d.revision)).toEqual([1, 1]);
    });

  test('failure rollback safety: post-insert supersession error keeps durable lock (fail-closed)',
    async () => {
      mockFenceEnabled = true;
      mockRelayEnabled = true;

      const partiallyFailingStore = {
        ...outboxStore,
        updateMany: jest.fn(async () => {
          throw new Error('Transient Mongo error during supersession updateMany');
        })
      };
      tunnelEndpointReprovision.configureOutboxRuntime({ outboxStore: partiallyFailingStore });

      const res = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: targetGuard,
        user: { username: 'operator1' }
      });

      expect(res.code).toBe(502);
      expect(res.body.rollbackRequired).toBe(true);
      expect(tunnelDoc.pendingTunnelModification).toBe(true);
      expect(tunnelDoc.endpointReprovision.state).toBe('partial_queue_failed');
      expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('enqueue_uncertain');
      expect(outboxStore._docs).toHaveLength(1);
      expect(outboxStore._docs[0].status).toBe('pending_enqueue');
      expect(queuedJobs).toHaveLength(0);
    });

  test('committed reprovision rollback creates rev+1 intents and preserves completed/ambiguous',
    async () => {
      mockFenceEnabled = true;
      mockRelayEnabled = true;

      const res1 = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: targetGuard,
        user: { username: 'operator1' }
      });
      expect(res1.code).toBe(202);
      const op1 = res1.body.operationId;

      // Simulate op1 completed on A and ambiguous on B, with tunnel committed to private endpoints
      outboxStore._docs.find((d) => d.opId === op1 && d.side === 'deviceA').status = 'completed';
      const recB1 = outboxStore._docs.find((d) => d.opId === op1 && d.side === 'deviceB');
      recB1.status = 'ambiguous';
      recB1.requiresSyncBarrier = true;

      tunnelDoc.pendingTunnelModification = false;
      tunnelDoc.advancedOptions.usePrivateEndpoints = true;
      tunnelDoc.endpointReprovision.state = 'completed';
      tunnelDoc.endpointReprovision.deviceA.status = 'completed';
      tunnelDoc.endpointReprovision.deviceB.status = 'completed';

      const rbRes = await tunnelEndpointReprovision.startRollback({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        target: targetGuard,
        user: { username: 'operator2' }
      });

      expect(rbRes.code).toBe(202);
      expect(tunnelDoc.dispatchRevision).toBe(2);
      expect(tunnelDoc.endpointReprovision.revision).toBe(2);
      expect(outboxStore._docs.find((d) => d.opId === op1 && d.side === 'deviceA').status)
        .toBe('completed');
      // Ambiguous sync-barrier record MUST NEVER be superseded by createDurableIntent
      expect(outboxStore._docs.find((d) => d.opId === op1 && d.side === 'deviceB').status)
        .toBe('ambiguous');
      const recB1After = outboxStore._docs.find((d) => d.opId === op1 && d.side === 'deviceB');
      expect(recB1After.requiresSyncBarrier).toBe(true);
      expect(outboxStore._docs.find((d) => d.revision === 2 && d.side === 'deviceA').action)
        .toBe('rollback');
      expect(outboxStore._docs.find((d) => d.revision === 2 && d.side === 'deviceB').action)
        .toBe('rollback');

      assertNoSecretsOrTasksAnywhere(outboxStore._docs);
      assertNoSecretsOrTasksAnywhere(queuedJobs);
      assertNoSecretsOrTasksAnywhere(capturedLogs);
    });

  test('fails closed before lock/outbox on corrupt lifecycleGeneration, revision, or machineId',
    async () => {
      mockFenceEnabled = true;
      mockRelayEnabled = true;

      tunnelDoc.dispatchRevision = -1;
      await expect(
        tunnelEndpointReprovision.startReprovision({
          tunnelId: tunnelId.toString(),
          orgList: [orgId.toString()],
          usePrivateEndpoints: true,
          target: targetGuard,
          user: { username: 'operator1' }
        })
      ).rejects.toMatchObject({ status: 500 });
      expect(tunnelDoc.pendingTunnelModification).toBe(false);
      expect(outboxStore._docs).toHaveLength(0);

      tunnelDoc.dispatchRevision = 0;
      tunnelDoc.lifecycleGeneration = -2;
      await expect(
        tunnelEndpointReprovision.startReprovision({
          tunnelId: tunnelId.toString(),
          orgList: [orgId.toString()],
          usePrivateEndpoints: true,
          target: targetGuard,
          user: { username: 'operator1' }
        })
      ).rejects.toMatchObject({ status: 500 });
      expect(tunnelDoc.pendingTunnelModification).toBe(false);
      expect(outboxStore._docs).toHaveLength(0);

      tunnelDoc.lifecycleGeneration = 2;
      devB.machineId = MACHINE_A;
      await expect(
        tunnelEndpointReprovision.startReprovision({
          tunnelId: tunnelId.toString(),
          orgList: [orgId.toString()],
          usePrivateEndpoints: true,
          target: targetGuard,
          user: { username: 'operator1' }
        })
      ).rejects.toMatchObject({ status: 400 });
      expect(tunnelDoc.pendingTunnelModification).toBe(false);
      expect(outboxStore._docs).toHaveLength(0);
    });
});
