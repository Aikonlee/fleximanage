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
const preDispatchFence = require('../broker/preDispatchFence');
const { recoverExpiredDispatchLeases } = require('../broker/outboxRelay');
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

    // 1. Missing dispatchToken and outboxVerified !== true -> explicit rejected contract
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
      reason: 'missing_authoritative_proof'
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
});
