/** @jest-environment node */
'use strict';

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

const mongoose = require('mongoose');

const CANARY_KEYS = {
  key1: 'aa11bb22cc33dd44ee55ff6677889900',
  key2: '11223344556677889900aabbccddeeff',
  key3: 'ffeeddccbbaa00998877665544332211',
  key4: '00998877665544332211ffeeddccbbaa'
};

// In-memory Kue queue faithful to Kue worker.js completion/removal ordering:
// worker calls processor(job) -> done(err, result) -> job.complete() ->
// if (job.removeOnComplete()) job.remove()
const mockFakeRedisJobs = new Map();
let nextKueJobId = 1;
const mockProcessors = {};
const eventTimeline = [];

const makeKueJob = (type, data) => {
  const job = {
    id: String(nextKueJobId++),
    type,
    data,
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
    on () { return job; },
    error (err) { job._error = err; return job; },
    state (s) { job._state = s; return job; },
    failed () { job._state = 'failed'; return job; },
    toJSON () {
      return { attempts: { remaining: job._max_attempts - job._attempts + 1 } };
    },
    set (field, val, cb) {
      if (field === 'data') {
        job.data = typeof val === 'string' ? JSON.parse(val) : val;
      }
      if (typeof cb === 'function') cb(null);
      return job;
    },
    remove (cb) {
      mockFakeRedisJobs.delete(String(job.id));
      eventTimeline.push(`kue:removed:${job.id}`);
      if (typeof cb === 'function') cb(null);
      return Promise.resolve(job);
    },
    save (cb) {
      mockFakeRedisJobs.set(String(job.id), job);
      if (typeof cb === 'function') cb(null);
      return job;
    }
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
      const job = mockFakeRedisJobs.get(String(id));
      if (!job) return cb(new Error(`job "${id}" doesnt exist`));
      return cb(null, job);
    })
  }
}));

jest.mock('../configs', () => () => ({
  get: (key) => ({
    kuePrefix: 'testq',
    redisUrl: 'redis://127.0.0.1:6379',
    redisTotalRetryTime: 1000,
    redisTotalAttempts: 1,
    jobTimeout: 60000,
    tunnelPort: '4789',
    globalTunnelMtu: 1500,
    defaultTunnelOspfCost: 100,
    tcpClampingHeaderSize: 40
  })[key]
}));

jest.mock('../logging/logging', () => () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}));

const mockSendMsg = jest.fn();
jest.mock('../broker/utils', () => ({
  sendMsg: mockSendMsg
}));

jest.mock('../deviceLogic/sync', () => ({
  updateSyncStatus: jest.fn(async () => {}),
  updateSyncStatusBasedOnJobResult: jest.fn(async () => {})
}));

jest.mock('../websocket/Connections', () => () => ({
  isConnected: jest.fn(() => true),
  isSocketAlive: jest.fn(() => true),
  getDeviceInfo: jest.fn(() => ({ socket: {}, deviceObj: { _id: 'devA' } })),
  deviceDisconnect: jest.fn()
}));

jest.mock('../notifications/notifications', () => () => ({
  resolveNotificationsOfDeletedTunnels: jest.fn(async () => {})
}));

jest.mock('../deviceLogic/publicAddressLimiter', () => ({
  release: jest.fn(async () => {})
}));

jest.mock('../periodic/deviceStatus', () => () => ({
  clearTunnelStatus: jest.fn()
}));

const Tunnels = require('../models/tunnels');
const Organizations = require('../models/organizations');
const { devices: DevicesModel } = require('../models/devices');
const broker = require('../broker/broker');
const tunnelEndpointReprovision = require('../deviceLogic/tunnelEndpointReprovision');

function getPath (obj, dotted) {
  return dotted.split('.').reduce((acc, p) => (acc == null ? undefined : acc[p]), obj);
}

function setPath (obj, dotted, value) {
  const parts = dotted.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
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
      if (op === '$in' && !val.map(normVal).includes(normVal(actual))) return false;
      else if (op === '$nin' && val.map(normVal).includes(normVal(actual))) return false;
      else if (op === '$ne' && normVal(actual) === normVal(val)) return false;
      else if (op === '$exists' && (actual !== undefined) !== Boolean(val)) return false;
      else if (op === '$lte' && !(toComparable(actual) <= toComparable(val))) return false;
      else if (op === '$gt' && !(toComparable(actual) > toComparable(val))) return false;
    }
    return true;
  }
  return normVal(actual) === normVal(expected);
}

function matchesFilter (doc, filter = {}) {
  for (const [k, v] of Object.entries(filter)) {
    if (k === '$or') {
      if (!v.some(b => matchesFilter(doc, b))) return false;
    } else if (k === '$and') {
      if (!v.every(b => matchesFilter(doc, b))) return false;
    } else if (!matchCondition(getPath(doc, k), v)) {
      return false;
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
}

// Run a queued job through the real deviceQueue + broker processor and Kue worker completion
function runRealWorkerOnJob (job) {
  const proc = mockProcessors[job.type];
  if (!proc) throw new Error(`No processor registered for ${job.type}`);
  return new Promise((resolve) => {
    job._state = 'active';
    const ctx = { pause: jest.fn((_ms, cb) => cb && cb()), resume: jest.fn() };
    proc(job, ctx, (err, result) => {
      if (err) {
        job._state = 'failed';
        eventTimeline.push(`kue:failed:${job.id}`);
        return resolve({ state: 'failed', err });
      }
      job._state = 'complete';
      job.result = result;
      eventTimeline.push(`kue:complete:${job.id}`);
      if (job.removeOnComplete()) {
        job.remove();
      }
      resolve({ state: 'complete', result });
    });
  });
}

describe('F3: real broker/deviceQueue ordering and secret-scrubbed terminal job retention', () => {
  const orgId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439001');
  const devAId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439101');
  const devBId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439102');
  const ifcAId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439201');
  const ifcBId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439202');
  const tunnelId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439301');

  let tunnelDoc;
  let devA;
  let devB;

  const populateDoc = (doc) => {
    if (!doc) return null;
    return {
      ...JSON.parse(JSON.stringify(doc)),
      _id: doc._id,
      org: { _id: orgId, tunnelRange: '10.100.0.0', vxlanPort: '4789' },
      deviceA: devA,
      deviceB: devB
    };
  };

  const chain = (resolver) => {
    const q = {
      populate: jest.fn(() => q),
      select: jest.fn(() => q),
      lean: jest.fn(async () => resolver()),
      then: (res, rej) => Promise.resolve().then(resolver).then(res, rej)
    };
    return q;
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockFakeRedisJobs.clear();
    nextKueJobId = 1;
    eventTimeline.length = 0;

    devA = {
      _id: devAId,
      machineId: 'machine-A',
      hostname: 'devA',
      versions: { agent: '6.6.0', router: '6.6.0' },
      interfaces: [{
        _id: ifcAId,
        devId: 'pci:00:03.0',
        name: 'wan0',
        type: 'WAN',
        isAssigned: true,
        dhcp: 'no',
        IPv4: '192.168.100.155',
        IPv4Mask: '24',
        gateway: '192.168.100.1',
        PublicIP: '116.147.67.118',
        PublicPort: '51001',
        useFixedPublicPort: false,
        bandwidthMbps: { tx: 100, rx: 100 }
      }],
      staticroutes: [],
      bgp: { enable: false }
    };
    devB = {
      _id: devBId,
      machineId: 'machine-B',
      hostname: 'devB',
      versions: { agent: '6.6.0', router: '6.6.0' },
      interfaces: [{
        _id: ifcBId,
        devId: 'pci:00:03.0',
        name: 'wan0',
        type: 'WAN',
        isAssigned: true,
        dhcp: 'no',
        IPv4: '192.168.100.171',
        IPv4Mask: '24',
        gateway: '192.168.100.1',
        PublicIP: '129.203.198.205',
        PublicPort: '51004',
        useFixedPublicPort: false,
        bandwidthMbps: { tx: 100, rx: 100 }
      }],
      staticroutes: [],
      bgp: { enable: false }
    };

    tunnelDoc = {
      _id: tunnelId,
      org: orgId,
      num: 4,
      isActive: true,
      lifecycleGeneration: 0,
      isPending: false,
      deviceAconf: true,
      deviceBconf: true,
      pendingTunnelModification: false,
      pendingTunnelModificationToken: null,
      endpointReprovision: null,
      encryptionMethod: 'psk',
      tunnelKeys: { ...CANARY_KEYS },
      deviceA: devAId,
      interfaceA: ifcAId,
      deviceB: devBId,
      interfaceB: ifcBId,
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
    };

    jest.spyOn(Organizations, 'findOne').mockImplementation(() => chain(() => ({
      _id: orgId,
      tunnelRange: '10.100.0.0',
      vxlanPort: '4789'
    })));
    jest.spyOn(DevicesModel, 'aggregate').mockReturnValue({
      allowDiskUse: jest.fn(async () => [])
    });
    jest.spyOn(Tunnels, 'findOne').mockImplementation((filter) => chain(() => (
      matchesFilter(tunnelDoc, filter) ? populateDoc(tunnelDoc) : null
    )));
    jest.spyOn(Tunnels, 'findOneAndUpdate').mockImplementation((filter, update) => chain(() => {
      if (!matchesFilter(tunnelDoc, filter)) return null;
      applyUpdate(tunnelDoc, update);
      return populateDoc(tunnelDoc);
    }));
    jest.spyOn(Tunnels, 'updateOne').mockImplementation(async (filter, update) => {
      if (!matchesFilter(tunnelDoc, filter)) return { matchedCount: 0, modifiedCount: 0 };
      applyUpdate(tunnelDoc, update);
      return { matchedCount: 1, modifiedCount: 1 };
    });

    mockSendMsg.mockImplementation(() => (_prev, cb) => {
      cb(null, { message: 'ok', 'router-cfg-hash': 'hash-1' });
    });

    // Directly start queues via deviceConnectionOpened without waiting on init event emission
    mockFakeQueue.create.mockImplementation((type, data) => {
      const job = makeKueJob(type, data);
      if (data?.metadata?.init) {
        const listeners = {};
        job.on = (ev, fn) => { listeners[ev] = fn; return job; };
        const origSave = job.save;
        job.save = (cb) => {
          origSave(cb);
          setImmediate(() => {
            if (mockProcessors[type]) {
              mockProcessors[type](job, { pause: jest.fn(), resume: jest.fn() }, () => {
                mockFakeRedisJobs.delete(String(job.id));
                if (listeners.complete) listeners.complete(true);
              });
            }
          });
          return job;
        };
      }
      return job;
    });

    await broker.deviceConnectionOpened('machine-A');
    await broker.deviceConnectionOpened('machine-B');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('broker awaits durable dispatcher.complete BEFORE Kue finishes job, retains ' +
       'secret-scrubbed terminal marker, and never falsely marks completed job removed',
  async () => {
    const startRes = await tunnelEndpointReprovision.startReprovision({
      tunnelId: tunnelId.toString(),
      orgList: [orgId.toString()],
      usePrivateEndpoints: true,
      target: {
        num: 4,
        deviceA: devAId.toString(),
        deviceB: devBId.toString(),
        interfaceA: ifcAId.toString(),
        interfaceB: ifcBId.toString()
      },
      user: { username: 'ops-admin' }
    });
    expect(startRes.code).toBe(202);
    const [jobAId, jobBId] = startRes.body.ids;
    const jobA = mockFakeRedisJobs.get(jobAId);
    const jobB = mockFakeRedisJobs.get(jobBId);
    expect(jobA).toBeDefined();
    expect(jobB).toBeDefined();

    // Delay DB write in dispatcher.complete for jobA to expose unawaited broker callback race
    const origFindOneAndUpdate = Tunnels.findOneAndUpdate.getMockImplementation();
    let delayedOnce = false;
    Tunnels.findOneAndUpdate.mockImplementation((filter, update, options) => {
      if (!delayedOnce && update.$set?.['endpointReprovision.deviceA.status'] === 'completed') {
        delayedOnce = true;
        return {
          populate: jest.fn().mockReturnThis(),
          then: (res, rej) => new Promise((resolve) => setTimeout(resolve, 40)).then(() => {
            eventTimeline.push(`db:complete:${jobAId}`);
            return origFindOneAndUpdate(filter, update, options);
          }).then(res, rej)
        };
      }
      return origFindOneAndUpdate(filter, update, options);
    });

    // Run real broker processor + Kue done() on jobA
    await runRealWorkerOnJob(jobA);

    // 1. DB completion MUST have finished BEFORE Kue finalized jobA
    const dbIdx = eventTimeline.indexOf(`db:complete:${jobAId}`);
    const kueIdx = eventTimeline.indexOf(`kue:complete:${jobAId}`);
    expect(dbIdx).toBeGreaterThanOrEqual(0);
    expect(kueIdx).toBeGreaterThan(dbIdx);
    expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('completed');

    // 2. Job A MUST be retained as a secret-scrubbed terminal marker (not deleted on complete)
    expect(mockFakeRedisJobs.has(jobAId)).toBe(true);
    expect(mockFakeRedisJobs.get(jobAId)._state).toBe('complete');
    const serializedA = JSON.stringify(mockFakeRedisJobs.get(jobAId).data);
    for (const keyVal of Object.values(CANARY_KEYS)) {
      expect(serializedA).not.toContain(keyVal);
    }

    // 3. Simulate transient MongoDB failure during broker.js dispatcher.complete for jobB:
    //    Job B MUST remain retained (secret-scrubbed) in 'complete' state so reconcile converges
    //    to 'completed' instead of falsely marking side B 'removed'!
    let failDbOnce = true;
    Tunnels.findOneAndUpdate.mockImplementation((filter, update, options) => {
      if (failDbOnce && update.$set?.['endpointReprovision.deviceB.status'] === 'completed') {
        failDbOnce = false;
        return {
          populate: jest.fn().mockReturnThis(),
          then: (_res, rej) => Promise.reject(new Error('Transient Mongo outage')).then(_res, rej)
        };
      }
      return origFindOneAndUpdate(filter, update, options);
    });

    await runRealWorkerOnJob(jobB);

    // Even though DB write failed transiently, Job B is STILL in Redis with scrubbed secrets!
    expect(mockFakeRedisJobs.has(jobBId)).toBe(true);
    expect(mockFakeRedisJobs.get(jobBId)._state).toBe('complete');
    const serializedB = JSON.stringify(mockFakeRedisJobs.get(jobBId).data);
    for (const keyVal of Object.values(CANARY_KEYS)) {
      expect(serializedB).not.toContain(keyVal);
    }
    expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('queued');

    // Reconcile now sees Job B state === 'complete' (NOT missing/removed) and commits cleanly!
    await tunnelEndpointReprovision.reconcileOperationFromQueue(
      populateDoc(tunnelDoc),
      [orgId.toString()]
    );
    expect(tunnelDoc.endpointReprovision.deviceB.status).toBe('completed');
    expect(tunnelDoc.endpointReprovision.state).toBe('completed');
    expect(tunnelDoc.pendingTunnelModification).toBe(false);
    expect(tunnelDoc.advancedOptions.usePrivateEndpoints).toBe(true);
  });

  test('broker awaits dispatcher.error and scrubs PSK secrets before Kue marks job failed',
    async () => {
      const startRes = await tunnelEndpointReprovision.startReprovision({
        tunnelId: tunnelId.toString(),
        orgList: [orgId.toString()],
        usePrivateEndpoints: true,
        target: {
          num: 4,
          deviceA: devAId.toString(),
          deviceB: devBId.toString(),
          interfaceA: ifcAId.toString(),
          interfaceB: ifcBId.toString()
        },
        user: { username: 'ops-admin' }
      });
      const [jobAId] = startRes.body.ids;
      const jobA = mockFakeRedisJobs.get(jobAId);

      mockSendMsg.mockImplementation(() => (_prev, cb) => {
        cb(new Error('Agent rejected config'));
      });

      const origFindOneAndUpdate = Tunnels.findOneAndUpdate.getMockImplementation();
      let delayedErrOnce = false;
      Tunnels.findOneAndUpdate.mockImplementation((filter, update, options) => {
        if (!delayedErrOnce && update.$set?.['endpointReprovision.deviceA.status'] === 'failed') {
          delayedErrOnce = true;
          return {
            populate: jest.fn().mockReturnThis(),
            then: (res, rej) => new Promise((resolve) => setTimeout(resolve, 40)).then(() => {
              eventTimeline.push(`db:error:${jobAId}`);
              return origFindOneAndUpdate(filter, update, options);
            }).then(res, rej)
          };
        }
        return origFindOneAndUpdate(filter, update, options);
      });

      await runRealWorkerOnJob(jobA);

      const dbErrIdx = eventTimeline.indexOf(`db:error:${jobAId}`);
      const kueFailIdx = eventTimeline.indexOf(`kue:failed:${jobAId}`);
      expect(dbErrIdx).toBeGreaterThanOrEqual(0);
      expect(kueFailIdx).toBeGreaterThan(dbErrIdx);
      expect(tunnelDoc.endpointReprovision.state).toBe('failed');
      expect(tunnelDoc.endpointReprovision.deviceA.status).toBe('failed');
      const serialized = JSON.stringify(mockFakeRedisJobs.get(jobAId).data);
      for (const keyVal of Object.values(CANARY_KEYS)) {
        expect(serialized).not.toContain(keyVal);
      }
    });
});
