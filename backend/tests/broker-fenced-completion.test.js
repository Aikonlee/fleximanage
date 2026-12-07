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

const CANARY_PSKS = {
  key1: 'aa11bb22cc33dd44ee55ff6677889900',
  key2: '11223344556677889900aabbccddeeff',
  key3: 'ffeeddccbbaa00998877665544332211',
  key4: '00998877665544332211ffeeddccbbaa'
};

const mockFakeRedisJobs = new Map();
const mockProcessors = {};
let nextKueJobId = 1;
let mockFenceEnabled = true;
let mockRelayEnabled = true;

const makeKueJob = (type, data) => {
  const listeners = {};
  const job = {
    id: String(nextKueJobId++),
    type,
    data: JSON.parse(JSON.stringify(data)),
    _state: 'inactive',
    _error: null,
    _removeOnComplete: false,
    _attempts: 1,
    _max_attempts: 1,
    ttl () { return job; },
    priority () { return job; },
    attempts (n) { job._max_attempts = n; return job; },
    removeOnComplete (val) {
      if (arguments.length === 0) return job._removeOnComplete;
      job._removeOnComplete = Boolean(val);
      return job;
    },
    on (evt, fn) {
      if (!listeners[evt]) listeners[evt] = [];
      listeners[evt].push(fn);
      return job;
    },
    _emit (evt, arg) {
      for (const fn of listeners[evt] || []) fn(arg);
    },
    progress () { return job; },
    error (err) { job._error = err; return job; },
    state (s) { job._state = s; return job; },
    failed () { job._state = 'failed'; return job; },
    toJSON () {
      return { attempts: { remaining: job._max_attempts - job._attempts + 1 } };
    },
    set: jest.fn(function (field, val, cb) {
      if (field === 'data') {
        job.data = typeof val === 'string' ? JSON.parse(val) : val;
      }
      if (typeof cb === 'function') cb(null);
      return job;
    }),
    remove (cb) {
      mockFakeRedisJobs.delete(String(job.id));
      if (typeof cb === 'function') cb(null);
      return Promise.resolve(job);
    },
    save: jest.fn(function (cb) {
      if (job.data && job.data.metadata && job.data.metadata.init) {
        if (typeof cb === 'function') cb(null);
        const proc = mockProcessors[job.type];
        if (proc) {
          const ctx = { pause: jest.fn((_ms, done) => done && done()), resume: jest.fn() };
          proc(job, ctx, (err, result) => {
            if (err) job._emit('failed', err);
            else job._emit('complete', result);
          });
        } else {
          job._emit('complete', true);
        }
        return job;
      }
      mockFakeRedisJobs.set(String(job.id), JSON.parse(JSON.stringify({
        id: job.id,
        type: job.type,
        data: job.data,
        _state: job._state,
        _error: job._error
      })));
      if (typeof cb === 'function') cb(null);
      return job;
    })
  };
  return job;
};

const mockFakeQueue = {
  watchStuckJobs: jest.fn(),
  on: jest.fn(),
  setMaxListeners: jest.fn(),
  getMaxListeners: jest.fn(() => 10),
  shutdown: jest.fn((cb) => cb && cb()),
  create: jest.fn((type, data) => makeKueJob(type, data)),
  process: jest.fn((type, _concurrency, fn) => {
    mockProcessors[type] = fn;
  })
};

jest.mock('kue', () => ({
  createQueue: jest.fn(() => mockFakeQueue),
  Job: {
    get: jest.fn((id, cb) => {
      const stored = mockFakeRedisJobs.get(String(id));
      if (!stored) return cb(new Error(`job "${id}" doesnt exist`));
      return cb(null, stored);
    })
  }
}));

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
  debug: jest.fn((msg, ctx) => capturedLogs.push({ level: 'debug', msg, ctx })),
  info: jest.fn((msg, ctx) => capturedLogs.push({ level: 'info', msg, ctx })),
  warn: jest.fn((msg, ctx) => capturedLogs.push({ level: 'warn', msg, ctx })),
  error: jest.fn((msg, ctx) => capturedLogs.push({ level: 'error', msg, ctx })),
  verbose: jest.fn((msg, ctx) => capturedLogs.push({ level: 'verbose', msg, ctx }))
}));

const mockDeviceSendMessage = jest.fn();
const mockIsConnected = jest.fn(() => true);
jest.mock('../websocket/Connections', () => () => ({
  deviceSendMessage: mockDeviceSendMessage,
  isConnected: mockIsConnected,
  isSocketAlive: jest.fn(() => true),
  getDeviceInfo: jest.fn(() => ({ socket: {}, deviceObj: { _id: 'devA' } })),
  deviceDisconnect: jest.fn(),
  devices: { updateDeviceInfo: jest.fn() }
}));

const mockUpdateSyncStatus = jest.fn(async () => {});
const mockUpdateSyncStatusBasedOnJobResult = jest.fn(async () => {});
jest.mock('../deviceLogic/sync', () => ({
  updateSyncStatus: mockUpdateSyncStatus,
  updateSyncStatusBasedOnJobResult: mockUpdateSyncStatusBasedOnJobResult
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

// Wire dispatcher directly to real tunnelEndpointReprovision so legacy flag-off tests
// also exercise real dispatcher.complete / dispatcher.error without touching other modules.
jest.mock('../deviceLogic/dispatcher', () => {
  const reprov = require('../deviceLogic/tunnelEndpointReprovision');
  return {
    complete: jest.fn((jobId, res) => {
      if (res && res.method === 'tunnelEndpointReprovision') {
        return reprov.complete(jobId, res.data);
      }
      return null;
    }),
    error: jest.fn((jobId, res) => {
      if (res && res.method === 'tunnelEndpointReprovision') {
        return reprov.error(jobId, res.data);
      }
      return null;
    })
  };
});

const mongoose = require('mongoose');
const Tunnels = require('../models/tunnels');
const Organizations = require('../models/organizations');
const { devices: DevicesModel } = require('../models/devices');
const broker = require('../broker/broker');
const deviceQueues = require('../utils/deviceQueue')('testq', 'redis://127.0.0.1:6379');
const DeviceDispatchOutbox = require('../models/deviceDispatchOutbox');
const { createDurableIntent } = require('../broker/dispatchOutbox');
const preDispatchFence = require('../broker/preDispatchFence');
const {
  OutboxRelayWorker,
  recoverExpiredDispatchLeases
} = require('../broker/outboxRelay');
const tunnelEndpointReprovision = require('../deviceLogic/tunnelEndpointReprovision');
const dispatcher = require('../deviceLogic/dispatcher');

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
    name: 'CompletionOrg',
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
    } else if (key === '$or') {
      if (!expected.some((sub) => matchesDoc(doc, sub))) return false;
    } else {
      if (!matchCondition(getPath(doc, key), expected)) return false;
    }
  }
  return true;
}

function applyMongoUpdate (doc, update = {}) {
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      setPath(doc, k, v);
    }
  }
  if (update.$inc) {
    for (const [k, v] of Object.entries(update.$inc)) {
      const prev = getPath(doc, k) || 0;
      setPath(doc, k, prev + v);
    }
  }
}

function makeChainableQuery (resolver) {
  const q = {
    populate: () => q,
    select: () => q,
    lean: () => q,
    sort: () => q,
    limit: () => q,
    then: (resolve, reject) => Promise.resolve().then(resolver).then(resolve, reject),
    catch: (reject) => Promise.resolve().then(resolver).catch(reject)
  };
  return q;
}

function createInMemoryOutboxStore () {
  const docs = [];
  return {
    _docs: docs,
    async create (doc) {
      if (docs.find((d) => d.opId === doc.opId && d.machineId === doc.machineId)) {
        const err = new Error('E11000 duplicate key error: opId+machineId');
        err.code = 11000;
        throw err;
      }
      if (docs.find((d) =>
        d.entityType === doc.entityType &&
        d.entityId === doc.entityId &&
        d.machineId === doc.machineId &&
        d.revision === doc.revision
      )) {
        const err = new Error('E11000 duplicate key error: entity+revision');
        err.code = 11000;
        throw err;
      }
      const stored = {
        _id: new mongoose.Types.ObjectId(),
        status: 'pending_enqueue',
        kueJobId: null,
        enqueueAttempts: 0,
        lastEnqueueError: '',
        relayToken: null,
        relayLeaseExpiresAt: null,
        nextEnqueueAt: null,
        lastRelayAt: null,
        leaseRecoveredAt: null,
        dispatchToken: null,
        dispatchLeaseExpiresAt: null,
        dispatchedAt: null,
        completedAt: null,
        completedTaskCount: 0,
        totalTaskCount: 0,
        requiresSyncBarrier: false,
        syncBarrierClearedAt: null,
        completionAppliedAt: null,
        completionLastError: '',
        completionAttempts: 0,
        nextCompletionRetryAt: null,
        completionState: 'pending',
        completionClaimToken: null,
        completionLeaseExpiresAt: null,
        completionLeaseRecoveredAt: null,
        completionEscalatedAt: null,
        completionEscalationReason: '',
        lastError: '',
        createdAt: new Date(),
        updatedAt: new Date(),
        ...JSON.parse(JSON.stringify(doc))
      };
      docs.push(stored);
      return { ...stored };
    },
    async findOne (filter) {
      const found = docs.find((d) => matchesDoc(d, filter));
      return found ? { ...found } : null;
    },
    find (filter) {
      const results = docs.filter((d) => matchesDoc(d, filter)).map((d) => ({ ...d }));
      return {
        sort () { return this; },
        limit (n) { return { lean: async () => results.slice(0, n) }; },
        lean: async () => results,
        then: (resolve, reject) => Promise.resolve(results).then(resolve, reject)
      };
    },
    async findOneAndUpdate (filter, update, opts = {}) {
      const found = docs.find((d) => matchesDoc(d, filter));
      if (!found) return null;
      const before = { ...found };
      applyMongoUpdate(found, update);
      return opts.new ? { ...found } : before;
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
    }
  };
}

function assertNoSecretsOrTasksAnywhere (value) {
  const serialized = JSON.stringify(value);
  for (const secret of Object.values(CANARY_PSKS)) {
    expect(serialized).not.toContain(secret);
  }
  expect(serialized).not.toContain('crypto-key');
  expect(serialized).not.toContain('integr-key');
  expect(serialized).not.toContain('add-tunnel');
  expect(serialized).not.toContain('remove-tunnel');
  expect(serialized).not.toContain('"tasks"');
}

async function runWorkerJob (job) {
  const proc = mockProcessors[job.type];
  if (!proc) throw new Error(`No broker processor started for device ${job.type}`);
  const ctx = { pause: jest.fn((_ms, done) => done && done()), resume: jest.fn() };
  return new Promise((resolve) => {
    proc(job, ctx, (err, result) => {
      if (err) {
        job._state = 'failed';
        job._error = err.message || String(err);
        const stored = mockFakeRedisJobs.get(String(job.id));
        if (stored) {
          stored._state = 'failed';
          stored._error = job._error;
        }
        resolve({ state: 'failed', err, result });
      } else {
        job._state = 'complete';
        const stored = mockFakeRedisJobs.get(String(job.id));
        if (stored) {
          stored._state = 'complete';
        }
        resolve({ state: 'complete', result });
      }
    });
  });
}

function buildTargetGuard () {
  return {
    num: 7,
    deviceA: devAId.toString(),
    deviceB: devBId.toString(),
    interfaceA: ifcAId.toString(),
    interfaceB: ifcBId.toString()
  };
}

describe('Fenced broker completion integration with tunnelEndpointReprovision', () => {
  let orgDoc;
  let devA;
  let devB;
  let tunnelDoc;
  let outboxStore;
  let createdJobsById;

  function populateTunnelDoc (doc) {
    if (!doc) return null;
    const populated = {
      ...doc,
      deviceA: devA,
      deviceB: devB,
      org: orgDoc
    };
    populated.toObject = () => ({
      ...doc,
      deviceA: devA.toObject(),
      deviceB: devB.toObject(),
      org: { ...orgDoc }
    });
    return populated;
  }

  function makeTunnelDoc (overrides = {}) {
    return {
      _id: tunnelId,
      org: orgId,
      num: 7,
      isActive: true,
      isPending: false,
      lifecycleGeneration: 2,
      dispatchRevision: 0,
      encryptionMethod: 'psk',
      tunnelKeys: { ...CANARY_PSKS },
      peer: null,
      deviceA: devAId,
      deviceB: devBId,
      interfaceA: ifcAId,
      interfaceB: ifcBId,
      pathlabel: null,
      pendingTunnelModification: false,
      pendingTunnelModificationToken: null,
      advancedOptions: {
        mtu: '1400',
        mssClamp: 'yes',
        ospfCost: '100',
        ospfArea: '',
        routing: 'ospf',
        usePrivateEndpoints: false
      },
      endpointReprovision: null,
      ...overrides
    };
  }

  beforeEach(async () => {
    mockFakeRedisJobs.clear();
    nextKueJobId = 1;
    mockFenceEnabled = true;
    mockRelayEnabled = true;
    capturedLogs.length = 0;
    createdJobsById = new Map();

    mockDeviceSendMessage.mockReset();
    mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'applied' });
    mockIsConnected.mockReset();
    mockIsConnected.mockReturnValue(true);
    mockUpdateSyncStatus.mockClear();
    mockUpdateSyncStatusBasedOnJobResult.mockClear();
    dispatcher.complete.mockClear();
    dispatcher.error.mockClear();

    mockFakeQueue.create.mockImplementation((type, data) => {
      const j = makeKueJob(type, data);
      createdJobsById.set(String(j.id), j);
      return j;
    });

    orgDoc = makeOrgDoc();
    const ifcA = makeWanIfc(ifcAId, '192.168.100.10', '198.51.100.10', 4789);
    const ifcB = makeWanIfc(ifcBId, '192.168.100.20', '203.0.113.20', 4789);
    devA = makeDeviceDoc(devAId, MACHINE_A, 'edge-a', ifcA);
    devB = makeDeviceDoc(devBId, MACHINE_B, 'edge-b', ifcB);
    tunnelDoc = makeTunnelDoc();
    outboxStore = createInMemoryOutboxStore();

    jest.spyOn(Tunnels, 'findOne').mockImplementation((filter) =>
      makeChainableQuery(() =>
        (matchesDoc(tunnelDoc, filter) ? populateTunnelDoc(tunnelDoc) : null)
      )
    );
    jest.spyOn(Tunnels, 'findOneAndUpdate').mockImplementation((filter, update, opts = {}) =>
      makeChainableQuery(() => {
        if (!matchesDoc(tunnelDoc, filter)) return null;
        const before = populateTunnelDoc({ ...tunnelDoc });
        applyMongoUpdate(tunnelDoc, update);
        return opts.new ? populateTunnelDoc(tunnelDoc) : before;
      })
    );
    jest.spyOn(Tunnels, 'updateOne').mockImplementation((filter, update) =>
      makeChainableQuery(() => {
        if (!matchesDoc(tunnelDoc, filter)) return { matchedCount: 0, modifiedCount: 0 };
        applyMongoUpdate(tunnelDoc, update);
        return { matchedCount: 1, modifiedCount: 1 };
      })
    );

    jest.spyOn(Organizations, 'findOne').mockImplementation(() => ({
      lean: jest.fn(async () => ({
        _id: orgId,
        tunnelRange: '10.100.0.0/16',
        vxlanPort: 4789
      }))
    }));
    jest.spyOn(DevicesModel, 'aggregate').mockImplementation(() => ({
      allowDiskUse: jest.fn(async () => [])
    }));

    tunnelEndpointReprovision.configureOutboxRuntime({
      outboxStore,
      queue: deviceQueues
    });
    preDispatchFence.configureRuntime({ outboxStore });

    await broker.deviceConnectionOpened(MACHINE_A);
    await broker.deviceConnectionOpened(MACHINE_B);
  });

  afterEach(() => {
    tunnelEndpointReprovision.resetOutboxRuntime();
    preDispatchFence.resetRuntime();
    jest.restoreAllMocks();
  });

  test('both-side fenced reprovision converges tunnel, clears lock, zero secrets', async () => {
    const startRes = await tunnelEndpointReprovision.startReprovision({
      tunnelId: tunnelId.toString(),
      orgList: [orgId.toString()],
      usePrivateEndpoints: true,
      target: buildTargetGuard(),
      user: { username: 'ops-admin' }
    });

    expect(startRes.code).toBe(202);
    expect(startRes.body.ids).toHaveLength(2);
    const [jobAId, jobBId] = startRes.body.ids;
    const jobA = createdJobsById.get(jobAId);
    const jobB = createdJobsById.get(jobBId);

    // Neither Redis/Kue nor outbox contains tasks or PSKs
    assertNoSecretsOrTasksAnywhere(mockFakeRedisJobs.get(jobAId));
    assertNoSecretsOrTasksAnywhere(mockFakeRedisJobs.get(jobBId));
    assertNoSecretsOrTasksAnywhere(outboxStore._docs);

    // Side A completes first -> NO premature commit!
    const resA = await runWorkerJob(jobA);
    expect(resA.state).toBe('complete');

    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('completed');
    expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('queued');
    expect(tunnelDoc.endpointReprovision.state).toBe('queued');
    expect(tunnelDoc.pendingTunnelModification).toBe(true);
    expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(false);

    // Side B completes second -> BOTH sides converged, committed, lock cleared!
    const resB = await runWorkerJob(jobB);
    expect(resB.state).toBe('complete');

    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('completed');
    expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('completed');
    expect(tunnelDoc.endpointReprovision.state).toBe('completed');
    expect(tunnelDoc.endpointReprovision.completedAt).toBeInstanceOf(Date);
    expect(tunnelDoc.pendingTunnelModification).toBe(false);
    expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(true);

    // Outbox records are completed with completionAppliedAt recorded and zero secrets persisted
    const outA = await outboxStore.findOne({
      opId: startRes.body.operationId,
      machineId: MACHINE_A
    });
    const outB = await outboxStore.findOne({
      opId: startRes.body.operationId,
      machineId: MACHINE_B
    });
    expect(outA.status).toBe('completed');
    expect(outB.status).toBe('completed');
    expect(outA.completionAppliedAt).toBeTruthy();
    expect(outB.completionAppliedAt).toBeTruthy();

    assertNoSecretsOrTasksAnywhere(mockFakeRedisJobs.get(jobAId));
    assertNoSecretsOrTasksAnywhere(mockFakeRedisJobs.get(jobBId));
    assertNoSecretsOrTasksAnywhere(outboxStore._docs);
    expect(jobA.set).not.toHaveBeenCalled();
    expect(jobB.set).not.toHaveBeenCalled();
  });

  test('out-of-order side completion (B before A) avoids premature commit', async () => {
    const startRes = await tunnelEndpointReprovision.startReprovision({
      tunnelId: tunnelId.toString(),
      orgList: [orgId.toString()],
      usePrivateEndpoints: true,
      target: buildTargetGuard(),
      user: { username: 'ops-admin' }
    });

    const [jobAId, jobBId] = startRes.body.ids;
    const jobA = createdJobsById.get(jobAId);
    const jobB = createdJobsById.get(jobBId);

    // Complete B BEFORE A
    const resB = await runWorkerJob(jobB);
    expect(resB.state).toBe('complete');

    expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('completed');
    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('queued');
    expect(tunnelDoc.endpointReprovision.state).toBe('queued');
    expect(tunnelDoc.pendingTunnelModification).toBe(true);
    expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(false);

    // Now complete A -> commits cleanly
    const resA = await runWorkerJob(jobA);
    expect(resA.state).toBe('complete');

    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('completed');
    expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('completed');
    expect(tunnelDoc.endpointReprovision.state).toBe('completed');
    expect(tunnelDoc.pendingTunnelModification).toBe(false);
    expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(true);
  });

  test('duplicate Kue callback is idempotent with zero re-send or double-commit', async () => {
    const startRes = await tunnelEndpointReprovision.startReprovision({
      tunnelId: tunnelId.toString(),
      orgList: [orgId.toString()],
      usePrivateEndpoints: true,
      target: buildTargetGuard(),
      user: { username: 'ops-admin' }
    });

    const [jobAId, jobBId] = startRes.body.ids;
    const jobA = createdJobsById.get(jobAId);
    const jobB = createdJobsById.get(jobBId);

    // Complete A
    expect((await runWorkerJob(jobA)).state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('completed');
    expect(tunnelDoc.pendingTunnelModification).toBe(true);

    // Duplicate Kue delivery for A (simulating redelivery or duplicate relay job with different ID)
    const dupJobA = makeKueJob(MACHINE_A, jobA.data);
    const findOneAndUpdateCallsBeforeDup = Tunnels.findOneAndUpdate.mock.calls.length;
    const dupResA = await runWorkerJob(dupJobA);
    expect(dupResA.state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
    expect(Tunnels.findOneAndUpdate.mock.calls.length).toBe(findOneAndUpdateCallsBeforeDup);
    expect(tunnelDoc.pendingTunnelModification).toBe(true);
    expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(false);

    // Complete B -> converges
    expect((await runWorkerJob(jobB)).state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(2);
    expect(tunnelDoc.endpointReprovision.state).toBe('completed');
    expect(tunnelDoc.pendingTunnelModification).toBe(false);
    expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(true);

    // Duplicate Kue delivery for B AFTER convergence -> no-op
    const dupJobB = makeKueJob(MACHINE_B, jobB.data);
    const callsBeforeDupB = Tunnels.findOneAndUpdate.mock.calls.length;
    expect((await runWorkerJob(dupJobB)).state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(2);
    expect(Tunnels.findOneAndUpdate.mock.calls.length).toBe(callsBeforeDupB);
    expect(tunnelDoc.endpointReprovision.state).toBe('completed');
    expect(tunnelDoc.pendingTunnelModification).toBe(false);
  });

  test('post-send Send Timeout marks outbox ambiguous and tunnel failed', async () => {
    const startRes = await tunnelEndpointReprovision.startReprovision({
      tunnelId: tunnelId.toString(),
      orgList: [orgId.toString()],
      usePrivateEndpoints: true,
      target: buildTargetGuard(),
      user: { username: 'ops-admin' }
    });

    const [jobAId, jobBId] = startRes.body.ids;
    const jobA = createdJobsById.get(jobAId);
    const jobB = createdJobsById.get(jobBId);

    // Side A succeeds
    expect((await runWorkerJob(jobA)).state).toBe('complete');
    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('completed');
    expect(tunnelDoc.pendingTunnelModification).toBe(true);

    // Side B hits Send Timeout (post-send ambiguity) with leaked secret in raw error
    const timeoutErr = new Error(`Send Timeout leaked=${CANARY_PSKS.key1}`);
    timeoutErr.type = 'timeout';
    mockDeviceSendMessage.mockRejectedValueOnce(timeoutErr);

    const resB = await runWorkerJob(jobB);
    expect(resB.state).toBe('failed');

    const outB = await outboxStore.findOne({
      opId: startRes.body.operationId,
      machineId: MACHINE_B
    });
    expect(outB.status).toBe('ambiguous');
    expect(outB.requiresSyncBarrier).toBe(true);
    expect(outB.completionAppliedAt).toBeTruthy();

    // Tunnel MUST be failed, lock preserved, endpoints UNCHANGED, zero secrets persisted
    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('completed');
    expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('failed');
    expect(tunnelDoc.endpointReprovision.deviceB.error).toMatch(/ambiguous|sync barrier/i);
    expect(tunnelDoc.endpointReprovision.state).toBe('failed');
    expect(tunnelDoc.pendingTunnelModification).toBe(true);
    expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(false);
    assertNoSecretsOrTasksAnywhere(tunnelDoc.endpointReprovision);
    assertNoSecretsOrTasksAnywhere(outboxStore._docs);
  });

  test('pre-send hydration failure marks outbox and tunnel failed without commit', async () => {
    const startRes = await tunnelEndpointReprovision.startReprovision({
      tunnelId: tunnelId.toString(),
      orgList: [orgId.toString()],
      usePrivateEndpoints: true,
      target: buildTargetGuard(),
      user: { username: 'ops-admin' }
    });

    const [jobAId, jobBId] = startRes.body.ids;
    const jobA = createdJobsById.get(jobAId);
    const jobB = createdJobsById.get(jobBId);

    // Remove stored PSK keys before jobA hydrates -> fail-closed pre-send failure
    tunnelDoc.tunnelKeys = null;

    const resA = await runWorkerJob(jobA);
    expect(resA.state).toBe('failed');
    expect(mockDeviceSendMessage).not.toHaveBeenCalled();

    const outA = await outboxStore.findOne({
      opId: startRes.body.operationId,
      machineId: MACHINE_A
    });
    expect(outA.status).toBe('failed');
    expect(outA.requiresSyncBarrier).toBe(false);
    expect(outA.completionAppliedAt).toBeTruthy();

    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('failed');
    expect(tunnelDoc.endpointReprovision.state).toBe('failed');
    expect(tunnelDoc.pendingTunnelModification).toBe(true);
    expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(false);

    // Even if side B later arrives after keys restored, tunnel is already in failed state ->
    // hydrator rejects as OPERATION_NOT_DISPATCHABLE and NEVER commits!
    tunnelDoc.tunnelKeys = { ...CANARY_PSKS };
    const resB = await runWorkerJob(jobB);
    expect(resB.state).toBe('failed');
    expect(mockDeviceSendMessage).not.toHaveBeenCalled();
    expect(tunnelDoc.endpointReprovision.state).toBe('failed');
    expect(tunnelDoc.pendingTunnelModification).toBe(true);
    expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(false);
  });

  test('completion CAS miss after lease recovery never commits tunnel', async () => {
    preDispatchFence.configureRuntime({
      outboxStore,
      dispatchLeaseMs: 25
    });

    const startRes = await tunnelEndpointReprovision.startReprovision({
      tunnelId: tunnelId.toString(),
      orgList: [orgId.toString()],
      usePrivateEndpoints: true,
      target: buildTargetGuard(),
      user: { username: 'ops-admin' }
    });

    const [jobAId, jobBId] = startRes.body.ids;
    const jobA = createdJobsById.get(jobAId);
    const jobB = createdJobsById.get(jobBId);

    // Complete B cleanly first so A completing would otherwise trigger commit!
    expect((await runWorkerJob(jobB)).state).toBe('complete');
    expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('completed');
    expect(tunnelDoc.pendingTunnelModification).toBe(true);

    // While A is awaiting deviceSendMessage, lease expires and reaper recovers it as ambiguous!
    mockDeviceSendMessage.mockImplementationOnce(async () => {
      await recoverExpiredDispatchLeases({
        store: outboxStore,
        now: new Date(Date.now() + 120000)
      });
      return { ok: 1, message: 'late-device-ack' };
    });

    const resA = await runWorkerJob(jobA);
    expect(resA.state).toBe('failed');

    const outA = await outboxStore.findOne({
      opId: startRes.body.operationId,
      machineId: MACHINE_A
    });
    expect(outA.status).toBe('ambiguous');
    expect(outA.requiresSyncBarrier).toBe(true);

    // Tunnel MUST NOT be committed and deviceA MUST NOT be marked completed!
    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('failed');
    expect(tunnelDoc.endpointReprovision.state).toBe('failed');
    expect(tunnelDoc.pendingTunnelModification).toBe(true);
    expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(false);
  });

  test('stale rev, wrong generation, or missing token cannot mutate tunnel', async () => {
    const startRes = await tunnelEndpointReprovision.startReprovision({
      tunnelId: tunnelId.toString(),
      orgList: [orgId.toString()],
      usePrivateEndpoints: true,
      target: buildTargetGuard(),
      user: { username: 'ops-admin' }
    });

    const opId = startRes.body.operationId;
    const outA = await outboxStore.findOne({ opId, machineId: MACHINE_A });
    const baseFence = {
      version: 1,
      opId,
      revision: outA.revision,
      entityType: 'tunnel',
      entityId: tunnelId.toString(),
      machineId: MACHINE_A,
      side: 'deviceA',
      action: 'reprovision'
    };

    // 1. Non-terminal outbox row (even with spoofed dispatchToken/outboxVerified) -> rejected
    const noTokenRes = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
      outcome: 'completed',
      fence: baseFence,
      record: outA,
      dispatchToken: null,
      jobId: startRes.body.ids[0]
    });
    expect(noTokenRes).toMatchObject({
      status: 'rejected',
      applied: false,
      alreadyConverged: false,
      rejected: true,
      retryable: false,
      reason: 'record_outcome_mismatch'
    });
    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('queued');

    const spoofedProofRes = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
      outcome: 'completed',
      fence: baseFence,
      record: { ...outA, status: 'completed' },
      dispatchToken: 'forged-token-must-not-bypass',
      outboxVerified: true,
      jobId: startRes.body.ids[0]
    });
    expect(spoofedProofRes).toMatchObject({
      status: 'rejected',
      applied: false,
      alreadyConverged: false,
      rejected: true,
      retryable: false,
      reason: 'authoritative_outbox_status_mismatch'
    });
    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('queued');

    // 2. Wrong revision -> explicit rejected contract
    const wrongRevRes = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
      outcome: 'completed',
      fence: { ...baseFence, revision: outA.revision + 1 },
      record: { ...outA, revision: outA.revision + 1 },
      dispatchToken: 'tok-valid-1',
      jobId: startRes.body.ids[0]
    });
    expect(wrongRevRes).toMatchObject({
      status: 'rejected',
      applied: false,
      alreadyConverged: false,
      rejected: true
    });
    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('queued');

    // 3. Wrong lifecycleGeneration -> explicit rejected contract
    const wrongGenRes = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
      outcome: 'completed',
      fence: baseFence,
      record: { ...outA, intent: { ...outA.intent, lifecycleGeneration: 99 } },
      dispatchToken: 'tok-valid-1',
      jobId: startRes.body.ids[0]
    });
    expect(wrongGenRes).toMatchObject({
      status: 'rejected',
      applied: false,
      alreadyConverged: false,
      rejected: true
    });
    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('queued');

    // 4. Missing lifecycleGeneration -> explicit rejected contract fail-closed
    const missingGenRes = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
      outcome: 'completed',
      fence: baseFence,
      record: { ...outA, intent: {} },
      dispatchToken: 'tok-valid-1',
      jobId: startRes.body.ids[0]
    });
    expect(missingGenRes).toMatchObject({
      status: 'rejected',
      applied: false,
      alreadyConverged: false,
      rejected: true,
      reason: 'invalid_scope_identity'
    });
    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('queued');
    expect(tunnelDoc.pendingTunnelModification).toBe(true);
  });

  test('transient Tunnel DB error after outbox CAS recovers via duplicate Kue job', async () => {
    const startRes = await tunnelEndpointReprovision.startReprovision({
      tunnelId: tunnelId.toString(),
      orgList: [orgId.toString()],
      usePrivateEndpoints: true,
      target: buildTargetGuard(),
      user: { username: 'ops-admin' }
    });

    const [jobAId, jobBId] = startRes.body.ids;
    const jobA = createdJobsById.get(jobAId);
    const jobB = createdJobsById.get(jobBId);

    // Inject transient DB error on Tunnels.findOneAndUpdate during side A completion
    const origImpl = Tunnels.findOneAndUpdate.getMockImplementation();
    let failOnce = true;
    Tunnels.findOneAndUpdate.mockImplementation((filter, update, opts) => {
      if (
        failOnce &&
        update &&
        update.$set &&
        update.$set['endpointReprovision.deviceA.status'] === 'completed'
      ) {
        failOnce = false;
        return makeChainableQuery(() => {
          throw new Error('Transient MongoDB primary stepdown');
        });
      }
      return origImpl(filter, update, opts);
    });

    // Job A sends to device and marks outbox completed, but Tunnel projection fails transiently
    const resA = await runWorkerJob(jobA);
    expect(resA.state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

    const outAAfterCrash = await outboxStore.findOne({
      opId: startRes.body.operationId,
      machineId: MACHINE_A
    });
    expect(outAAfterCrash.status).toBe('completed');
    expect(outAAfterCrash.completionAppliedAt).toBeNull();
    expect(outAAfterCrash.completionLastError).toMatch(/primary stepdown/i);
    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('queued');
    expect(tunnelDoc.pendingTunnelModification).toBe(true);

    // Duplicate Kue delivery for A recovers ONLY the projection with ZERO re-send to device
    const dupJobA = makeKueJob(MACHINE_A, jobA.data);
    expect((await runWorkerJob(dupJobA)).state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('completed');
    expect(tunnelDoc.pendingTunnelModification).toBe(true);

    const outARecovered = await outboxStore.findOne({
      opId: startRes.body.operationId,
      machineId: MACHINE_A
    });
    expect(outARecovered.completionAppliedAt).toBeTruthy();

    // Now side B completes -> full convergence!
    expect((await runWorkerJob(jobB)).state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(2);
    expect(tunnelDoc.endpointReprovision.state).toBe('completed');
    expect(tunnelDoc.pendingTunnelModification).toBe(false);
    expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(true);
  });

  test('fenced rollback converges both sides to rolled_back and clears lock', async () => {
    // Start from a failed reprovision at rev 1
    tunnelDoc.dispatchRevision = 1;
    tunnelDoc.pendingTunnelModification = true;
    tunnelDoc.endpointReprovision = {
      operationId: 'op-prior-failed',
      tunnelGeneration: 2,
      revision: 1,
      action: 'reprovision',
      state: 'failed',
      previousUsePrivateEndpoints: false,
      targetUsePrivateEndpoints: true,
      deviceA: { machineId: MACHINE_A, jobId: '99', status: 'completed', error: '' },
      deviceB: { machineId: MACHINE_B, jobId: '100', status: 'failed', error: 'prior fail' }
    };

    const rbRes = await tunnelEndpointReprovision.startRollback({
      tunnelId: tunnelId.toString(),
      orgList: [orgId.toString()],
      target: buildTargetGuard(),
      user: { username: 'ops-admin' }
    });

    expect(rbRes.code).toBe(202);
    expect(tunnelDoc.dispatchRevision).toBe(2);
    expect(tunnelDoc.endpointReprovision.revision).toBe(2);

    const [jobAId, jobBId] = rbRes.body.ids;
    expect((await runWorkerJob(createdJobsById.get(jobAId))).state).toBe('complete');
    expect(tunnelDoc.endpointReprovision.state).toBe('rollback_queued');
    expect(tunnelDoc.pendingTunnelModification).toBe(true);

    expect((await runWorkerJob(createdJobsById.get(jobBId))).state).toBe('complete');
    expect(tunnelDoc.endpointReprovision.state).toBe('rolled_back');
    expect(tunnelDoc.pendingTunnelModification).toBe(false);
    expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(false);
  });

  test('fast side-A completion during preparing never commits prematurely', async () => {
    // Intercept deviceB enqueue to dispatch & complete deviceA WHILE state is still 'preparing'
    const origAddJob = deviceQueues.addJob;
    let addCount = 0;
    const addJobSpy = jest.spyOn(deviceQueues, 'addJob').mockImplementation(async (...args) => {
      addCount += 1;
      const created = await origAddJob.apply(deviceQueues, args);
      if (addCount === 1) {
        // Right after side A is enqueued, before finalizeQueuedState runs, broker completes side A!
        expect(tunnelDoc.endpointReprovision.state).toBe('preparing');
        const resA = await runWorkerJob(created);
        expect(resA.state).toBe('complete');
        expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('completed');
        expect(tunnelDoc.endpointReprovision.state).toBe('preparing');
        expect(tunnelDoc.pendingTunnelModification).toBe(true);
        expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(false);
      }
      return created;
    });

    const startRes = await tunnelEndpointReprovision.startReprovision({
      tunnelId: tunnelId.toString(),
      orgList: [orgId.toString()],
      usePrivateEndpoints: true,
      target: buildTargetGuard(),
      user: { username: 'ops-admin' }
    });
    addJobSpy.mockRestore();

    expect(startRes.code).toBe(202);
    expect(tunnelDoc.endpointReprovision.state).toBe('queued');
    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('completed');
    expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('queued');
    expect(tunnelDoc.pendingTunnelModification).toBe(true);
    expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(false);

    const jobB = createdJobsById.get(startRes.body.ids[1]);
    expect((await runWorkerJob(jobB)).state).toBe('complete');

    expect(tunnelDoc.endpointReprovision.state).toBe('completed');
    expect(tunnelDoc.pendingTunnelModification).toBe(false);
    expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(true);
  });

  test('concurrent both-side completion converges without double-commit', async () => {
    const startRes = await tunnelEndpointReprovision.startReprovision({
      tunnelId: tunnelId.toString(),
      orgList: [orgId.toString()],
      usePrivateEndpoints: true,
      target: buildTargetGuard(),
      user: { username: 'ops-admin' }
    });

    const [jobAId, jobBId] = startRes.body.ids;
    const [resA, resB] = await Promise.all([
      runWorkerJob(createdJobsById.get(jobAId)),
      runWorkerJob(createdJobsById.get(jobBId))
    ]);

    expect(resA.state).toBe('complete');
    expect(resB.state).toBe('complete');
    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('completed');
    expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('completed');
    expect(tunnelDoc.endpointReprovision.state).toBe('completed');
    expect(tunnelDoc.pendingTunnelModification).toBe(false);
    expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(true);
  });

  test('side A fails/ambiguous first while side B finishes: never commits', async () => {
    const startRes = await tunnelEndpointReprovision.startReprovision({
      tunnelId: tunnelId.toString(),
      orgList: [orgId.toString()],
      usePrivateEndpoints: true,
      target: buildTargetGuard(),
      user: { username: 'ops-admin' }
    });

    const [jobAId, jobBId] = startRes.body.ids;
    const jobA = createdJobsById.get(jobAId);
    const jobB = createdJobsById.get(jobBId);

    // Hold side B at socket send while side A fails with Send Timeout
    let releaseSideB;
    const sideBSendStarted = new Promise((resolve) => {
      mockDeviceSendMessage.mockImplementationOnce(async () => {
        resolve();
        await new Promise((resolve) => { releaseSideB = resolve; });
        return { ok: 1, message: 'applied-b' };
      });
    });

    const sideBPromise = runWorkerJob(jobB);
    await sideBSendStarted;

    // Side A fails post-send (ambiguous) while side B is still awaiting ACK
    const timeoutErr = new Error('Send Timeout');
    timeoutErr.type = 'timeout';
    mockDeviceSendMessage.mockRejectedValueOnce(timeoutErr);
    const resA = await runWorkerJob(jobA);
    expect(resA.state).toBe('failed');
    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('failed');
    expect(tunnelDoc.endpointReprovision.state).toBe('failed');

    // Now side B receives its late ACK and completes
    releaseSideB();
    const resB = await sideBPromise;
    expect(resB.state).toBe('complete');

    // Side B status updated for observability, but op MUST stay failed and NEVER commit!
    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('failed');
    expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('completed');
    expect(tunnelDoc.endpointReprovision.state).toBe('failed');
    expect(tunnelDoc.pendingTunnelModification).toBe(true);
    expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(false);
  });

  test('relay replacement Kue job with different jobId converges via fence scope', async () => {
    const startRes = await tunnelEndpointReprovision.startReprovision({
      tunnelId: tunnelId.toString(),
      orgList: [orgId.toString()],
      usePrivateEndpoints: true,
      target: buildTargetGuard(),
      user: { username: 'ops-admin' }
    });

    const [origJobAId, jobBId] = startRes.body.ids;
    const origJobA = createdJobsById.get(origJobAId);
    const jobB = createdJobsById.get(jobBId);

    // Simulate OutboxRelayWorker creating a replacement Kue job with a brand new jobId
    // while Tunnels still records origJobAId on endpointReprovision.deviceA.jobId
    const replacementJobA = makeKueJob(MACHINE_A, origJobA.data);
    expect(replacementJobA.id).not.toBe(origJobAId);
    expect(tunnelDoc.endpointReprovision.deviceA.jobId).toBe(origJobAId);

    expect((await runWorkerJob(replacementJobA)).state).toBe('complete');
    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('completed');
    expect(tunnelDoc.endpointReprovision.deviceA.jobId).toBe(replacementJobA.id);

    expect((await runWorkerJob(jobB)).state).toBe('complete');
    expect(tunnelDoc.endpointReprovision.state).toBe('completed');
    expect(tunnelDoc.pendingTunnelModification).toBe(false);
    expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(true);
  });

  test('reconcileOperationFromQueue projects authoritative outbox without Kue', async () => {
    const startRes = await tunnelEndpointReprovision.startReprovision({
      tunnelId: tunnelId.toString(),
      orgList: [orgId.toString()],
      usePrivateEndpoints: true,
      target: buildTargetGuard(),
      user: { username: 'ops-admin' }
    });

    const opId = startRes.body.operationId;

    // Simulate broker winning Outbox CAS for both sides and crashing before updating Tunnels,
    // AND Kue jobs being pruned from Redis (missing).
    await outboxStore.updateOne(
      { opId, machineId: MACHINE_A },
      { $set: { status: 'completed', completedAt: new Date(), completionAppliedAt: null } }
    );
    await outboxStore.updateOne(
      { opId, machineId: MACHINE_B },
      { $set: { status: 'completed', completedAt: new Date(), completionAppliedAt: null } }
    );
    mockFakeRedisJobs.clear();

    const reconciled = await tunnelEndpointReprovision.reconcileOperationFromQueue(
      populateTunnelDoc(tunnelDoc),
      [orgId.toString()]
    );

    expect(reconciled.endpointReprovision.state).toBe('completed');
    expect(reconciled.pendingTunnelModification).toBe(false);
    expect(reconciled.advancedOptions.usePrivateEndpoints).toBe(true);
    expect((await outboxStore.findOne({ opId, machineId: MACHINE_A })).completionAppliedAt)
      .toBeTruthy();
    expect((await outboxStore.findOne({ opId, machineId: MACHINE_B })).completionAppliedAt)
      .toBeTruthy();
  });

  test('legacy flag-off path remains unchanged via legacy dispatcher callbacks', async () => {
    mockFenceEnabled = false;
    mockRelayEnabled = false;

    const startRes = await tunnelEndpointReprovision.startReprovision({
      tunnelId: tunnelId.toString(),
      orgList: [orgId.toString()],
      usePrivateEndpoints: true,
      target: buildTargetGuard(),
      user: { username: 'ops-admin' }
    });

    expect(startRes.code).toBe(202);
    expect(outboxStore._docs).toHaveLength(0);
    expect(tunnelDoc.dispatchRevision).toBe(0);

    const [jobAId, jobBId] = startRes.body.ids;
    const jobA = createdJobsById.get(jobAId);
    const jobB = createdJobsById.get(jobBId);
    expect(jobA.data.message.fence).toBeUndefined();
    expect(Array.isArray(jobA.data.message.tasks)).toBe(true);

    expect((await runWorkerJob(jobA)).state).toBe('complete');
    expect(dispatcher.complete).toHaveBeenCalledTimes(1);
    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('completed');
    expect(tunnelDoc.pendingTunnelModification).toBe(true);

    expect((await runWorkerJob(jobB)).state).toBe('complete');
    expect(dispatcher.complete).toHaveBeenCalledTimes(2);
    expect(tunnelDoc.endpointReprovision.state).toBe('completed');
    expect(tunnelDoc.pendingTunnelModification).toBe(false);
    expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(true);
    expect(outboxStore._docs).toHaveLength(0);
  });

  // --- Finding A RED->GREEN tests: explicit applied/already-converged/rejected contract &
  //     no premature completionAppliedAt on CAS miss or no-op, with bounded/safe retry ---

  test(
    'Finding A: tunnel CAS miss leaves completionAppliedAt null while queued and stays retryable',
    async () => {
      const startRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: buildTargetGuard(),
        user: { username: 'ops-admin' }
      });

      const opId = startRes.body.operationId;
      const [jobAId, jobBId] = startRes.body.ids;
      const jobA = createdJobsById.get(jobAId);
      const jobB = createdJobsById.get(jobBId);

      // Force Tunnels.findOneAndUpdate to return null (CAS miss without throw) on side A completion
      const origImpl = Tunnels.findOneAndUpdate.getMockImplementation();
      let missCas = true;
      Tunnels.findOneAndUpdate.mockImplementation((filter, update, opts) => {
        if (
          missCas &&
          update &&
          update.$set &&
          update.$set['endpointReprovision.deviceA.status'] === 'completed'
        ) {
          return makeChainableQuery(() => null);
        }
        return origImpl(filter, update, opts);
      });

      // Job A completes on device and wins Outbox CAS, but Tunnel CAS misses while still queued
      const resA = await runWorkerJob(jobA);
      expect(resA.state).toBe('complete');
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

      const outAAfterMiss = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      expect(outAAfterMiss.status).toBe('completed');
      // MUST NOT mark completionAppliedAt when tunnel projection was rejected/not proven!
      expect(outAAfterMiss.completionAppliedAt).toBeNull();
      expect(outAAfterMiss.completionAttempts).toBe(1);
      expect(outAAfterMiss.completionLastError).toBeTruthy();
      expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('queued');
      expect(tunnelDoc.pendingTunnelModification).toBe(true);

      // Bounded/safe retry without spin: if mismatch persists on retry #2, backoff activates so
      // an immediate burst duplicate #3 does NOT spin Tunnels DB calls!
      preDispatchFence.configureRuntime({
        outboxStore,
        completionRetryBaseMs: 60000,
        completionRetryMaxMs: 120000,
        maxCompletionAttempts: 4
      });
      const findAndUpdateCallsBeforeRetry2 = Tunnels.findOneAndUpdate.mock.calls.length;
      const dupMiss1 = makeKueJob(MACHINE_A, jobA.data);
      expect((await runWorkerJob(dupMiss1)).state).toBe('complete');
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
      const outAAfterMiss2 = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      expect(outAAfterMiss2.completionAppliedAt).toBeNull();
      expect(outAAfterMiss2.completionAttempts).toBe(2);
      expect(outAAfterMiss2.nextCompletionRetryAt).toBeTruthy();
      const callsAfterRetry2 = Tunnels.findOneAndUpdate.mock.calls.length;
      expect(callsAfterRetry2).toBeGreaterThan(findAndUpdateCallsBeforeRetry2);

      // Immediate burst duplicate during backoff window -> throttled (no DB spin, zero sends)
      const dupBurst = makeKueJob(MACHINE_A, jobA.data);
      expect((await runWorkerJob(dupBurst)).state).toBe('complete');
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
      expect(Tunnels.findOneAndUpdate.mock.calls.length).toBe(callsAfterRetry2);
      const outAAfterBurst = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      expect(outAAfterBurst.completionAppliedAt).toBeNull();
      expect(outAAfterBurst.completionAttempts).toBe(2);

      // Once mismatch clears and backoff window elapses, retry projects cleanly and sets applied!
      missCas = false;
      await outboxStore.updateOne(
        { opId, machineId: MACHINE_A },
        { $set: { nextCompletionRetryAt: new Date(Date.now() - 1000) } }
      );
      const dupRecover = makeKueJob(MACHINE_A, jobA.data);
      expect((await runWorkerJob(dupRecover)).state).toBe('complete');
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
      expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('completed');
      const outAApplied = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      expect(outAApplied.completionAppliedAt).toBeTruthy();
      expect(outAApplied.completionLastError).toBe('');
      expect(outAApplied.nextCompletionRetryAt).toBeNull();

      // Side B completes -> full convergence!
      expect((await runWorkerJob(jobB)).state).toBe('complete');
      expect(tunnelDoc.endpointReprovision.state).toBe('completed');
      expect(tunnelDoc.pendingTunnelModification).toBe(false);
      expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(true);
    });

  test(
    'Finding A: already-converged marks applied on duplicate; no-op never marks applied/caps retry',
    async () => {
      const startRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: buildTargetGuard(),
        user: { username: 'ops-admin' }
      });

      const opId = startRes.body.operationId;
      const [jobAId, jobBId] = startRes.body.ids;
      const jobA = createdJobsById.get(jobAId);
      const jobB = createdJobsById.get(jobBId);

      // Both sides complete and commit the tunnel
      expect((await runWorkerJob(jobA)).state).toBe('complete');
      expect((await runWorkerJob(jobB)).state).toBe('complete');
      expect(tunnelDoc.endpointReprovision.state).toBe('completed');

      // Simulate crash right after Tunnel committed and BEFORE outbox B set completionAppliedAt
      await outboxStore.updateOne(
        { opId, machineId: MACHINE_B },
        { $set: { completionAppliedAt: null, completionAttempts: 0, nextCompletionRetryAt: null } }
      );

      // Direct contract check: handleFencedDispatchOutcome proves already-converged!
      const outB = await outboxStore.findOne({ opId, machineId: MACHINE_B });
      const convergedRes = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
        outcome: 'completed',
        fence: jobB.data.message.fence,
        record: outB,
        outboxVerified: true,
        jobId: jobBId
      });
      expect(convergedRes).toMatchObject({
        status: 'already-converged',
        applied: true,
        alreadyConverged: true,
        rejected: false
      });

      // Duplicate Kue delivery for B marks completionAppliedAt with ZERO socket sends
      const dupB = makeKueJob(MACHINE_B, jobB.data);
      expect((await runWorkerJob(dupB)).state).toBe('complete');
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(2);
      const outBRecovered = await outboxStore.findOne({ opId, machineId: MACHINE_B });
      expect(outBRecovered.completionAppliedAt).toBeTruthy();

      // Custom no-op handler returning null: MUST NOT mark applied & caps at maxCompletionAttempts
      await outboxStore.updateOne(
        { opId, machineId: MACHINE_A },
        { $set: { completionAppliedAt: null, completionAttempts: 0, nextCompletionRetryAt: null } }
      );
      const noopHandler = jest.fn(async () => null);
      preDispatchFence.configureRuntime({
        outboxStore,
        completionHandlers: { tunnel: noopHandler },
        completionRetryBaseMs: 0,
        completionRetryMaxMs: 0,
        maxCompletionAttempts: 3
      });

      for (let i = 0; i < 6; i++) {
        const dup = makeKueJob(MACHINE_A, jobA.data);
        expect((await runWorkerJob(dup)).state).toBe('complete');
      }
      // Strictly capped at maxCompletionAttempts (3), no infinite spin, and never marked applied!
      expect(noopHandler).toHaveBeenCalledTimes(3);
      const outANoop = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      expect(outANoop.completionAppliedAt).toBeNull();
      expect(outANoop.completionAttempts).toBe(3);
      expect(outANoop.completionLastError).toMatch(/noop|rejected|not prove/i);
    });

  // --- Finding B RED->GREEN tests: reconcile outstanding sides in failed / rollback_failed states,
  //     out-of-order & crash-recovery, NEVER commit failed operation ---

  test(
    'Finding B: reconcile projects outstanding completed side B after side A failed without commit',
    async () => {
      const startRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: buildTargetGuard(),
        user: { username: 'ops-admin' }
      });

      const opId = startRes.body.operationId;
      const [jobAId] = startRes.body.ids;
      const jobA = createdJobsById.get(jobAId);

      // Side A fails post-send (ambiguous) -> Tunnel transitions to state: 'failed'
      const timeoutErr = new Error('Send Timeout');
      timeoutErr.type = 'timeout';
      mockDeviceSendMessage.mockRejectedValueOnce(timeoutErr);
      expect((await runWorkerJob(jobA)).state).toBe('failed');
      expect(tunnelDoc.endpointReprovision.state).toBe('failed');
      expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('failed');
      expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('queued');

      // Out-of-order + crash recovery: Side B completes in outbox before broker crash (unprojected)
      await outboxStore.updateOne(
        { opId, machineId: MACHINE_B },
        { $set: { status: 'completed', completedAt: new Date(), completionAppliedAt: null } }
      );
      mockFakeRedisJobs.clear();

      // Reconcile while Tunnel state is already 'failed'
      const reconciled = await tunnelEndpointReprovision.reconcileOperationFromQueue(
        populateTunnelDoc(tunnelDoc),
        [orgId.toString()]
      );

      // Side B MUST be projected to 'completed' and its outbox marked applied,
      // while operation MUST stay 'failed' and NEVER commit!
      expect(reconciled.endpointReprovision.deviceA.status).toBe('failed');
      expect(reconciled.endpointReprovision.deviceB.status).toBe('completed');
      expect(reconciled.endpointReprovision.state).toBe('failed');
      expect(reconciled.pendingTunnelModification).toBe(true);
      expect(reconciled.advancedOptions.usePrivateEndpoints).toBe(false);
      expect((await outboxStore.findOne({ opId, machineId: MACHINE_B })).completionAppliedAt)
        .toBeTruthy();
    });

  test(
    'Finding B: reconcile projects outstanding side B in rollback_failed without committing',
    async () => {
      // Set up a failed reprovision at rev 1, then start fenced rollback at rev 2
      tunnelDoc.dispatchRevision = 1;
      tunnelDoc.pendingTunnelModification = true;
      tunnelDoc.endpointReprovision = {
        operationId: 'op-prior-failed-b',
        tunnelGeneration: 2,
        revision: 1,
        action: 'reprovision',
        state: 'failed',
        previousUsePrivateEndpoints: false,
        targetUsePrivateEndpoints: true,
        deviceA: { machineId: MACHINE_A, jobId: '99', status: 'completed', error: '' },
        deviceB: { machineId: MACHINE_B, jobId: '100', status: 'failed', error: 'prior fail' }
      };

      const rbRes = await tunnelEndpointReprovision.startRollback({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        target: buildTargetGuard(),
        user: { username: 'ops-admin' }
      });
      expect(rbRes.code).toBe(202);
      const rbOpId = rbRes.body.operationId;
      const [rbJobAId] = rbRes.body.ids;

      // Rollback side A fails -> state becomes 'rollback_failed', side B still 'queued' in Tunnels
      const timeoutErr = new Error('Send Timeout');
      timeoutErr.type = 'timeout';
      mockDeviceSendMessage.mockRejectedValueOnce(timeoutErr);
      expect((await runWorkerJob(createdJobsById.get(rbJobAId))).state).toBe('failed');
      expect(tunnelDoc.endpointReprovision.state).toBe('rollback_failed');
      expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('failed');
      expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('queued');

      // Rollback side B reaches terminal 'completed' in outbox before broker crash (unprojected)
      await outboxStore.updateOne(
        { opId: rbOpId, machineId: MACHINE_B },
        { $set: { status: 'completed', completedAt: new Date(), completionAppliedAt: null } }
      );
      mockFakeRedisJobs.clear();

      const reconciledRb = await tunnelEndpointReprovision.reconcileOperationFromQueue(
        populateTunnelDoc(tunnelDoc),
        [orgId.toString()]
      );

      expect(reconciledRb.endpointReprovision.deviceA.status).toBe('failed');
      expect(reconciledRb.endpointReprovision.deviceB.status).toBe('completed');
      expect(reconciledRb.endpointReprovision.state).toBe('rollback_failed');
      expect(reconciledRb.pendingTunnelModification).toBe(true);
      const outRbB = await outboxStore.findOne({ opId: rbOpId, machineId: MACHINE_B });
      expect(outRbB.completionAppliedAt).toBeTruthy();

      // Clear rev 2 sync barrier on MACHINE_A so rev 3 rollback can dispatch and fail on A,
      // then verify when second side ALSO ends ambiguous in 'rollback_failed' state:
      await outboxStore.updateOne(
        { opId: rbOpId, machineId: MACHINE_A },
        { $set: { requiresSyncBarrier: false, syncBarrierClearedAt: new Date() } }
      );
      const rbRes2 = await tunnelEndpointReprovision.startRollback({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        target: buildTargetGuard(),
        user: { username: 'ops-admin' }
      });
      expect(rbRes2.code).toBe(202);
      const rbOpId2 = rbRes2.body.operationId;
      const [rb2JobAId] = rbRes2.body.ids;

      mockDeviceSendMessage.mockRejectedValueOnce(new Error('Send Timeout'));
      expect((await runWorkerJob(createdJobsById.get(rb2JobAId))).state).toBe('failed');
      expect(tunnelDoc.endpointReprovision.state).toBe('rollback_failed');

      await outboxStore.updateOne(
        { opId: rbOpId2, machineId: MACHINE_B },
        {
          $set: {
            status: 'ambiguous',
            requiresSyncBarrier: true,
            lastError: 'Lease expired mid-dispatch',
            completionAppliedAt: null
          }
        }
      );

      const reconciledRb2 = await tunnelEndpointReprovision.reconcileOperationFromQueue(
        populateTunnelDoc(tunnelDoc),
        [orgId.toString()]
      );

      expect(reconciledRb2.endpointReprovision.deviceA.status).toBe('failed');
      expect(reconciledRb2.endpointReprovision.deviceB.status).toBe('failed');
      expect(reconciledRb2.endpointReprovision.deviceB.error).toMatch(/ambiguous|Lease expired/i);
      expect(reconciledRb2.endpointReprovision.state).toBe('rollback_failed');
      expect(reconciledRb2.pendingTunnelModification).toBe(true);
      const outRb2B = await outboxStore.findOne({ opId: rbOpId2, machineId: MACHINE_B });
      expect(outRb2B.completionAppliedAt).toBeTruthy();
    });

  test(
    'Finding B: out-of-order crash recovery (A failed, B completed) before reconcile never commits',
    async () => {
      const startRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: buildTargetGuard(),
        user: { username: 'ops-admin' }
      });

      const opId = startRes.body.operationId;

      // Broker won Outbox CAS on both sides (A failed/ambiguous, B completed) and crashed
      // before projecting EITHER side to Tunnels; Kue jobs pruned.
      await outboxStore.updateOne(
        { opId, machineId: MACHINE_A },
        {
          $set: {
            status: 'ambiguous',
            requiresSyncBarrier: true,
            lastError: 'Send Timeout on A',
            completionAppliedAt: null
          }
        }
      );
      await outboxStore.updateOne(
        { opId, machineId: MACHINE_B },
        { $set: { status: 'completed', completedAt: new Date(), completionAppliedAt: null } }
      );
      mockFakeRedisJobs.clear();

      const reconciled = await tunnelEndpointReprovision.reconcileOperationFromQueue(
        populateTunnelDoc(tunnelDoc),
        [orgId.toString()]
      );

      expect(reconciled.endpointReprovision.deviceA.status).toBe('failed');
      expect(reconciled.endpointReprovision.deviceB.status).toBe('completed');
      expect(reconciled.endpointReprovision.state).toBe('failed');
      expect(reconciled.pendingTunnelModification).toBe(true);
      expect(reconciled.advancedOptions.usePrivateEndpoints).toBe(false);
      expect((await outboxStore.findOne({ opId, machineId: MACHINE_A })).completionAppliedAt)
        .toBeTruthy();
      expect((await outboxStore.findOne({ opId, machineId: MACHINE_B })).completionAppliedAt)
        .toBeTruthy();

      // Defensive check: even if state is 'failed' and both sides completed, never commits
      tunnelDoc.endpointReprovision.deviceA.status = 'completed';
      const reconciledNoCommit = await tunnelEndpointReprovision.reconcileOperationFromQueue(
        populateTunnelDoc(tunnelDoc),
        [orgId.toString()]
      );
      expect(reconciledNoCommit.endpointReprovision.state).toBe('failed');
      expect(reconciledNoCommit.pendingTunnelModification).toBe(true);
      expect(reconciledNoCommit.advancedOptions.usePrivateEndpoints).toBe(false);
    });

  // --- Review P1 RED->GREEN tests: durable due-retry scan/claim without duplicate Kue,
  //     atomic per-row projection ownership + attempt-count CAS cap, expired projection
  //     lease recovery, explicit persistent escalation state, worker restart, & explicit
  //     schema/index fields ---

  test(
    'P1 schema/index: DeviceDispatchOutbox declares explicit completion fields and indexes',
    async () => {
      expect(DeviceDispatchOutbox.COMPLETION_PROJECTION_STATES).toEqual([
        'pending',
        'applied',
        'escalated'
      ]);

      const schema = DeviceDispatchOutbox.schema;
      expect(schema.path('completionAppliedAt')).toBeDefined();
      expect(schema.path('completionLastError')).toBeDefined();
      expect(schema.path('completionAttempts')).toBeDefined();
      expect(schema.path('nextCompletionRetryAt')).toBeDefined();
      expect(schema.path('completionState')).toBeDefined();
      expect(schema.path('completionState').enumValues).toEqual([
        'pending',
        'applied',
        'escalated'
      ]);
      expect(schema.path('completionState').options.default).toBe('pending');
      expect(schema.path('completionClaimToken')).toBeDefined();
      expect(schema.path('completionLeaseExpiresAt')).toBeDefined();
      expect(schema.path('completionLeaseRecoveredAt')).toBeDefined();
      expect(schema.path('completionEscalatedAt')).toBeDefined();
      expect(schema.path('completionEscalationReason')).toBeDefined();

      const indexes = schema.indexes();
      const hasIndex = (keySpec) =>
        indexes.some(([keys]) => JSON.stringify(keys) === JSON.stringify(keySpec));

      expect(hasIndex({
        status: 1,
        completionAppliedAt: 1,
        completionEscalatedAt: 1,
        nextCompletionRetryAt: 1,
        completionLeaseExpiresAt: 1,
        updatedAt: 1
      })).toBe(true);
      expect(hasIndex({
        status: 1,
        completionAppliedAt: 1,
        completionLeaseExpiresAt: 1
      })).toBe(true);
      expect(hasIndex({
        completionState: 1,
        completionEscalatedAt: 1
      })).toBe(true);

      const created = await createDurableIntent({
        store: outboxStore,
        org: orgId.toString(),
        entityType: 'tunnel',
        entityId: tunnelId.toString(),
        machineId: MACHINE_A,
        side: 'deviceA',
        opId: 'op-schema-init-1',
        revision: 1,
        action: 'reprovision',
        intent: { targetUsePrivateEndpoints: true, lifecycleGeneration: 2 }
      });
      expect(created.completionState).toBe('pending');
      expect(created.completionClaimToken).toBeNull();
      expect(created.completionLeaseExpiresAt).toBeNull();
      expect(created.completionLeaseRecoveredAt).toBeNull();
      expect(created.completionEscalatedAt).toBeNull();
      expect(created.completionEscalationReason).toBe('');
    });

  test(
    'P1 #1: durable due-retry recovers rejected projection WITHOUT duplicate Kue (default-OFF)',
    async () => {
      preDispatchFence.configureRuntime({
        outboxStore,
        completionRetryBaseMs: 5000,
        completionRetryMaxMs: 60000,
        maxCompletionAttempts: 4
      });

      const startRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: buildTargetGuard(),
        user: { username: 'ops-admin' }
      });

      const opId = startRes.body.operationId;
      const [jobAId, jobBId] = startRes.body.ids;
      const jobA = createdJobsById.get(jobAId);
      const jobB = createdJobsById.get(jobBId);

      // Force Tunnels CAS miss on side A during initial broker projection
      const origImpl = Tunnels.findOneAndUpdate.getMockImplementation();
      let forceMiss = true;
      Tunnels.findOneAndUpdate.mockImplementation((filter, update, opts) => {
        if (
          forceMiss &&
          update &&
          update.$set &&
          update.$set['endpointReprovision.deviceA.status'] === 'completed'
        ) {
          return makeChainableQuery(() => null);
        }
        return origImpl(filter, update, opts);
      });

      expect((await runWorkerJob(jobA)).state).toBe('complete');
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

      // Remove all Kue jobs: NO duplicate Kue delivery will ever arrive!
      mockFakeRedisJobs.clear();

      const afterFirstReject = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      expect(afterFirstReject.status).toBe('completed');
      expect(afterFirstReject.completionAppliedAt).toBeNull();
      expect(afterFirstReject.completionAttempts).toBe(1);
      expect(afterFirstReject.completionState).toBe('pending');
      expect(afterFirstReject.completionClaimToken).toBeNull();
      expect(afterFirstReject.nextCompletionRetryAt).toBeTruthy();

      // Default-OFF worker lifecycle stays completely idle
      const disabledConfigs = {
        get: (k) => ({
          brokerPreDispatchFenceEnabled: false,
          brokerOutboxRelayEnabled: false,
          mongoUrl: 'mongodb://127.0.0.1:27099/flexi_outbox_test'
        }[k])
      };
      const disabledWorker = new OutboxRelayWorker({
        configs: disabledConfigs,
        store: outboxStore,
        queue: deviceQueues,
        requireIsolatedLoopback: true
      });
      expect(disabledWorker.start()).toBe(false);
      expect(await disabledWorker.runOnce()).toEqual({
        skipped: true,
        reason: 'feature_flag_disabled'
      });
      disabledWorker.stop();
      expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('queued');

      // Enabled worker runs attempt 2 while mismatch persists -> schedules future backoff
      const enabledConfigs = {
        get: (k) => ({
          brokerPreDispatchFenceEnabled: true,
          brokerOutboxRelayEnabled: true,
          mongoUrl: 'mongodb://127.0.0.1:27099/flexi_outbox_test'
        }[k])
      };
      const worker = new OutboxRelayWorker({
        configs: enabledConfigs,
        store: outboxStore,
        queue: deviceQueues,
        requireIsolatedLoopback: true
      });

      const tRetry2 = new Date(new Date(afterFirstReject.nextCompletionRetryAt).getTime() + 10);
      const cycle2 = await worker.runOnce({ now: tRetry2 });
      expect(cycle2.completionRetries).toBeDefined();
      expect(cycle2.completionRetries.retried).toBe(1);
      expect(cycle2.completionRetries.applied).toBe(0);

      const afterSecondReject = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      expect(afterSecondReject.completionAppliedAt).toBeNull();
      expect(afterSecondReject.completionAttempts).toBe(2);
      expect(afterSecondReject.completionState).toBe('pending');
      expect(new Date(afterSecondReject.nextCompletionRetryAt).getTime())
        .toBeGreaterThan(tRetry2.getTime());

      // Sweep BEFORE nextCompletionRetryAt must skip without touching Tunnels
      const callsBeforeDue = Tunnels.findOneAndUpdate.mock.calls.length;
      const cycleEarly = await worker.runOnce({
        now: new Date(new Date(afterSecondReject.nextCompletionRetryAt).getTime() - 100)
      });
      expect(cycleEarly.completionRetries.scanned).toBe(0);
      expect(Tunnels.findOneAndUpdate.mock.calls.length).toBe(callsBeforeDue);

      // Transient mismatch clears; due-retry sweep recovers side A WITHOUT any duplicate Kue job!
      forceMiss = false;
      const tDue3 = new Date(new Date(afterSecondReject.nextCompletionRetryAt).getTime() + 100);
      const cycle3 = await worker.runOnce({ now: tDue3 });
      expect(cycle3.completionRetries.applied).toBe(1);
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
      expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('completed');

      const outAApplied = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      expect(outAApplied.completionAppliedAt).toBeTruthy();
      expect(outAApplied.completionState).toBe('applied');
      expect(outAApplied.completionClaimToken).toBeNull();
      expect(outAApplied.completionLeaseExpiresAt).toBeNull();
      expect(outAApplied.nextCompletionRetryAt).toBeNull();
      expect(outAApplied.completionLastError).toBe('');

      // Side B completes normally -> tunnel commits cleanly
      expect((await runWorkerJob(jobB)).state).toBe('complete');
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(2);
      expect(tunnelDoc.endpointReprovision.state).toBe('completed');
      expect(tunnelDoc.pendingTunnelModification).toBe(false);
      expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(true);
    });

  test(
    'P1 #2: atomic projection CAS prevents double projection and enforces strict cap under races',
    async () => {
      const startRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: buildTargetGuard(),
        user: { username: 'ops-admin' }
      });

      const opId = startRes.body.operationId;
      const [jobAId] = startRes.body.ids;
      const jobA = createdJobsById.get(jobAId);

      // Put side A into terminal completed with unapplied projection (0 attempts)
      await outboxStore.updateOne(
        { opId, machineId: MACHINE_A },
        {
          $set: {
            status: 'completed',
            completedAt: new Date(),
            completionAppliedAt: null,
            completionAttempts: 0,
            nextCompletionRetryAt: null,
            completionState: 'pending',
            completionClaimToken: null,
            completionLeaseExpiresAt: null,
            completionEscalatedAt: null
          }
        }
      );

      let inFlight = 0;
      let maxInFlight = 0;
      let totalCalls = 0;
      let releaseGate = null;
      const gateEnteredPromises = [];
      let notifyGateEntered = null;

      const gatedRejectHandler = jest.fn(async () => {
        totalCalls += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (notifyGateEntered) notifyGateEntered();
        await new Promise((resolve) => { releaseGate = resolve; });
        inFlight -= 1;
        return { status: 'rejected', retryable: true, reason: 'simulated_db_conflict' };
      });

      preDispatchFence.configureRuntime({
        outboxStore,
        completionHandlers: { tunnel: gatedRejectHandler },
        completionLeaseMs: 30000,
        completionRetryBaseMs: 0,
        completionRetryMaxMs: 0,
        maxCompletionAttempts: 3
      });

      const t0 = new Date();

      // Wave 1: 5 concurrent duplicate Kue + sweep racers on attempt 1 -> ONLY 1 claims ownership!
      const entered1 = new Promise((resolve) => { notifyGateEntered = resolve; });
      gateEnteredPromises.push(entered1);
      const wave1 = Promise.all([
        runWorkerJob(makeKueJob(MACHINE_A, jobA.data)),
        runWorkerJob(makeKueJob(MACHINE_A, jobA.data)),
        runWorkerJob(makeKueJob(MACHINE_A, jobA.data)),
        preDispatchFence.processDueCompletionRetries({ outboxStore, now: t0 }),
        preDispatchFence.processDueCompletionRetries({ outboxStore, now: t0 })
      ]);
      await entered1;
      await new Promise((resolve) => setImmediate(resolve));

      // While wave 1 winner holds the lease, verify token + lease persisted & only 1 in flight
      const midDoc = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      expect(midDoc.completionClaimToken).toBeTruthy();
      expect(midDoc.completionLeaseExpiresAt).toBeTruthy();
      expect(midDoc.completionAttempts).toBe(1);
      expect(inFlight).toBe(1);

      releaseGate();
      await wave1;
      expect(totalCalls).toBe(1);
      expect(maxInFlight).toBe(1);

      // Wave 2: 4 concurrent racers on attempt 2 -> ONLY 1 wins
      const t2 = new Date();
      const entered2 = new Promise((resolve) => { notifyGateEntered = resolve; });
      const wave2 = Promise.all([
        runWorkerJob(makeKueJob(MACHINE_A, jobA.data)),
        runWorkerJob(makeKueJob(MACHINE_A, jobA.data)),
        preDispatchFence.processDueCompletionRetries({ outboxStore, now: t2 }),
        preDispatchFence.processDueCompletionRetries({ outboxStore, now: t2 })
      ]);
      await entered2;
      await new Promise((resolve) => setImmediate(resolve));
      releaseGate();
      await wave2;
      expect(totalCalls).toBe(2);
      expect(maxInFlight).toBe(1);

      // Wave 3 (attempt 2 of cap 3): 6 racers -> strictly 1 wins attempt 3, cap NEVER exceeded!
      const t3 = new Date();
      const entered3 = new Promise((resolve) => { notifyGateEntered = resolve; });
      const wave3 = Promise.all([
        runWorkerJob(makeKueJob(MACHINE_A, jobA.data)),
        runWorkerJob(makeKueJob(MACHINE_A, jobA.data)),
        runWorkerJob(makeKueJob(MACHINE_A, jobA.data)),
        runWorkerJob(makeKueJob(MACHINE_A, jobA.data)),
        preDispatchFence.processDueCompletionRetries({ outboxStore, now: t3 }),
        preDispatchFence.processDueCompletionRetries({ outboxStore, now: t3 })
      ]);
      await entered3;
      await new Promise((resolve) => setImmediate(resolve));
      releaseGate();
      await wave3;

      expect(totalCalls).toBe(3);
      expect(maxInFlight).toBe(1);

      const finalDoc = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      expect(finalDoc.completionAttempts).toBe(3);
      expect(finalDoc.completionAppliedAt).toBeNull();
      expect(finalDoc.completionState).toBe('escalated');
      expect(finalDoc.completionEscalatedAt).toBeTruthy();
      expect(finalDoc.completionEscalationReason).toBe('completion_retry_budget_exhausted');
      expect(finalDoc.completionClaimToken).toBeNull();
      expect(finalDoc.completionLeaseExpiresAt).toBeNull();
      expect(finalDoc.nextCompletionRetryAt).toBeNull();

      // Also verify zero double projection on concurrent SUCCEEDING duplicates for side B
      const [, jobBId] = startRes.body.ids;
      const jobB = createdJobsById.get(jobBId);
      await outboxStore.updateOne(
        { opId, machineId: MACHINE_B },
        {
          $set: {
            status: 'completed',
            completedAt: new Date(),
            completionAppliedAt: null,
            completionAttempts: 0,
            nextCompletionRetryAt: null,
            completionState: 'pending',
            completionClaimToken: null,
            completionLeaseExpiresAt: null,
            completionEscalatedAt: null
          }
        }
      );

      let bInFlight = 0;
      let bMaxInFlight = 0;
      let releaseB = null;
      let notifyBEntered = null;
      const bEntered = new Promise((resolve) => { notifyBEntered = resolve; });
      const gatedSuccessHandler = jest.fn(async (args) => {
        bInFlight += 1;
        bMaxInFlight = Math.max(bMaxInFlight, bInFlight);
        notifyBEntered();
        await new Promise((resolve) => { releaseB = resolve; });
        bInFlight -= 1;
        return tunnelEndpointReprovision.handleFencedDispatchOutcome(args);
      });

      preDispatchFence.configureRuntime({
        outboxStore,
        completionHandlers: { tunnel: gatedSuccessHandler },
        completionLeaseMs: 30000
      });

      const bRace = Promise.all([
        runWorkerJob(makeKueJob(MACHINE_B, jobB.data)),
        runWorkerJob(makeKueJob(MACHINE_B, jobB.data)),
        runWorkerJob(makeKueJob(MACHINE_B, jobB.data)),
        preDispatchFence.processDueCompletionRetries({ outboxStore, now: new Date() })
      ]);
      await bEntered;
      releaseB();
      await bRace;

      expect(gatedSuccessHandler).toHaveBeenCalledTimes(1);
      expect(bMaxInFlight).toBe(1);
      expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('completed');
      const outBFinal = await outboxStore.findOne({ opId, machineId: MACHINE_B });
      expect(outBFinal.completionAppliedAt).toBeTruthy();
      expect(outBFinal.completionState).toBe('applied');
      expect(outBFinal.completionClaimToken).toBeNull();
    });

  test(
    'P1 #1: exhausted retry budget persists explicit escalation at cap without duplicate Kue',
    async () => {
      const rejectingHandler = jest.fn(async () => ({
        status: 'rejected',
        retryable: true,
        reason: 'permanent_scope_drift'
      }));

      preDispatchFence.configureRuntime({
        outboxStore,
        completionHandlers: { tunnel: rejectingHandler },
        completionRetryBaseMs: 5000,
        completionRetryMaxMs: 60000,
        maxCompletionAttempts: 3
      });

      const startRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: buildTargetGuard(),
        user: { username: 'ops-admin' }
      });

      const opId = startRes.body.operationId;
      const [jobAId] = startRes.body.ids;
      const jobA = createdJobsById.get(jobAId);

      // Attempt 1 via broker
      expect((await runWorkerJob(jobA)).state).toBe('complete');
      expect(rejectingHandler).toHaveBeenCalledTimes(1);
      mockFakeRedisJobs.clear();

      let outA = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      expect(outA.completionAttempts).toBe(1);
      expect(outA.completionState).toBe('pending');
      expect(outA.completionEscalatedAt).toBeNull();
      expect(outA.nextCompletionRetryAt).toBeTruthy();

      const enabledConfigs = {
        get: (k) => ({
          brokerPreDispatchFenceEnabled: true,
          brokerOutboxRelayEnabled: true,
          mongoUrl: 'mongodb://127.0.0.1:27099/flexi_outbox_test'
        }[k])
      };
      const worker = new OutboxRelayWorker({
        configs: enabledConfigs,
        store: outboxStore,
        queue: deviceQueues,
        requireIsolatedLoopback: true
      });

      // Attempt 2 via durable worker sweep (NO duplicate Kue)
      const t2 = new Date(new Date(outA.nextCompletionRetryAt).getTime() + 100);
      const r2 = await worker.runOnce({ now: t2 });
      expect(r2.completionRetries.retried).toBe(1);
      expect(r2.completionRetries.escalated).toBe(0);
      expect(rejectingHandler).toHaveBeenCalledTimes(2);

      outA = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      expect(outA.completionAttempts).toBe(2);
      expect(outA.completionState).toBe('pending');
      expect(outA.completionEscalatedAt).toBeNull();
      expect(outA.nextCompletionRetryAt).toBeTruthy();

      // Attempt 3 (hits cap 3) -> immediately persists explicit escalation state!
      const t3 = new Date(new Date(outA.nextCompletionRetryAt).getTime() + 100);
      const r3 = await worker.runOnce({ now: t3 });
      expect(r3.completionRetries.escalated).toBe(1);
      expect(rejectingHandler).toHaveBeenCalledTimes(3);

      outA = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      expect(outA.completionAttempts).toBe(3);
      expect(outA.completionAppliedAt).toBeNull();
      expect(outA.completionState).toBe('escalated');
      expect(outA.completionEscalatedAt).toBeTruthy();
      expect(outA.completionEscalationReason).toBe('completion_retry_budget_exhausted');
      expect(outA.nextCompletionRetryAt).toBeNull();
      expect(outA.completionClaimToken).toBeNull();
      expect(outA.completionLeaseExpiresAt).toBeNull();
      expect(outA.completionLastError).toBe('permanent_scope_drift');

      // Further worker sweeps and duplicate Kue deliveries do ZERO extra invocations
      const r4 = await worker.runOnce({ now: new Date(t3.getTime() + 120000) });
      expect(r4.completionRetries.scanned).toBe(0);
      expect((await runWorkerJob(makeKueJob(MACHINE_A, jobA.data))).state).toBe('complete');
      expect(rejectingHandler).toHaveBeenCalledTimes(3);
      expect((await outboxStore.findOne({ opId, machineId: MACHINE_A })).completionAttempts)
        .toBe(3);
    });

  test(
    'P1 #2 + worker restart: recovers expired projection lease, fences zombie, escalates at cap',
    async () => {
      const startRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: buildTargetGuard(),
        user: { username: 'ops-admin' }
      });

      const opId = startRes.body.operationId;
      const t0 = new Date('2026-12-07T15:00:00.000Z');

      // Side A: terminal completed, unapplied; Worker 1 stalls mid-projection (holding lease)
      await outboxStore.updateOne(
        { opId, machineId: MACHINE_A },
        {
          $set: {
            status: 'completed',
            completedAt: t0,
            completionAppliedAt: null,
            completionAttempts: 0,
            nextCompletionRetryAt: null,
            completionState: 'pending',
            completionClaimToken: null,
            completionLeaseExpiresAt: null,
            completionEscalatedAt: null
          }
        }
      );

      let releaseZombieA = null;
      let notifyZombieEntered = null;
      const zombieEntered = new Promise((resolve) => { notifyZombieEntered = resolve; });
      let callNum = 0;

      const zombieThenSucceedHandler = jest.fn(async (args) => {
        callNum += 1;
        if (callNum === 1) {
          notifyZombieEntered();
          await new Promise((resolve) => { releaseZombieA = resolve; });
          // Zombie wakes up late after lease expired and returns rejected
          return { status: 'rejected', retryable: true, reason: 'stale_zombie_timeout' };
        }
        return tunnelEndpointReprovision.handleFencedDispatchOutcome(args);
      });

      preDispatchFence.configureRuntime({
        outboxStore,
        completionHandlers: { tunnel: zombieThenSucceedHandler },
        completionLeaseMs: 5000,
        completionRetryBaseMs: 0,
        completionRetryMaxMs: 0,
        maxCompletionAttempts: 3
      });

      const enabledConfigs = {
        get: (k) => ({
          brokerPreDispatchFenceEnabled: true,
          brokerOutboxRelayEnabled: true,
          mongoUrl: 'mongodb://127.0.0.1:27099/flexi_outbox_test'
        }[k])
      };

      // Worker 1 starts and stalls inside completionHandler
      const worker1 = new OutboxRelayWorker({
        configs: enabledConfigs,
        store: outboxStore,
        queue: deviceQueues,
        requireIsolatedLoopback: true,
        completionLeaseMs: 5000
      });
      const worker1Promise = worker1.runOnce({ now: t0 });
      await zombieEntered;

      const docDuringLease = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      expect(docDuringLease.completionClaimToken).toBeTruthy();
      expect(docDuringLease.completionAttempts).toBe(1);
      const zombieToken = docDuringLease.completionClaimToken;

      // Restarted Worker 2 (fresh instance, zero in-memory state)
      const worker2 = new OutboxRelayWorker({
        configs: enabledConfigs,
        store: outboxStore,
        queue: deviceQueues,
        requireIsolatedLoopback: true,
        completionLeaseMs: 5000
      });

      // Before lease expires: Worker 2 MUST NOT steal or double-project!
      const earlyCycle = await worker2.runOnce({ now: new Date(t0.getTime() + 2500) });
      expect(earlyCycle.completionRetries.leaseRecovery.recovered).toBe(0);
      expect(zombieThenSucceedHandler).toHaveBeenCalledTimes(1);

      // After lease expiry: Worker 2 recovers expired lease & projects without duplicate Kue!
      const tAfterLease = new Date(t0.getTime() + 6000);
      const recoveryCycle = await worker2.runOnce({ now: tAfterLease });
      expect(recoveryCycle.completionRetries.leaseRecovery.recovered).toBe(1);
      expect(recoveryCycle.completionRetries.applied).toBe(1);
      expect(zombieThenSucceedHandler).toHaveBeenCalledTimes(2);
      expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('completed');

      const docAfterRecovery = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      expect(docAfterRecovery.completionAppliedAt).toBeTruthy();
      expect(docAfterRecovery.completionState).toBe('applied');
      expect(docAfterRecovery.completionLeaseRecoveredAt).toBeTruthy();
      expect(docAfterRecovery.completionClaimToken).toBeNull();
      expect(docAfterRecovery.completionClaimToken).not.toBe(zombieToken);
      expect(docAfterRecovery.completionAttempts).toBe(2);

      // Zombie Worker 1 wakes up late with stale token -> MUST NOT clobber applied state!
      releaseZombieA();
      await worker1Promise;

      const docAfterZombieWake = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      expect(docAfterZombieWake.completionAppliedAt).toBeTruthy();
      expect(docAfterZombieWake.completionState).toBe('applied');
      expect(docAfterZombieWake.completionLastError).toBe('');
      expect(docAfterZombieWake.completionEscalatedAt).toBeNull();

      // Subtest B: Worker crashes while holding lease on FINAL allowed attempt (at cap 3) ->
      // Restarted Worker 3 recovers expired lease directly into persistent 'escalated' state!
      await outboxStore.updateOne(
        { opId, machineId: MACHINE_B },
        {
          $set: {
            status: 'completed',
            completedAt: t0,
            completionAppliedAt: null,
            completionAttempts: 3,
            nextCompletionRetryAt: null,
            completionState: 'pending',
            completionClaimToken: 'crashed-final-attempt-token',
            completionLeaseExpiresAt: new Date(t0.getTime() + 5000),
            completionEscalatedAt: null
          }
        }
      );

      const worker3 = new OutboxRelayWorker({
        configs: enabledConfigs,
        store: outboxStore,
        queue: deviceQueues,
        requireIsolatedLoopback: true,
        completionLeaseMs: 5000,
        maxCompletionAttempts: 3
      });

      const callsBeforeB = zombieThenSucceedHandler.mock.calls.length;
      const capCycle = await worker3.runOnce({ now: new Date(t0.getTime() + 10000) });
      expect(capCycle.completionRetries.leaseRecovery.escalated).toBe(1);
      // Zero extra handler calls beyond cap!
      expect(zombieThenSucceedHandler.mock.calls.length).toBe(callsBeforeB);

      const outB = await outboxStore.findOne({ opId, machineId: MACHINE_B });
      expect(outB.completionAttempts).toBe(3);
      expect(outB.completionAppliedAt).toBeNull();
      expect(outB.completionClaimToken).toBeNull();
      expect(outB.completionLeaseExpiresAt).toBeNull();
      expect(outB.completionLeaseRecoveredAt).toBeTruthy();
      expect(outB.completionState).toBe('escalated');
      expect(outB.completionEscalatedAt).toBeTruthy();
      expect(outB.completionEscalationReason)
        .toBe('completion_retry_budget_exhausted_after_lease_expiry');
      expect(outB.nextCompletionRetryAt).toBeNull();
    });

  describe('Step A: Authoritative tunnel-document per-side outcome receipt & CAS reducer', () => {
    test('lease expiry H1/H2 race: exact receipt dedupes & conflicts fail closed', async () => {
      const startRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: buildTargetGuard(),
        user: { username: 'ops-admin' }
      });

      const opId = startRes.body.operationId;
      const t0 = new Date('2026-12-07T16:00:00.000Z');
      await outboxStore.updateOne(
        { opId, machineId: MACHINE_A },
        {
          $set: {
            status: 'completed',
            completedAt: t0,
            completionAppliedAt: null,
            completionAttempts: 0,
            nextCompletionRetryAt: null,
            completionState: 'pending',
            completionClaimToken: null,
            completionLeaseExpiresAt: null,
            completionEscalatedAt: null
          }
        }
      );

      // Subtest A: H1 stalls right before Tunnels.findOneAndUpdate; lease expires;
      // H2 acquires new claim token, writes receipt atomically, and acks outbox.
      // H1 then wakes up, its stale CAS misses, it classifies by exact receipt as
      // already-converged with zero extra Tunnels writes, and cannot clobber H2's outbox ack.
      const origFindOneAndUpdate = Tunnels.findOneAndUpdate.getMockImplementation();
      let h1PauseResolve = null;
      let notifyH1AtWrite = null;
      const h1AtWrite = new Promise((resolve) => { notifyH1AtWrite = resolve; });
      let interceptedFirstWrite = false;
      let tunnelWriteCount = 0;

      Tunnels.findOneAndUpdate.mockImplementation((filter, update, opts) => {
        if (
          !interceptedFirstWrite &&
          filter['endpointReprovision.deviceA.machineId'] === MACHINE_A
        ) {
          interceptedFirstWrite = true;
          return makeChainableQuery(async () => {
            notifyH1AtWrite();
            await new Promise((resolve) => { h1PauseResolve = resolve; });
            tunnelWriteCount += 1;
            return origFindOneAndUpdate(filter, update, opts);
          });
        }
        return makeChainableQuery(async () => {
          tunnelWriteCount += 1;
          return origFindOneAndUpdate(filter, update, opts);
        });
      });

      const enabledConfigs = {
        get: (k) => ({
          brokerPreDispatchFenceEnabled: true,
          brokerOutboxRelayEnabled: true,
          mongoUrl: 'mongodb://127.0.0.1:27099/flexi_outbox_test'
        }[k])
      };
      const workerH1 = new OutboxRelayWorker({
        configs: enabledConfigs,
        store: outboxStore,
        queue: deviceQueues,
        requireIsolatedLoopback: true,
        completionLeaseMs: 5000
      });
      const workerH2 = new OutboxRelayWorker({
        configs: enabledConfigs,
        store: outboxStore,
        queue: deviceQueues,
        requireIsolatedLoopback: true,
        completionLeaseMs: 5000
      });

      const h1Promise = workerH1.runOnce({ now: t0 });
      await h1AtWrite;

      const outDuringH1 = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      const h1Token = outDuringH1.completionClaimToken;
      expect(h1Token).toBeTruthy();

      // Lease expires -> H2 takes over and reduces cleanly
      const tAfterLease = new Date(t0.getTime() + 6000);
      const h2Res = await workerH2.runOnce({ now: tAfterLease });
      expect(h2Res.completionRetries.leaseRecovery.recovered).toBe(1);
      expect(h2Res.completionRetries.applied).toBe(1);

      const receiptA = tunnelDoc.endpointReprovision.deviceA.outcomeReceipt;
      expect(receiptA).toBeTruthy();
      expect(receiptA.operationId).toBe(opId);
      expect(receiptA.dispatchRevision).toBe(tunnelDoc.dispatchRevision);
      expect(receiptA.lifecycleGeneration).toBe(tunnelDoc.lifecycleGeneration);
      expect(receiptA.action).toBe('reprovision');
      expect(receiptA.side).toBe('deviceA');
      expect(receiptA.machineId).toBe(MACHINE_A);
      expect(receiptA.outcome).toBe('completed');
      expect(receiptA.deliveryId).toBeTruthy();
      expect(receiptA.outboxRecordId).toBe(outDuringH1._id.toString());

      const writesAfterH2 = tunnelWriteCount;
      // Wake H1: stale CAS misses, exact receipt classifies as already-converged,
      // outbox ack with stale H1 token misses cleanly.
      h1PauseResolve();
      const h1Res = await h1Promise;
      expect(h1Res.completionRetries.alreadyConverged).toBe(1);
      // H1 executed its already-in-flight CAS (which missed) and did ZERO subsequent writes
      expect(tunnelWriteCount).toBe(writesAfterH2 + 1);
      expect(tunnelDoc.endpointReprovision.deviceA.outcomeReceipt).toEqual(receiptA);

      const outAfterBoth = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      expect(outAfterBoth.completionState).toBe('applied');
      expect(outAfterBoth.completionAppliedAt).toBeTruthy();
      expect(outAfterBoth.completionClaimToken).toBeNull();

      Tunnels.findOneAndUpdate.mockImplementation(origFindOneAndUpdate);

      // Subtest B: H1 writes receipt to Tunnels, then stalls before outbox ack;
      // lease expires; H2 sees exact receipt -> already-converged with ZERO Tunnels writes.
      await outboxStore.updateOne(
        { opId, machineId: MACHINE_B },
        {
          $set: {
            status: 'completed',
            completedAt: t0,
            completionAppliedAt: null,
            completionAttempts: 0,
            nextCompletionRetryAt: null,
            completionState: 'pending',
            completionClaimToken: null,
            completionLeaseExpiresAt: null,
            completionEscalatedAt: null
          }
        }
      );

      let h1BPostWriteResolve = null;
      let notifyH1BPostWrite = null;
      const h1BPostWrite = new Promise((resolve) => { notifyH1BPostWrite = resolve; });
      const origBHandler = tunnelEndpointReprovision.handleFencedDispatchOutcome;
      let bHandlerCalls = 0;
      preDispatchFence.configureRuntime({
        outboxStore,
        completionHandlers: {
          tunnel: jest.fn(async (args) => {
            bHandlerCalls += 1;
            const res = await origBHandler(args);
            if (bHandlerCalls === 1) {
              notifyH1BPostWrite();
              await new Promise((resolve) => { h1BPostWriteResolve = resolve; });
            }
            return res;
          })
        },
        completionLeaseMs: 5000,
        completionRetryBaseMs: 0,
        completionRetryMaxMs: 0
      });

      const h1BPromise = workerH1.runOnce({ now: t0 });
      await h1BPostWrite;

      // H1 already committed Tunnel atomically!
      expect(tunnelDoc.endpointReprovision.state).toBe('completed');
      expect(tunnelDoc.pendingTunnelModification).toBe(false);
      expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(true);
      expect(tunnelDoc.endpointReprovision.deviceB.outcomeReceipt.outcome).toBe('completed');

      let h2BWrites = 0;
      Tunnels.findOneAndUpdate.mockImplementation((filter, update, opts) => {
        h2BWrites += 1;
        return origFindOneAndUpdate(filter, update, opts);
      });

      const h2BRes = await workerH2.runOnce({ now: tAfterLease });
      expect(h2BRes.completionRetries.alreadyConverged).toBe(1);
      expect(h2BWrites).toBe(0);

      h1BPostWriteResolve();
      await h1BPromise;

      const outBFinal = await outboxStore.findOne({ opId, machineId: MACHINE_B });
      expect(outBFinal.completionState).toBe('applied');
      expect(outBFinal.completionClaimToken).toBeNull();
      Tunnels.findOneAndUpdate.mockImplementation(origFindOneAndUpdate);

      // Subtest C: Conflicting decision (failed/ambiguous vs existing completed receipt,
      // or different outboxRecordId) MUST fail closed with retryable: false at BOTH layers:
      // Layer 1 (authoritative outbox verification catches tampered caller record) and
      // Layer 2 (immutable tunnel outcomeReceipt catches corrupted/recreated outbox row).
      const outA = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      const fenceA = {
        version: 1,
        opId,
        revision: outA.revision,
        entityType: 'tunnel',
        entityId: tunnelId.toString(),
        machineId: MACHINE_A,
        side: 'deviceA',
        action: 'reprovision'
      };
      // Layer 1: tampered caller record status / _id caught by authoritative outbox check
      const tamperedStatusRes = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
        outcome: 'failed',
        fence: fenceA,
        record: { ...outA, status: 'failed' },
        outboxVerified: true,
        errorMessage: 'conflicting failure'
      });
      expect(tamperedStatusRes).toMatchObject({
        status: 'rejected',
        applied: false,
        alreadyConverged: false,
        rejected: true,
        retryable: false,
        reason: 'authoritative_outbox_status_mismatch'
      });

      const tamperedIdRes = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
        outcome: 'completed',
        fence: fenceA,
        record: { ...outA, _id: new mongoose.Types.ObjectId(), status: 'completed' },
        outboxVerified: true
      });
      expect(tamperedIdRes).toMatchObject({
        status: 'rejected',
        applied: false,
        alreadyConverged: false,
        rejected: true,
        retryable: false,
        reason: 'outbox_record_id_mismatch'
      });

      // Layer 2: even if outbox row in MongoDB were corrupted/recreated with conflicting status
      // or new _id, the immutable Tunnel outcomeReceipt STILL rejects fail-closed!
      const rawOutA = outboxStore._docs.find((d) => d.opId === opId && d.machineId === MACHINE_A);
      const origOutAId = rawOutA._id;
      rawOutA.status = 'failed';
      const conflictOutcomeRes = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
        outcome: 'failed',
        fence: fenceA,
        record: { ...rawOutA },
        errorMessage: 'conflicting failure'
      });
      expect(conflictOutcomeRes).toMatchObject({
        status: 'rejected',
        applied: false,
        alreadyConverged: false,
        rejected: true,
        retryable: false,
        reason: 'conflicting_outcome_receipt'
      });

      rawOutA.status = 'completed';
      rawOutA._id = new mongoose.Types.ObjectId();
      const conflictDeliveryRes = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
        outcome: 'completed',
        fence: fenceA,
        record: { ...rawOutA }
      });
      expect(conflictDeliveryRes).toMatchObject({
        status: 'rejected',
        applied: false,
        alreadyConverged: false,
        rejected: true,
        retryable: false,
        reason: 'conflicting_delivery_receipt'
      });
      rawOutA._id = origOutAId;
    });

    test('lost MongoDB reply: retry sees committed receipt (0 extra writes)', async () => {
      const startRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: buildTargetGuard(),
        user: { username: 'ops-admin' }
      });

      const opId = startRes.body.operationId;
      const [jobAId, jobBId] = startRes.body.ids;

      // Side A completes normally
      expect((await runWorkerJob(createdJobsById.get(jobAId))).state).toBe('complete');
      expect(tunnelDoc.endpointReprovision.deviceA.outcomeReceipt.outcome).toBe('completed');
      expect(tunnelDoc.endpointReprovision.state).toBe('queued');

      // Side B's Tunnels.findOneAndUpdate commits atomically, then throws (lost reply)
      const origFindOneAndUpdate = Tunnels.findOneAndUpdate.getMockImplementation();
      let lostReplyInjected = false;
      let writeCountDuringRetry = 0;
      Tunnels.findOneAndUpdate.mockImplementation((filter, update, opts) => {
        return makeChainableQuery(async () => {
          const committed = await origFindOneAndUpdate(filter, update, opts);
          if (
            !lostReplyInjected &&
            committed &&
            committed.endpointReprovision?.state === 'completed'
          ) {
            lostReplyInjected = true;
            throw new Error('MongoNetworkError: connection closed after write commit');
          }
          writeCountDuringRetry += 1;
          return committed;
        });
      });

      expect((await runWorkerJob(createdJobsById.get(jobBId))).state).toBe('complete');
      expect(lostReplyInjected).toBe(true);

      // Tunnel IS already committed atomically with receipt B!
      expect(tunnelDoc.endpointReprovision.state).toBe('completed');
      expect(tunnelDoc.pendingTunnelModification).toBe(false);
      expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(true);
      expect(tunnelDoc.endpointReprovision.deviceB.outcomeReceipt.outcome).toBe('completed');

      // Outbox B was NOT marked applied because worker saw lost Mongo reply
      const outBUnacked = await outboxStore.findOne({ opId, machineId: MACHINE_B });
      expect(outBUnacked.completionAppliedAt).toBeNull();
      expect(outBUnacked.completionAttempts).toBe(1);

      // Durable retry sweep sees exact receipt -> already-converged with ZERO Tunnels writes!
      writeCountDuringRetry = 0;
      const retryBaseMs = new Date(outBUnacked.nextCompletionRetryAt || Date.now()).getTime();
      const retryTime = new Date(retryBaseMs + 100);
      const retryStats = await preDispatchFence.processDueCompletionRetries({
        outboxStore,
        now: retryTime
      });
      expect(retryStats.alreadyConverged).toBe(1);
      expect(writeCountDuringRetry).toBe(0);

      const outBAcked = await outboxStore.findOne({ opId, machineId: MACHINE_B });
      expect(outBAcked.completionAppliedAt).toBeTruthy();
      expect(outBAcked.completionState).toBe('applied');
      expect(outBAcked.completionClaimToken).toBeNull();

      Tunnels.findOneAndUpdate.mockImplementation(origFindOneAndUpdate);
    });

    test('both-side order: B->A single CAS, preparing both, rollback not_required', async () => {
      // 1. B->A order: second side writes receipt + status + state + pref + pending in ONE CAS
      const startRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: buildTargetGuard(),
        user: { username: 'ops-admin' }
      });
      const [jobAId, jobBId] = startRes.body.ids;

      const origFindOneAndUpdate = Tunnels.findOneAndUpdate.getMockImplementation();
      const observedUpdates = [];
      Tunnels.findOneAndUpdate.mockImplementation((filter, update, opts) => {
        observedUpdates.push({ filter, update });
        return origFindOneAndUpdate(filter, update, opts);
      });

      // Side B completes first
      expect((await runWorkerJob(createdJobsById.get(jobBId))).state).toBe('complete');
      expect(observedUpdates).toHaveLength(1);
      expect(tunnelDoc.endpointReprovision.deviceB.outcomeReceipt.outcome).toBe('completed');
      expect(tunnelDoc.endpointReprovision.state).toBe('queued');
      expect(tunnelDoc.pendingTunnelModification).toBe(true);
      expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(false);

      // Side A completes second -> MUST commit in ONE single Tunnels.findOneAndUpdate!
      observedUpdates.length = 0;
      expect((await runWorkerJob(createdJobsById.get(jobAId))).state).toBe('complete');
      expect(observedUpdates).toHaveLength(1);
      expect(observedUpdates[0].update.$set).toMatchObject({
        'endpointReprovision.deviceA.status': 'completed',
        'endpointReprovision.state': 'completed',
        'advancedOptions.usePrivateEndpoints': true,
        pendingTunnelModification: false
      });
      expect(
        observedUpdates[0].update.$set['endpointReprovision.deviceA.outcomeReceipt']
      ).toBeTruthy();
      expect(tunnelDoc.endpointReprovision.state).toBe('completed');
      expect(tunnelDoc.pendingTunnelModification).toBe(false);
      expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(true);

      Tunnels.findOneAndUpdate.mockImplementation(origFindOneAndUpdate);

      // 2. Preparing state with both sides completing before finalizeQueuedState (crashed HTTP
      //    worker) commits atomically on second side; failure during preparing transitions cleanly.
      const startPrepRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: false,
        target: buildTargetGuard(),
        user: { username: 'ops-admin' }
      });
      // Simulate HTTP worker had not yet transitioned preparing -> queued
      tunnelDoc.endpointReprovision.state = 'preparing';
      tunnelDoc.endpointReprovision.deviceA.status = 'pending';
      tunnelDoc.endpointReprovision.deviceB.status = 'pending';
      const [prepJobAId, prepJobBId] = startPrepRes.body.ids;
      // Side A completes during preparing -> stays preparing (side B still pending)
      expect((await runWorkerJob(createdJobsById.get(prepJobAId))).state).toBe('complete');
      expect(tunnelDoc.endpointReprovision.state).toBe('preparing');
      expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('completed');
      expect(tunnelDoc.endpointReprovision.deviceA.outcomeReceipt.outcome).toBe('completed');
      expect(tunnelDoc.pendingTunnelModification).toBe(true);
      expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(true);

      // Side B completes while STILL preparing -> atomically commits preparing -> completed!
      expect((await runWorkerJob(createdJobsById.get(prepJobBId))).state).toBe('complete');
      expect(tunnelDoc.endpointReprovision.state).toBe('completed');
      expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('completed');
      expect(tunnelDoc.endpointReprovision.deviceB.outcomeReceipt.outcome).toBe('completed');
      expect(tunnelDoc.pendingTunnelModification).toBe(false);
      expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(false);

      // 3. Rollback with deviceB.status === 'not_required' completing during rollback_preparing!
      tunnelDoc.pendingTunnelModification = true;
      tunnelDoc.endpointReprovision = {
        operationId: 'op-partial-prev',
        tunnelGeneration: tunnelDoc.lifecycleGeneration,
        revision: tunnelDoc.dispatchRevision,
        action: 'reprovision',
        state: 'partial_queue_failed',
        previousUsePrivateEndpoints: false,
        targetUsePrivateEndpoints: true,
        requestedBy: 'ops-admin',
        startedAt: new Date(),
        updatedAt: new Date(),
        leaseExpiresAt: null,
        completedAt: null,
        lastError: 'deviceB enqueue failed',
        deviceA: {
          machineId: MACHINE_A,
          jobId: 'prev-job-a',
          status: 'queued',
          error: '',
          updatedAt: new Date(),
          outcomeReceipt: null
        },
        deviceB: {
          machineId: MACHINE_B,
          jobId: null,
          status: 'enqueue_failed',
          error: 'disconnected',
          updatedAt: new Date(),
          outcomeReceipt: null
        }
      };

      // Complete side A WHILE rollback is still in 'rollback_preparing'!
      const origAddJob = deviceQueues.addJob;
      const addJobSpy = jest.spyOn(deviceQueues, 'addJob').mockImplementation(async (...args) => {
        const created = await origAddJob.apply(deviceQueues, args);
        expect(tunnelDoc.endpointReprovision.state).toBe('rollback_preparing');
        expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('not_required');
        const resRbA = await runWorkerJob(created);
        expect(resRbA.state).toBe('complete');
        // Single-document atomic commit directly from rollback_preparing!
        expect(tunnelDoc.endpointReprovision.state).toBe('rolled_back');
        expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('completed');
        expect(tunnelDoc.endpointReprovision.deviceA.outcomeReceipt.outcome).toBe('completed');
        expect(tunnelDoc.pendingTunnelModification).toBe(false);
        expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(false);
        return created;
      });

      const rbRes = await tunnelEndpointReprovision.startRollback({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        target: buildTargetGuard(),
        user: { username: 'ops-admin' }
      });
      addJobSpy.mockRestore();

      expect(rbRes.code).toBe(202);
      expect(tunnelDoc.endpointReprovision.state).toBe('rolled_back');
      expect(tunnelDoc.pendingTunnelModification).toBe(false);
      expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(false);
    });

    test('failed sibling in both orders (ambiguous->complete, complete->failed)', async () => {
      // Order 1: Side B is already in-flight on socket when Side A hits Send Timeout (ambiguous),
      // then Side B's socket succeeds and projects completed receipt without ever committing!
      const startRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: buildTargetGuard(),
        user: { username: 'ops-admin' }
      });
      const opId = startRes.body.operationId;
      const [jobAId, jobBId] = startRes.body.ids;

      let releaseSocketB = null;
      const socketBStarted = new Promise((resolve) => {
        mockDeviceSendMessage.mockImplementationOnce(async () => {
          resolve();
          await new Promise((resolve) => { releaseSocketB = resolve; });
          return { ok: 1, message: 'applied-b' };
        });
      });

      const jobBPromise = runWorkerJob(createdJobsById.get(jobBId));
      await socketBStarted;

      // While B is in-flight on socket, A times out -> ambiguous + tunnel failed
      const timeoutErrA = new Error('Send Timeout');
      timeoutErrA.type = 'timeout';
      mockDeviceSendMessage.mockRejectedValueOnce(timeoutErrA);
      expect((await runWorkerJob(createdJobsById.get(jobAId))).state).toBe('failed');
      expect(tunnelDoc.endpointReprovision.state).toBe('failed');
      expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('failed');
      expect(tunnelDoc.endpointReprovision.deviceA.outcomeReceipt.outcome).toBe('ambiguous');
      expect(tunnelDoc.pendingTunnelModification).toBe(true);
      expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(false);

      // Conflicting 'failed' vs existing 'ambiguous' receipt MUST fail closed!
      const outA = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      const tamperedAmbVsFail = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
        outcome: 'failed',
        fence: createdJobsById.get(jobAId).data.message.fence,
        record: { ...outA, status: 'failed' },
        outboxVerified: true,
        errorMessage: 'mismatch'
      });
      expect(tamperedAmbVsFail).toMatchObject({
        status: 'rejected',
        retryable: false,
        reason: 'authoritative_outbox_status_mismatch'
      });
      const rawOutA = outboxStore._docs.find((d) => d.opId === opId && d.machineId === MACHINE_A);
      rawOutA.status = 'failed';
      const conflictAmbVsFail = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
        outcome: 'failed',
        fence: createdJobsById.get(jobAId).data.message.fence,
        record: { ...rawOutA },
        errorMessage: 'mismatch'
      });
      rawOutA.status = 'ambiguous';
      expect(conflictAmbVsFail).toMatchObject({
        status: 'rejected',
        retryable: false,
        reason: 'conflicting_outcome_receipt'
      });

      // Now Side B finishes on socket -> records B completed receipt, NEVER commits!
      releaseSocketB();
      expect((await jobBPromise).state).toBe('complete');
      expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('completed');
      expect(tunnelDoc.endpointReprovision.deviceB.outcomeReceipt.outcome).toBe('completed');
      expect(tunnelDoc.endpointReprovision.state).toBe('failed');
      expect(tunnelDoc.pendingTunnelModification).toBe(true);
      expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(false);

      // Order 2: Side B completes FIRST (queued), then Side A fails (pre-send hydration error) ->
      // atomically transitions to rollback_failed without committing!
      mockDeviceSendMessage.mockReset();
      mockDeviceSendMessage.mockResolvedValue({
        ok: 1,
        message: 'OK',
        'router-cfg-hash': 'hash-ok'
      });
      // Clear sync barrier on MACHINE_A so rollback can proceed
      await outboxStore.updateMany(
        { machineId: MACHINE_A, status: 'ambiguous' },
        { $set: { requiresSyncBarrier: false, syncBarrierClearedAt: new Date() } }
      );

      const rbRes = await tunnelEndpointReprovision.startRollback({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        target: buildTargetGuard(),
        user: { username: 'ops-admin' }
      });
      const rbOpId = rbRes.body.operationId;
      const [rbJobAId, rbJobBId] = rbRes.body.ids;

      // Side B completes first
      expect((await runWorkerJob(createdJobsById.get(rbJobBId))).state).toBe('complete');
      expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('completed');
      expect(tunnelDoc.endpointReprovision.deviceB.outcomeReceipt.outcome).toBe('completed');
      expect(tunnelDoc.endpointReprovision.state).toBe('rollback_queued');
      expect(tunnelDoc.pendingTunnelModification).toBe(true);

      // Side A fails pre-send (corrupt key triggers hydration failure -> outcome 'failed')
      const savedKey1 = tunnelDoc.tunnelKeys.key1;
      tunnelDoc.tunnelKeys.key1 = '';
      expect((await runWorkerJob(createdJobsById.get(rbJobAId))).state).toBe('failed');
      tunnelDoc.tunnelKeys.key1 = savedKey1;

      expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('failed');
      expect(tunnelDoc.endpointReprovision.deviceA.outcomeReceipt.outcome).toBe('failed');
      expect(tunnelDoc.endpointReprovision.deviceB.outcomeReceipt.outcome).toBe('completed');
      expect(tunnelDoc.endpointReprovision.state).toBe('rollback_failed');
      expect(tunnelDoc.pendingTunnelModification).toBe(true);

      // Conflicting 'completed' vs existing 'failed' receipt on rbOpId fails closed!
      const outRbA = await outboxStore.findOne({ opId: rbOpId, machineId: MACHINE_A });
      const tamperedCompVsFail = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
        outcome: 'completed',
        fence: createdJobsById.get(rbJobAId).data.message.fence,
        record: { ...outRbA, status: 'completed' },
        outboxVerified: true
      });
      expect(tamperedCompVsFail).toMatchObject({
        status: 'rejected',
        retryable: false,
        reason: 'authoritative_outbox_status_mismatch'
      });
      const rawOutRbA = outboxStore._docs.find(
        (d) => d.opId === rbOpId && d.machineId === MACHINE_A
      );
      rawOutRbA.status = 'completed';
      const conflictCompVsFail = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
        outcome: 'completed',
        fence: createdJobsById.get(rbJobAId).data.message.fence,
        record: { ...rawOutRbA }
      });
      rawOutRbA.status = 'failed';
      expect(conflictCompVsFail).toMatchObject({
        status: 'rejected',
        retryable: false,
        reason: 'conflicting_outcome_receipt'
      });
    });

    test('stale gen fails closed, legacy ignores fenced, reconcile keeps claims', async () => {
      const startRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: buildTargetGuard(),
        user: { username: 'ops-admin' }
      });
      const opId = startRes.body.operationId;
      const [jobAId, jobBId] = startRes.body.ids;

      // 1. Legacy complete/error/remove MUST NOT touch fenced operation (revision >= 1)
      const legacyCompleteRes = await tunnelEndpointReprovision.complete(jobAId, {
        tunnelId: tunnelId.toString(),
        org: orgId.toString(),
        operationId: opId,
        tunnelGeneration: 0,
        side: 'deviceA'
      });
      expect(legacyCompleteRes).toBeNull();
      expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('queued');
      expect(tunnelDoc.endpointReprovision.deviceA.outcomeReceipt).toBeNull();

      const legacyErrRes = await tunnelEndpointReprovision.error(jobAId, {
        tunnelId: tunnelId.toString(),
        org: orgId.toString(),
        operationId: opId,
        tunnelGeneration: 0,
        side: 'deviceA',
        error: 'legacy error must not touch fenced scope'
      });
      expect(legacyErrRes).toBeNull();
      expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('queued');
      expect(tunnelDoc.endpointReprovision.state).toBe('queued');

      const legacyRemRes = await tunnelEndpointReprovision.remove({
        id: jobAId,
        _state: 'failed',
        data: {
          response: {
            data: {
              tunnelId: tunnelId.toString(),
              org: orgId.toString(),
              operationId: opId,
              tunnelGeneration: 0,
              side: 'deviceA'
            }
          }
        }
      });
      expect(legacyRemRes).toBeNull();
      expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('queued');

      // 2. Reconciliation uses same reducer AND MUST NOT clear active outbox completionClaimToken!
      const activeLeaseExp = new Date(Date.now() + 60000);
      await outboxStore.updateOne(
        { opId, machineId: MACHINE_A },
        {
          $set: {
            status: 'completed',
            completedAt: new Date(),
            completionAppliedAt: null,
            completionState: 'pending',
            completionClaimToken: 'active-worker-token-A',
            completionLeaseExpiresAt: activeLeaseExp
          }
        }
      );
      await outboxStore.updateOne(
        { opId, machineId: MACHINE_B },
        {
          $set: {
            status: 'completed',
            completedAt: new Date(),
            completionAppliedAt: null,
            completionState: 'pending',
            completionClaimToken: null,
            completionLeaseExpiresAt: null
          }
        }
      );

      await tunnelEndpointReprovision.reconcileOperationFromQueue(
        tunnelDoc,
        [orgId.toString()]
      );

      // Tunnel converged via reducer with immutable receipts on both sides!
      expect(tunnelDoc.endpointReprovision.state).toBe('completed');
      expect(tunnelDoc.pendingTunnelModification).toBe(false);
      expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(true);
      expect(tunnelDoc.endpointReprovision.deviceA.outcomeReceipt.outcome).toBe('completed');
      expect(tunnelDoc.endpointReprovision.deviceB.outcomeReceipt.outcome).toBe('completed');

      // Outbox A had an ACTIVE claim token -> reconciliation MUST NOT clear it!
      const outAAfterReconcile = await outboxStore.findOne({ opId, machineId: MACHINE_A });
      expect(outAAfterReconcile.completionClaimToken).toBe('active-worker-token-A');
      expect(outAAfterReconcile.completionLeaseExpiresAt).toBeTruthy();
      expect(outAAfterReconcile.completionAppliedAt).toBeNull();

      // Outbox B had NO active claim token -> reconciliation safely acknowledged it!
      const outBAfterReconcile = await outboxStore.findOne({ opId, machineId: MACHINE_B });
      expect(outBAfterReconcile.completionAppliedAt).toBeTruthy();
      expect(outBAfterReconcile.completionState).toBe('applied');

      // 3. Stale generation fails closed with retryable: false and zero mutation!
      tunnelDoc.lifecycleGeneration = 5;
      tunnelDoc.endpointReprovision.tunnelGeneration = 5;
      const staleRes = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
        outcome: 'completed',
        fence: createdJobsById.get(jobBId).data.message.fence,
        record: outBAfterReconcile,
        outboxVerified: true
      });
      expect(staleRes).toMatchObject({
        status: 'rejected',
        applied: false,
        alreadyConverged: false,
        rejected: true,
        retryable: false,
        reason: 'tunnel_generation_mismatch'
      });
    });

    test('sibling completed without valid receipt fails closed & schema validates', async () => {
      // 1. Mongoose Tunnels model schema validates outcomeReceipt subdocument structure
      const validReceiptTunnel = new Tunnels({
        org: orgId,
        num: 9,
        deviceA: devAId,
        deviceB: devBId,
        interfaceA: ifcAId,
        interfaceB: ifcBId,
        endpointReprovision: {
          operationId: 'op-schema-valid',
          tunnelGeneration: 2,
          revision: 1,
          action: 'reprovision',
          state: 'queued',
          previousUsePrivateEndpoints: false,
          targetUsePrivateEndpoints: true,
          deviceA: {
            machineId: MACHINE_A,
            status: 'completed',
            outcomeReceipt: {
              deliveryId: 'outbox:v1:tunnel:abc:op-schema-valid:1:2:deviceA:mA:reprovision',
              outboxRecordId: '507f1f77bcf86cd799439999',
              operationId: 'op-schema-valid',
              dispatchRevision: 1,
              lifecycleGeneration: 2,
              action: 'reprovision',
              side: 'deviceA',
              machineId: MACHINE_A,
              outcome: 'completed',
              recordedAt: new Date()
            }
          },
          deviceB: {
            machineId: MACHINE_B,
            status: 'queued',
            outcomeReceipt: null
          }
        }
      });
      expect(validReceiptTunnel.validateSync()).toBeUndefined();

      const invalidReceiptTunnel = new Tunnels({
        org: orgId,
        num: 9,
        deviceA: devAId,
        deviceB: devBId,
        interfaceA: ifcAId,
        interfaceB: ifcBId,
        endpointReprovision: {
          operationId: 'op-schema-invalid',
          tunnelGeneration: 2,
          revision: 1,
          action: 'reprovision',
          state: 'queued',
          previousUsePrivateEndpoints: false,
          targetUsePrivateEndpoints: true,
          deviceA: {
            machineId: MACHINE_A,
            status: 'completed',
            outcomeReceipt: {
              deliveryId: 'outbox:v1:tunnel:abc:op-schema-invalid:1:2:deviceA:mA:reprovision',
              operationId: 'op-schema-invalid',
              dispatchRevision: 1,
              lifecycleGeneration: 2,
              action: 'reprovision',
              side: 'deviceA',
              machineId: MACHINE_A,
              outcome: 'invalid_outcome_value',
              recordedAt: new Date()
            }
          }
        }
      });
      expect(invalidReceiptTunnel.validateSync()).toBeTruthy();

      // 2. Sibling side with status='completed' but missing outcomeReceipt MUST fail closed
      //    and NEVER commit tunnel preferences or release pendingTunnelModification!
      const startRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: buildTargetGuard(),
        user: { username: 'ops-admin' }
      });
      const opId = startRes.body.operationId;
      const [, jobBId] = startRes.body.ids;

      // Simulate corrupted sibling state: deviceA marked 'completed' with NO outcomeReceipt
      tunnelDoc.endpointReprovision.deviceA.status = 'completed';
      tunnelDoc.endpointReprovision.deviceA.outcomeReceipt = null;

      await outboxStore.updateOne(
        { opId, machineId: MACHINE_B },
        { $set: { status: 'completed', completedAt: new Date(), completionAppliedAt: null } }
      );
      const outB = await outboxStore.findOne({ opId, machineId: MACHINE_B });

      const missingSiblingReceiptRes = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
        outcome: 'completed',
        fence: createdJobsById.get(jobBId).data.message.fence,
        record: outB,
        outboxVerified: true,
        jobId: jobBId
      });
      expect(missingSiblingReceiptRes).toMatchObject({
        status: 'rejected',
        applied: false,
        alreadyConverged: false,
        rejected: true,
        retryable: false,
        reason: 'other_side_receipt_inconsistent'
      });
      expect(tunnelDoc.endpointReprovision.state).toBe('queued');
      expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('queued');
      expect(tunnelDoc.endpointReprovision.deviceB.outcomeReceipt).toBeNull();
      expect(tunnelDoc.pendingTunnelModification).toBe(true);
      expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(false);
    });
  });

  describe('Review gaps: authoritative outbox binding & non-destructive reconciliation', () => {
    test(
      'Gap 1 (ID tampering & spoofed proof): rejects missing/mismatched _id and untrusted flags',
      async () => {
        const startRes = await tunnelEndpointReprovision.startReprovision({
          tunnelId: tunnelId.toString(),
          orgList: [orgId.toString()],
          usePrivateEndpoints: true,
          target: buildTargetGuard(),
          user: { username: 'ops-admin' }
        });

        const opId = startRes.body.operationId;
        const [jobAId, jobBId] = startRes.body.ids;
        const fenceA = createdJobsById.get(jobAId).data.message.fence;
        const fenceB = createdJobsById.get(jobBId).data.message.fence;
        const outA = await outboxStore.findOne({ opId, machineId: MACHINE_A });
        const outB = await outboxStore.findOne({ opId, machineId: MACHINE_B });

        // 1. Caller-provided dispatchToken/outboxVerified MUST NOT project non-terminal outbox row
        const spoofedWithToken = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
          outcome: 'completed',
          fence: fenceA,
          record: { ...outA, status: 'completed' },
          dispatchToken: 'caller-forged-token-123',
          outboxVerified: true,
          jobId: jobAId
        });
        expect(spoofedWithToken).toMatchObject({
          status: 'rejected',
          applied: false,
          rejected: true,
          retryable: false
        });
        expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('queued');
        expect(tunnelDoc.endpointReprovision.deviceA.outcomeReceipt).toBeNull();

        // Transition outbox A to real terminal 'completed' in authoritative outboxStore
        await outboxStore.updateOne(
          { opId, machineId: MACHINE_A },
          { $set: { status: 'completed', completedAt: new Date(), completionAppliedAt: null } }
        );
        const terminalOutA = await outboxStore.findOne({ opId, machineId: MACHINE_A });

        // 2. Missing _id on record MUST fail closed even when outbox is terminal with flags set
        const recordWithoutId = { ...terminalOutA };
        delete recordWithoutId._id;
        const missingIdRes = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
          outcome: 'completed',
          fence: fenceA,
          record: recordWithoutId,
          dispatchToken: 'caller-forged-token-123',
          outboxVerified: true,
          jobId: jobAId
        });
        expect(missingIdRes).toMatchObject({
          status: 'rejected',
          applied: false,
          rejected: true,
          retryable: false,
          reason: 'missing_or_invalid_outbox_record_id'
        });
        expect(tunnelDoc.endpointReprovision.deviceA.outcomeReceipt).toBeNull();

        // 3. Invalid non-ObjectId _id MUST fail closed
        const invalidIdRes = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
          outcome: 'completed',
          fence: fenceA,
          record: { ...terminalOutA, _id: 'not-a-valid-object-id' },
          outboxVerified: true,
          jobId: jobAId
        });
        expect(invalidIdRes).toMatchObject({
          status: 'rejected',
          applied: false,
          rejected: true,
          retryable: false,
          reason: 'missing_or_invalid_outbox_record_id'
        });
        expect(tunnelDoc.endpointReprovision.deviceA.outcomeReceipt).toBeNull();

        // 4. Tampered/mismatched _id (different valid ObjectId than outbox row) MUST fail closed
        const tamperedId = new mongoose.Types.ObjectId();
        const tamperedIdRes = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
          outcome: 'completed',
          fence: fenceA,
          record: { ...terminalOutA, _id: tamperedId },
          dispatchToken: 'caller-forged-token-123',
          outboxVerified: true,
          jobId: jobAId
        });
        expect(tamperedIdRes).toMatchObject({
          status: 'rejected',
          applied: false,
          rejected: true,
          retryable: false,
          reason: 'outbox_record_id_mismatch'
        });
        expect(tunnelDoc.endpointReprovision.deviceA.outcomeReceipt).toBeNull();

        // 5. Forged completionClaimToken MUST fail closed
        const forgedClaimRes = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
          outcome: 'completed',
          fence: fenceA,
          record: terminalOutA,
          completionClaimToken: 'forged-claim-token',
          outboxVerified: true,
          jobId: jobAId
        });
        expect(forgedClaimRes).toMatchObject({
          status: 'rejected',
          applied: false,
          rejected: true,
          reason: 'completion_claim_token_mismatch'
        });
        expect(tunnelDoc.endpointReprovision.deviceA.outcomeReceipt).toBeNull();

        // 6. Legacy complete() with fencedOutbox:true MUST NOT bypass authoritative receipt path
        const legacyBypassRes = await tunnelEndpointReprovision.complete(jobAId, {
          tunnelId: tunnelId.toString(),
          org: orgId.toString(),
          operationId: opId,
          tunnelGeneration: tunnelDoc.lifecycleGeneration,
          revision: tunnelDoc.dispatchRevision,
          action: 'reprovision',
          machineId: MACHINE_A,
          side: 'deviceA',
          fencedOutbox: true,
          dispatchToken: 'caller-forged-token-123',
          outboxVerified: true
        });
        expect(legacyBypassRes).toBeNull();
        expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('queued');
        expect(tunnelDoc.endpointReprovision.deviceA.outcomeReceipt).toBeNull();

        // 7. Genuine authoritative terminal outbox decision projects valid receipt with immutable
        //    outboxRecordId bound into deliveryId, and zero secrets persisted!
        const validRes = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
          outcome: 'completed',
          fence: fenceA,
          record: terminalOutA,
          jobId: jobAId
        });
        expect(validRes).toMatchObject({
          status: 'applied',
          applied: true,
          rejected: false
        });
        const receiptA = tunnelDoc.endpointReprovision.deviceA.outcomeReceipt;
        expect(receiptA.outboxRecordId).toBe(terminalOutA._id.toString());
        expect(receiptA.deliveryId).toContain(terminalOutA._id.toString());
        const serializedReceipt = JSON.stringify(receiptA);
        for (const psk of Object.values(CANARY_PSKS)) {
          expect(serializedReceipt).not.toContain(psk);
        }
        expect(serializedReceipt).not.toContain('dispatchToken');
        expect(serializedReceipt).not.toContain('completionClaimToken');

        // 8. Mongoose schema rejects outcomeReceipt missing outboxRecordId
        const missingOutboxIdSchemaTunnel = new Tunnels({
          org: orgId,
          num: 9,
          deviceA: devAId,
          deviceB: devBId,
          interfaceA: ifcAId,
          interfaceB: ifcBId,
          endpointReprovision: {
            operationId: 'op-schema-no-outbox-id',
            tunnelGeneration: 2,
            revision: 1,
            action: 'reprovision',
            state: 'queued',
            previousUsePrivateEndpoints: false,
            targetUsePrivateEndpoints: true,
            deviceA: {
              machineId: MACHINE_A,
              status: 'completed',
              outcomeReceipt: {
                deliveryId:
                'outbox:v1:tunnel:507f1f77bcf86cd799439999:abc:op:1:2:deviceA:mA:reprovision',
                outboxRecordId: null,
                operationId: 'op-schema-no-outbox-id',
                dispatchRevision: 1,
                lifecycleGeneration: 2,
                action: 'reprovision',
                side: 'deviceA',
                machineId: MACHINE_A,
                outcome: 'completed',
                recordedAt: new Date()
              }
            }
          }
        });
        expect(missingOutboxIdSchemaTunnel.validateSync()).toBeTruthy();

        // 9. Tampered sibling receipt (null outboxRecordId / unbound deliveryId) blocks commit
        tunnelDoc.endpointReprovision.deviceA.outcomeReceipt.outboxRecordId = null;
        await outboxStore.updateOne(
          { opId, machineId: MACHINE_B },
          { $set: { status: 'completed', completedAt: new Date(), completionAppliedAt: null } }
        );
        const terminalOutB = await outboxStore.findOne({ opId, machineId: MACHINE_B });
        const tamperedSiblingRes = await tunnelEndpointReprovision.handleFencedDispatchOutcome({
          outcome: 'completed',
          fence: fenceB,
          record: terminalOutB,
          jobId: jobBId
        });
        expect(tamperedSiblingRes).toMatchObject({
          status: 'rejected',
          retryable: false,
          reason: 'other_side_receipt_inconsistent'
        });
        expect(tunnelDoc.endpointReprovision.state).toBe('queued');
        expect(tunnelDoc.pendingTunnelModification).toBe(true);
        expect(outB._id).toBeTruthy();
      });

    test(
      'Gap 1 (broker-owned path): processDueCompletionRetries fails closed without valid _id',
      async () => {
        const startRes = await tunnelEndpointReprovision.startReprovision({
          tunnelId: tunnelId.toString(),
          orgList: [orgId.toString()],
          usePrivateEndpoints: true,
          target: buildTargetGuard(),
          user: { username: 'ops-admin' }
        });

        const opId = startRes.body.operationId;
        await outboxStore.updateOne(
          { opId, machineId: MACHINE_A },
          { $set: { status: 'completed', completedAt: new Date(), completionAppliedAt: null } }
        );
        // Corrupt raw stored row to drop immutable _id
        const rawA = outboxStore._docs.find((d) => d.opId === opId && d.machineId === MACHINE_A);
        rawA._id = null;

        const handlerSpy = jest.fn(tunnelEndpointReprovision.handleFencedDispatchOutcome);
        preDispatchFence.configureRuntime({
          outboxStore,
          completionHandlers: { tunnel: handlerSpy }
        });

        const sweepStats = await preDispatchFence.processDueCompletionRetries({
          outboxStore,
          now: new Date()
        });
        expect(handlerSpy).not.toHaveBeenCalled();
        expect(sweepStats.applied).toBe(0);
        expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('queued');
        expect(tunnelDoc.endpointReprovision.deviceA.outcomeReceipt).toBeNull();
      });

    test(
      'Gap 2 (delayed receipt after missing/failed Kue): recovers via relay without markSideFailed',
      async () => {
        const startRes = await tunnelEndpointReprovision.startReprovision({
          tunnelId: tunnelId.toString(),
          orgList: [orgId.toString()],
          usePrivateEndpoints: true,
          target: buildTargetGuard(),
          user: { username: 'ops-admin' }
        });

        const opId = startRes.body.operationId;
        const [jobAId, jobBId] = startRes.body.ids;

        // Subcase A: Kue job A is MISSING from Redis (e.g. eviction or removeOnComplete) and
        // Kue job B is FAILED in Redis, while both outbox rows are still 'queued'.
        mockFakeRedisJobs.delete(String(jobAId));
        const kueJobBStored = mockFakeRedisJobs.get(String(jobBId));
        kueJobBStored._state = 'failed';
        kueJobBStored._error = 'ephemeral redis kue failure';

        const reconciled = await tunnelEndpointReprovision.reconcileOperationFromQueue(
          populateTunnelDoc(tunnelDoc),
          [orgId.toString()]
        );

        // MUST NEVER mark either side failed/removed or fail the operation from Kue alone!
        expect(reconciled.endpointReprovision.state).toBe('queued');
        expect(reconciled.endpointReprovision.deviceA.status).toBe('queued');
        expect(reconciled.endpointReprovision.deviceB.status).toBe('queued');
        expect(reconciled.endpointReprovision.deviceA.outcomeReceipt).toBeNull();
        expect(reconciled.endpointReprovision.deviceB.outcomeReceipt).toBeNull();
        expect(reconciled.pendingTunnelModification).toBe(true);
        expect(reconciled.advancedOptions.usePrivateEndpoints).toBe(false);

        // Instead, orphaned 'queued' outbox rows were safely transitioned to 'pending_enqueue'
        // via CAS for outbox relay recovery!
        const outAAfterRec = await outboxStore.findOne({ opId, machineId: MACHINE_A });
        const outBAfterRec = await outboxStore.findOne({ opId, machineId: MACHINE_B });
        expect(outAAfterRec.status).toBe('pending_enqueue');
        expect(outAAfterRec.kueJobId).toBeNull();
        expect(outBAfterRec.status).toBe('pending_enqueue');
        expect(outBAfterRec.kueJobId).toBeNull();

        // Outbox relay re-enqueues fresh metadata-only jobs and broker delivers delayed successes!
        const relayWorker = new OutboxRelayWorker({
          configs: {
            get: (k) => (k === 'mongoUrl' ? 'mongodb://127.0.0.1:27099/flexiwan_test' : true)
          },
          store: outboxStore,
          queue: deviceQueues,
          requireIsolatedLoopback: true
        });
        const relayRes = await relayWorker.runOnce({ now: new Date() });
        expect(relayRes.relay.enqueued).toBe(2);

        const outARelayed = await outboxStore.findOne({ opId, machineId: MACHINE_A });
        const outBRelayed = await outboxStore.findOne({ opId, machineId: MACHINE_B });
        expect(outARelayed.status).toBe('queued');
        expect(outBRelayed.status).toBe('queued');

        const jobARelayed = createdJobsById.get(outARelayed.kueJobId);
        const jobBRelayed = createdJobsById.get(outBRelayed.kueJobId);
        expect((await runWorkerJob(jobARelayed)).state).toBe('complete');
        expect((await runWorkerJob(jobBRelayed)).state).toBe('complete');

        // Delayed successful receipts converge and commit Tunnel atomically!
        expect(tunnelDoc.endpointReprovision.state).toBe('completed');
        expect(tunnelDoc.pendingTunnelModification).toBe(false);
        expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(true);
        expect(tunnelDoc.endpointReprovision.deviceA.outcomeReceipt.outcome).toBe('completed');
        expect(tunnelDoc.endpointReprovision.deviceA.outcomeReceipt.outboxRecordId)
          .toBe(outARelayed._id.toString());
        expect(tunnelDoc.endpointReprovision.deviceB.outcomeReceipt.outcome).toBe('completed');
        expect(tunnelDoc.endpointReprovision.deviceB.outcomeReceipt.outboxRecordId)
          .toBe(outBRelayed._id.toString());
      });

    test(
      'Gap 2 (reconciliation vs active claim): respects dispatch, relay, and completion claims',
      async () => {
        const startRes = await tunnelEndpointReprovision.startReprovision({
          tunnelId: tunnelId.toString(),
          orgList: [orgId.toString()],
          usePrivateEndpoints: true,
          target: buildTargetGuard(),
          user: { username: 'ops-admin' }
        });

        const opId = startRes.body.operationId;
        const [jobAId, jobBId] = startRes.body.ids;
        const jobA = createdJobsById.get(jobAId);
        const jobB = createdJobsById.get(jobBId);

        // 1. Concurrent race: reconcile reads outbox A as 'queued', then while reading missing Kue
        //    job A, broker acquires an active dispatchToken claim on A (queued -> dispatching)!
        let releaseSocketA = null;
        const socketAInFlight = new Promise((resolve) => {
          mockDeviceSendMessage.mockImplementationOnce(async () => {
            resolve();
            await new Promise((resolve) => { releaseSocketA = resolve; });
            return { ok: 1, message: 'applied-a-after-race' };
          });
        });

        const origGetJobById = deviceQueues.getJobById.bind(deviceQueues);
        let jobAPromise = null;
        const getJobSpy = jest.spyOn(deviceQueues, 'getJobById').mockImplementation(
          async (id, includeError) => {
            if (String(id) === String(jobAId) && !jobAPromise) {
            // Broker claims outbox A ('queued' -> 'dispatching') concurrently while Kue is missing!
              mockFakeRedisJobs.delete(String(jobAId));
              jobAPromise = runWorkerJob(jobA);
              await socketAInFlight;
              return null;
            }
            return origGetJobById(id, includeError);
          }
        );

        // Put outbox B in active relay claim ('pending_enqueue' with active relayToken)
        const activeRelayExp = new Date(Date.now() + 60000);
        await outboxStore.updateOne(
          { opId, machineId: MACHINE_B },
          {
            $set: {
              status: 'pending_enqueue',
              kueJobId: null,
              relayToken: 'active-relay-token-B',
              relayLeaseExpiresAt: activeRelayExp
            }
          }
        );

        const reconciledDuringActiveClaims = await tunnelEndpointReprovision
          .reconcileOperationFromQueue(populateTunnelDoc(tunnelDoc), [orgId.toString()]);
        getJobSpy.mockRestore();

        // Active dispatch claim on A MUST be untouched (still 'dispatching' with dispatchToken),
        // active relay claim on B MUST be untouched, and Tunnel MUST stay 'queued' (never failed)!
        const outADuringDispatch = await outboxStore.findOne({ opId, machineId: MACHINE_A });
        expect(outADuringDispatch.status).toBe('dispatching');
        expect(outADuringDispatch.dispatchToken).toBeTruthy();

        const outBDuringRelay = await outboxStore.findOne({ opId, machineId: MACHINE_B });
        expect(outBDuringRelay.status).toBe('pending_enqueue');
        expect(outBDuringRelay.relayToken).toBe('active-relay-token-B');

        expect(reconciledDuringActiveClaims.endpointReprovision.state).toBe('queued');
        expect(reconciledDuringActiveClaims.endpointReprovision.deviceA.status).toBe('queued');
        expect(reconciledDuringActiveClaims.endpointReprovision.deviceA.outcomeReceipt).toBeNull();
        expect(reconciledDuringActiveClaims.endpointReprovision.deviceB.status).toBe('queued');
        expect(reconciledDuringActiveClaims.endpointReprovision.deviceB.outcomeReceipt).toBeNull();

        // Release active broker worker A -> delayed successful receipt projects cleanly!
        releaseSocketA();
        expect((await jobAPromise).state).toBe('complete');
        expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('completed');
        expect(tunnelDoc.endpointReprovision.deviceA.outcomeReceipt.outcome).toBe('completed');
        expect(tunnelDoc.endpointReprovision.deviceA.outcomeReceipt.outboxRecordId)
          .toBe(outADuringDispatch._id.toString());

        // 2. Active completionClaimToken handoff on B:
        //    Worker B finishes dispatch, acquires completionClaimToken, pauses before projecting;
        //    reconcileOperationFromQueue runs concurrently -> converges Tunnel via receipt-backed
        //    reducer WITHOUT clearing B's active completionClaimToken; then worker B resumes,
        //    sees already-converged with 0 extra Tunnel writes, and releases its own claim cleanly!
        await outboxStore.updateOne(
          { opId, machineId: MACHINE_B },
          { $set: { relayToken: null, relayLeaseExpiresAt: null } }
        );

        let resumeWorkerBCompletion = null;
        let notifyWorkerBClaimed = null;
        const workerBClaimed = new Promise((resolve) => { notifyWorkerBClaimed = resolve; });
        const origHandler = tunnelEndpointReprovision.handleFencedDispatchOutcome;
        preDispatchFence.configureRuntime({
          outboxStore,
          completionHandlers: {
            tunnel: jest.fn(async (args) => {
              notifyWorkerBClaimed();
              await new Promise((resolve) => { resumeWorkerBCompletion = resolve; });
              return origHandler(args);
            })
          }
        });

        const jobBPromise = runWorkerJob(jobB);
        await workerBClaimed;

        const outBClaimed = await outboxStore.findOne({ opId, machineId: MACHINE_B });
        expect(outBClaimed.status).toBe('completed');
        expect(outBClaimed.completionClaimToken).toBeTruthy();
        expect(outBClaimed.completionAppliedAt).toBeNull();

        // Reconcile runs while worker B holds active completionClaimToken
        await tunnelEndpointReprovision.reconcileOperationFromQueue(
          populateTunnelDoc(tunnelDoc),
          [orgId.toString()]
        );

        // Tunnel converged with immutable receipt on B while preserving B's active claim!
        expect(tunnelDoc.endpointReprovision.state).toBe('completed');
        expect(tunnelDoc.pendingTunnelModification).toBe(false);
        expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(true);
        expect(tunnelDoc.endpointReprovision.deviceB.outcomeReceipt.outboxRecordId)
          .toBe(outBClaimed._id.toString());

        const outBAfterReconcile = await outboxStore.findOne({ opId, machineId: MACHINE_B });
        expect(outBAfterReconcile.completionClaimToken).toBe(outBClaimed.completionClaimToken);
        expect(outBAfterReconcile.completionAppliedAt).toBeNull();

        // Resume worker B: 0 extra Tunnel writes, sees already-converged, acks its own claim!
        const origFindOneAndUpdate = Tunnels.findOneAndUpdate.getMockImplementation();
        let extraTunnelWrites = 0;
        Tunnels.findOneAndUpdate.mockImplementation((filter, update, opts) => {
          extraTunnelWrites += 1;
          return origFindOneAndUpdate(filter, update, opts);
        });
        resumeWorkerBCompletion();
        expect((await jobBPromise).state).toBe('complete');
        Tunnels.findOneAndUpdate.mockImplementation(origFindOneAndUpdate);

        expect(extraTunnelWrites).toBe(0);
        const outBFinal = await outboxStore.findOne({ opId, machineId: MACHINE_B });
        expect(outBFinal.completionState).toBe('applied');
        expect(outBFinal.completionAppliedAt).toBeTruthy();
        expect(outBFinal.completionClaimToken).toBeNull();
      });
  });
});
