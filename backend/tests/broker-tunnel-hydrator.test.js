/** @jest-environment node */
'use strict';

// Load the maintained ESM library through Node rather than Jest 29's CJS loader
// (aligned with tools/test-models-setup.cjs).
jest.mock(
  'cidr-tools',
  () => process.getBuiltinModule('module').createRequire(__filename)('cidr-tools')
);

// Keep offline: prevent models/tunnels, models/devices, models/deviceDispatchOutbox
// from opening live MongoDB connections via mongoConns().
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

const CANARY_PSKS = {
  key1: 'aa11bb22cc33dd44ee55ff6677889900',
  key2: '11223344556677889900aabbccddeeff',
  key3: 'ffeeddccbbaa00998877665544332211',
  key4: '00998877665544332211ffeeddccbbaa'
};

const CANARY_PEER_PSK = 'deadbeefcafebabe0123456789abcdef';

const mockFakeRedisJobs = new Map();
const mockProcessors = {};
let nextKueJobId = 1;
let mockFenceEnabled = true;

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
        data: job.data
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
    if (key === 'brokerOutboxRelayEnabled') return false;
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

jest.mock('../logging/logging', () => () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}));

const mockDeviceSendMessage = jest.fn();
jest.mock('../websocket/Connections', () => () => ({
  deviceSendMessage: mockDeviceSendMessage,
  isConnected: jest.fn(() => true),
  isSocketAlive: jest.fn(() => true),
  getDeviceInfo: jest.fn(() => ({ socket: {}, deviceObj: { _id: 'devA' } })),
  deviceDisconnect: jest.fn()
}));

const mockUpdateSyncStatus = jest.fn(async () => {});
const mockUpdateSyncStatusBasedOnJobResult = jest.fn(async () => {});
jest.mock('../deviceLogic/sync', () => ({
  updateSyncStatus: mockUpdateSyncStatus,
  updateSyncStatusBasedOnJobResult: mockUpdateSyncStatusBasedOnJobResult
}));

const mockDispatcherComplete = jest.fn(async () => {});
const mockDispatcherError = jest.fn(async () => {});
jest.mock('../deviceLogic/dispatcher', () => ({
  complete: mockDispatcherComplete,
  error: mockDispatcherError
}));

const mongoose = require('mongoose');
const broker = require('../broker/broker');
const deviceQueues = require('../utils/deviceQueue')('testq', 'redis://127.0.0.1:6379');
const TunnelsModel = require('../models/tunnels');
const OrganizationsModel = require('../models/organizations');
const DevicesModel = require('../models/devices').devices;
const {
  createDurableIntent,
  enqueueFromOutbox
} = require('../broker/dispatchOutbox');
const preDispatchFence = require('../broker/preDispatchFence');
const {
  TunnelHydrationError,
  createTunnelOperationHydrator,
  hydrateTunnelOperation
} = require('../broker/tunnelOperationHydrator');

function createInMemoryOutboxStore () {
  const docs = [];

  const toComparable = (v) => {
    if (v instanceof Date) return v.getTime();
    if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) return Date.parse(v);
    return v;
  };

  const matches = (doc, filter = {}) => {
    for (const [k, cond] of Object.entries(filter)) {
      if (k === '$and') {
        if (!Array.isArray(cond) || !cond.every((sub) => matches(doc, sub))) return false;
        continue;
      }
      if (k === '$or') {
        if (!Array.isArray(cond) || !cond.some((sub) => matches(doc, sub))) return false;
        continue;
      }
      const actual = doc[k];
      if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
        if ('$exists' in cond && (actual !== undefined) !== cond.$exists) return false;
        if ('$in' in cond && !cond.$in.includes(actual)) return false;
        if ('$gt' in cond && (actual == null || !(toComparable(actual) > toComparable(cond.$gt)))) {
          return false;
        }
        if (
          '$gte' in cond &&
          (actual == null || !(toComparable(actual) >= toComparable(cond.$gte)))
        ) {
          return false;
        }
        if ('$lt' in cond && (actual == null || !(toComparable(actual) < toComparable(cond.$lt)))) {
          return false;
        }
        if (
          '$lte' in cond &&
          (actual == null || !(toComparable(actual) <= toComparable(cond.$lte)))
        ) {
          return false;
        }
        if ('$ne' in cond && actual === cond.$ne) return false;
      } else if (cond === null) {
        if (actual !== null && actual !== undefined) return false;
      } else if (actual !== cond) {
        return false;
      }
    }
    return true;
  };

  const applyUpdate = (doc, update = {}) => {
    if (update.$set) {
      for (const [k, v] of Object.entries(update.$set)) {
        doc[k] = v;
      }
    }
    if (update.$inc) {
      for (const [k, v] of Object.entries(update.$inc)) {
        doc[k] = (doc[k] || 0) + v;
      }
    }
  };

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
      const stored = {
        _id: new mongoose.Types.ObjectId().toString(),
        status: 'pending_enqueue',
        kueJobId: null,
        enqueueAttempts: 0,
        lastEnqueueError: '',
        dispatchToken: null,
        dispatchLeaseExpiresAt: null,
        dispatchedAt: null,
        completedAt: null,
        completedTaskCount: 0,
        totalTaskCount: 0,
        requiresSyncBarrier: false,
        syncBarrierClearedAt: null,
        lastError: '',
        createdAt: new Date(),
        updatedAt: new Date(),
        ...JSON.parse(JSON.stringify(doc))
      };
      docs.push(stored);
      return JSON.parse(JSON.stringify(stored));
    },
    async findOne (filter) {
      const found = docs.find((d) => matches(d, filter));
      return found ? JSON.parse(JSON.stringify(found)) : null;
    },
    async findOneAndUpdate (filter, update) {
      const found = docs.find((d) => matches(d, filter));
      if (!found) return null;
      applyUpdate(found, update);
      return JSON.parse(JSON.stringify(found));
    },
    async updateOne (filter, update) {
      const found = docs.find((d) => matches(d, filter));
      if (!found) return { matchedCount: 0, modifiedCount: 0 };
      applyUpdate(found, update);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async updateMany (filter, update) {
      let count = 0;
      for (const d of docs) {
        if (matches(d, filter)) {
          applyUpdate(d, update);
          count++;
        }
      }
      return { matchedCount: count, modifiedCount: count };
    }
  };
}

function makeChainableQuery (resolver) {
  const query = {
    populate: jest.fn(() => query),
    then: (resolve, reject) => Promise.resolve().then(resolver).then(resolve, reject),
    catch: (reject) => Promise.resolve().then(resolver).catch(reject)
  };
  return query;
}

function runWorkerJob (job) {
  const proc = mockProcessors[job.type];
  if (!proc) throw new Error(`No processor registered for ${job.type}`);
  return new Promise((resolve) => {
    const ctx = { pause: jest.fn((_ms, cb) => cb && cb()), resume: jest.fn() };
    proc(job, ctx, (err, result) => {
      if (err) return resolve({ state: 'failed', err });
      return resolve({ state: 'complete', result });
    });
  });
}

function assertNoSecretsInSerialized (value) {
  const serialized = JSON.stringify(value);
  for (const keyVal of Object.values(CANARY_PSKS)) {
    expect(serialized).not.toContain(keyVal);
  }
  expect(serialized).not.toContain(CANARY_PEER_PSK);
  expect(serialized).not.toContain('crypto-key');
  expect(serialized).not.toContain('integr-key');
  expect(serialized).not.toContain('tunnelKeys');
  expect(serialized).not.toContain('preshared-key');
  expect(serialized).not.toContain('local-sa');
  expect(serialized).not.toContain('remote-sa');
}

function buildAuthoritativeTunnelDoc (overrides = {}) {
  const orgId = overrides.orgId || '507f1f77bcf86cd799439001';
  const tunnelId = overrides.tunnelId || '507f1f77bcf86cd799439301';
  const deviceAId = '507f1f77bcf86cd799439101';
  const deviceBId = '507f1f77bcf86cd799439102';
  const ifcAId = '507f1f77bcf86cd799439201';
  const ifcBId = '507f1f77bcf86cd799439202';
  const machineA = overrides.machineA || '11111111-2222-3333-4444-555555555555';
  const machineB = overrides.machineB || 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  const base = {
    _id: new mongoose.Types.ObjectId(tunnelId),
    org: {
      _id: new mongoose.Types.ObjectId(orgId),
      tunnelRange: '10.100.0.0/16',
      vxlanPort: 4789
    },
    num: 7,
    isActive: true,
    isPending: false,
    lifecycleGeneration: 2,
    dispatchRevision: 1,
    encryptionMethod: 'psk',
    tunnelKeys: { ...CANARY_PSKS },
    peer: null,
    pathlabel: null,
    deviceA: {
      _id: new mongoose.Types.ObjectId(deviceAId),
      machineId: machineA,
      name: 'edge-a',
      hostname: 'edge-a',
      versions: { agent: '6.3.0', router: '6.3.0' },
      IKEv2: { certificate: 'CERT-A' },
      bgp: { enable: false, localASN: 65001 },
      staticroutes: [],
      interfaces: [{
        _id: new mongoose.Types.ObjectId(ifcAId),
        name: 'eth0',
        devId: 'pci:0000:00:03.0',
        type: 'WAN',
        isAssigned: true,
        mtu: 1500,
        IPv4: '192.168.50.10',
        IPv4Mask: '24',
        gateway: '192.168.50.1',
        PublicIP: '198.51.100.10',
        PublicPort: 4789,
        bandwidthMbps: { tx: 100, rx: 100 }
      }]
    },
    interfaceA: new mongoose.Types.ObjectId(ifcAId),
    deviceB: {
      _id: new mongoose.Types.ObjectId(deviceBId),
      machineId: machineB,
      name: 'edge-b',
      hostname: 'edge-b',
      versions: { agent: '6.3.0', router: '6.3.0' },
      IKEv2: { certificate: 'CERT-B' },
      bgp: { enable: false, localASN: 65002 },
      staticroutes: [],
      interfaces: [{
        _id: new mongoose.Types.ObjectId(ifcBId),
        name: 'eth0',
        devId: 'pci:0000:00:04.0',
        type: 'WAN',
        isAssigned: true,
        mtu: 1500,
        IPv4: '192.168.50.20',
        IPv4Mask: '24',
        gateway: '192.168.50.1',
        PublicIP: '203.0.113.20',
        PublicPort: 4789,
        bandwidthMbps: { tx: 100, rx: 100 }
      }]
    },
    interfaceB: new mongoose.Types.ObjectId(ifcBId),
    advancedOptions: {
      mtu: '1400',
      mssClamp: 'yes',
      ospfCost: '100',
      ospfArea: '',
      routing: 'ospf',
      usePrivateEndpoints: false
    },
    endpointReprovision: {
      operationId: 'op-reprov-1',
      tunnelGeneration: 2,
      revision: 1,
      action: 'reprovision',
      state: 'queued',
      previousUsePrivateEndpoints: false,
      targetUsePrivateEndpoints: true,
      deviceA: {
        machineId: machineA,
        status: 'queued',
        jobId: null,
        error: '',
        outcomeReceipt: null
      },
      deviceB: {
        machineId: machineB,
        status: 'queued',
        jobId: null,
        error: '',
        outcomeReceipt: null
      }
    }
  };

  return { ...base, ...overrides };
}

describe('Phase 3: Production tunnel operation hydrator (broker memory-only)', () => {
  const orgId = '507f1f77bcf86cd799439001';
  const tunnelId = '507f1f77bcf86cd799439301';
  const machineA = '11111111-2222-3333-4444-555555555555';
  const machineB = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  let outboxStore;
  let tunnelStore;
  let findOneSpy;
  let findOneAndUpdateSpy;
  let orgFindOneSpy;
  let devicesAggregateSpy;

  beforeEach(async () => {
    mockFakeRedisJobs.clear();
    nextKueJobId = 1;
    mockFenceEnabled = true;
    mockDeviceSendMessage.mockReset();
    mockUpdateSyncStatus.mockClear();
    mockUpdateSyncStatusBasedOnJobResult.mockClear();
    mockDispatcherComplete.mockClear();
    mockDispatcherError.mockClear();

    outboxStore = createInMemoryOutboxStore();
    tunnelStore = new Map([
      [tunnelId, buildAuthoritativeTunnelDoc({ orgId, tunnelId, machineA, machineB })]
    ]);

    findOneSpy = jest.spyOn(TunnelsModel, 'findOne').mockImplementation((filter) => {
      return makeChainableQuery(() => {
        const idStr = filter && filter._id ? String(filter._id) : null;
        const orgFilter = filter && filter.org ? String(filter.org) : null;
        const doc = idStr ? tunnelStore.get(idStr) : null;
        if (!doc) return null;
        const docOrg = doc.org && doc.org._id ? String(doc.org._id) : String(doc.org);
        if (orgFilter && docOrg !== orgFilter) return null;
        return doc;
      });
    });

    // Guard against silent PSK regeneration inside prepareTunnelAddJob while permitting
    // post-outbox-CAS endpointReprovision completion/failure status updates (never tunnelKeys).
    findOneAndUpdateSpy = jest.spyOn(TunnelsModel, 'findOneAndUpdate').mockImplementation(
      (filter, update) => {
        const serialized = JSON.stringify(update || {});
        if (serialized.includes('tunnelKeys')) {
          throw new Error('Hydrator must NEVER mutate Tunnels or regenerate PSK keys');
        }
        const idStr = filter && filter._id ? String(filter._id) : null;
        const doc = idStr ? tunnelStore.get(idStr) : null;
        if (!doc) return null;
        const clone = {
          ...doc,
          endpointReprovision: doc.endpointReprovision
            ? JSON.parse(JSON.stringify(doc.endpointReprovision))
            : null
        };
        if (update && update.$set) {
          for (const [k, v] of Object.entries(update.$set)) {
            const parts = k.split('.');
            let cur = clone;
            for (let i = 0; i < parts.length - 1; i++) {
              if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
              cur = cur[parts[i]];
            }
            cur[parts[parts.length - 1]] = v;
          }
        }
        return clone;
      }
    );

    orgFindOneSpy = jest.spyOn(OrganizationsModel, 'findOne').mockImplementation(() => ({
      lean: jest.fn(async () => ({
        _id: new mongoose.Types.ObjectId(orgId),
        tunnelRange: '10.100.0.0/16',
        vxlanPort: 4789
      }))
    }));

    devicesAggregateSpy = jest.spyOn(DevicesModel, 'aggregate').mockImplementation(() => ({
      allowDiskUse: jest.fn(async () => [])
    }));

    // Configure ONLY outboxStore — NO custom hydrators! Production 'tunnel' hydrator
    // MUST be wired automatically by preDispatchFence.
    preDispatchFence.configureRuntime({ outboxStore });

    await broker.deviceConnectionOpened(machineA);
    await broker.deviceConnectionOpened(machineB);
  });

  afterEach(() => {
    preDispatchFence.resetRuntime();
    jest.restoreAllMocks();
  });

  test('materializes PSK reprovision tasks in broker memory only; zero secrets/tasks in Redis/Kue',
    async () => {
      mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'applied' });

      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId: machineA,
        side: 'deviceA',
        opId: 'op-reprov-1',
        revision: 1,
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

      const kueJob = await enqueueFromOutbox({
        store: outboxStore,
        queue: deviceQueues,
        opId: 'op-reprov-1',
        machineId: machineA,
        org: orgId,
        username: 'admin'
      });

      // Before dispatch: Redis/Kue payload is strictly metadata-only (no tasks, no PSKs)
      const storedBefore = mockFakeRedisJobs.get(String(kueJob.id));
      expect(storedBefore).toBeDefined();
      expect(storedBefore.data.message.tasks).toBeUndefined();
      expect(storedBefore.data.message.fence).toEqual({
        version: 1,
        opId: 'op-reprov-1',
        revision: 1,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId: machineA,
        side: 'deviceA',
        action: 'reprovision'
      });
      assertNoSecretsInSerialized(storedBefore);
      assertNoSecretsInSerialized(kueJob.data);
      assertNoSecretsInSerialized(outboxStore._docs);

      kueJob.set.mockClear();
      kueJob.save.mockClear();

      // Dispatch through real broker.js -> preDispatchFence -> default tunnel hydrator
      let findOneCountAtSend = null;
      let findOneAndUpdateCountAtSend = null;
      mockDeviceSendMessage.mockImplementationOnce(async () => {
        findOneCountAtSend = findOneSpy.mock.calls.length;
        findOneAndUpdateCountAtSend = findOneAndUpdateSpy.mock.calls.length;
        return { ok: 1, message: 'applied' };
      });
      const res = await runWorkerJob(kueJob);
      expect(res.state).toBe('complete');
      // 3 authoritative reads before send: initial load, after-builder revalidation,
      // and pre-send socket fence; plus 1 post-outbox Step A completion reducer read.
      expect(findOneCountAtSend).toBe(3);
      expect(findOneSpy).toHaveBeenCalledTimes(4);
      // Hydrator NEVER mutates Tunnels before/during send; post-outbox completion reducer
      // atomically records side status + immutable outcomeReceipt without touching tunnelKeys.
      expect(findOneAndUpdateCountAtSend).toBe(0);
      expect(findOneAndUpdateSpy).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(findOneAndUpdateSpy.mock.calls[0][1])).not.toContain('tunnelKeys');
      expect(findOneAndUpdateSpy.mock.calls[0][1].$set['endpointReprovision.deviceA.status'])
        .toBe('completed');
      expect(
        findOneAndUpdateSpy.mock.calls[0][1].$set['endpointReprovision.deviceA.outcomeReceipt']
      ).toMatchObject({
        operationId: 'op-reprov-1',
        dispatchRevision: 1,
        lifecycleGeneration: 2,
        side: 'deviceA',
        outcome: 'completed'
      });

      // Device received aggregated [remove-tunnel, add-tunnel] with exact authoritative PSKs
      // and private endpoint destination (192.168.50.20)
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
      const sentMsg = mockDeviceSendMessage.mock.calls[0][2];
      expect(sentMsg.entity).toBe('agent');
      expect(sentMsg.message).toBe('aggregated');
      expect(sentMsg.params.requests).toHaveLength(2);
      expect(sentMsg.params.requests[0]).toEqual({
        entity: 'agent',
        message: 'remove-tunnel',
        params: { 'tunnel-id': 7 }
      });
      const addTask = sentMsg.params.requests[1];
      expect(addTask.message).toBe('add-tunnel');
      expect(addTask.params.dst).toBe('192.168.50.20');
      expect(addTask.params.ipsec['local-sa']['crypto-key']).toBe(CANARY_PSKS.key1);
      expect(addTask.params.ipsec['local-sa']['integr-key']).toBe(CANARY_PSKS.key2);
      expect(addTask.params.ipsec['remote-sa']['crypto-key']).toBe(CANARY_PSKS.key3);
      expect(addTask.params.ipsec['remote-sa']['integr-key']).toBe(CANARY_PSKS.key4);

      // After dispatch: Kue job & Redis store were NEVER written with tasks or secrets
      expect(kueJob.set).not.toHaveBeenCalled();
      expect(kueJob.save).not.toHaveBeenCalled();
      expect(kueJob.data.message.tasks).toBeUndefined();
      assertNoSecretsInSerialized(kueJob.data);
      assertNoSecretsInSerialized(mockFakeRedisJobs.get(String(kueJob.id)));
      assertNoSecretsInSerialized(outboxStore._docs);

      const finalDoc = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
      expect(finalDoc.status).toBe('completed');
      expect(finalDoc.completedTaskCount).toBe(1);
      expect(finalDoc.totalTaskCount).toBe(1);
    });

  test('materializes deviceB PSK rollback tasks with swapped local/remote SAs and public endpoint',
    async () => {
      mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'rolled-back' });

      const rollbackDoc = buildAuthoritativeTunnelDoc({
        orgId,
        tunnelId,
        machineA,
        machineB,
        endpointReprovision: {
          operationId: 'op-rollback-1',
          tunnelGeneration: 2,
          revision: 1,
          action: 'rollback',
          state: 'rollback_queued',
          previousUsePrivateEndpoints: false,
          targetUsePrivateEndpoints: false,
          deviceA: {
            machineId: machineA,
            status: 'queued',
            jobId: null,
            error: '',
            outcomeReceipt: null
          },
          deviceB: {
            machineId: machineB,
            status: 'queued',
            jobId: null,
            error: '',
            outcomeReceipt: null
          }
        }
      });
      tunnelStore.set(tunnelId, rollbackDoc);

      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId: machineB,
        side: 'deviceB',
        opId: 'op-rollback-1',
        revision: 1,
        action: 'rollback',
        intent: {
          targetUsePrivateEndpoints: false,
          lifecycleGeneration: 2,
          tunnelNum: 7,
          encryptionMethod: 'psk',
          trigger: 'rollback'
        }
      });

      const kueJob = await enqueueFromOutbox({
        store: outboxStore,
        queue: deviceQueues,
        opId: 'op-rollback-1',
        machineId: machineB,
        org: orgId,
        username: 'admin'
      });

      const res = await runWorkerJob(kueJob);
      expect(res.state).toBe('complete');
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

      const sentMsg = mockDeviceSendMessage.mock.calls[0][2];
      const addTask = sentMsg.params.requests[1];
      expect(addTask.message).toBe('add-tunnel');
      // deviceB public destination = deviceA.PublicIP (198.51.100.10)
      expect(addTask.params.dst).toBe('198.51.100.10');
      // agent v6.3.0 >= 4: deviceB local-sa uses key3/key4, remote-sa uses key1/key2
      expect(addTask.params.ipsec['local-sa']['crypto-key']).toBe(CANARY_PSKS.key3);
      expect(addTask.params.ipsec['local-sa']['integr-key']).toBe(CANARY_PSKS.key4);
      expect(addTask.params.ipsec['remote-sa']['crypto-key']).toBe(CANARY_PSKS.key1);
      expect(addTask.params.ipsec['remote-sa']['integr-key']).toBe(CANARY_PSKS.key2);

      assertNoSecretsInSerialized(kueJob.data);
      assertNoSecretsInSerialized(mockFakeRedisJobs.get(String(kueJob.id)));
      assertNoSecretsInSerialized(outboxStore._docs);
    });

  test('materializes peer IKEv2 add-tunnel task with peer PSK in memory only', async () => {
    mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'added' });

    const peerDoc = buildAuthoritativeTunnelDoc({
      orgId,
      tunnelId,
      machineA,
      encryptionMethod: 'ikev2',
      tunnelKeys: null,
      deviceB: null,
      interfaceB: null,
      endpointReprovision: null,
      peer: {
        _id: new mongoose.Types.ObjectId('507f1f77bcf86cd799439401'),
        name: 'hq-peer',
        remoteIP: '198.51.100.250',
        psk: CANARY_PEER_PSK,
        localId: 'Automatic',
        idType: 'ip4-addr',
        remoteIdType: 'ip4-addr',
        remoteId: '198.51.100.250',
        sessionLifeTime: '3600',
        ikeLifeTime: '28800',
        pfs: true,
        ikeCryptoAlg: 'aes-cbc',
        ikeIntegAlg: 'hmac-sha2-256-128',
        ikeDhGroup: 'modp-2048',
        ikeKeySize: '256',
        espCryptoAlg: 'aes-cbc',
        espIntegAlg: 'hmac-sha2-256-128',
        espKeySize: '256',
        localProtocol: 'any',
        localPortRangeStart: 0,
        localPortRangeEnd: 65535,
        localIpRangeStart: '0.0.0.0',
        localIpRangeEnd: '255.255.255.255',
        remoteProtocol: 'any',
        remotePortRangeStart: 0,
        remotePortRangeEnd: 65535,
        remoteIpRangeStart: '0.0.0.0',
        remoteIpRangeEnd: '255.255.255.255',
        urls: [],
        ips: []
      }
    });
    tunnelStore.set(tunnelId, peerDoc);

    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId: machineA,
      side: 'deviceA',
      opId: 'op-peer-add-1',
      revision: 1,
      action: 'add',
      intent: {
        lifecycleGeneration: 2,
        tunnelNum: 7,
        encryptionMethod: 'ikev2',
        trigger: 'api'
      }
    });

    const kueJob = await enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-peer-add-1',
      machineId: machineA,
      org: orgId,
      username: 'admin'
    });

    const res = await runWorkerJob(kueJob);
    expect(res.state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

    const sentMsg = mockDeviceSendMessage.mock.calls[0][2];
    expect(sentMsg.message).toBe('add-tunnel');
    expect(sentMsg.params.ikev2.psk).toBe(CANARY_PEER_PSK);

    assertNoSecretsInSerialized(kueJob.data);
    assertNoSecretsInSerialized(mockFakeRedisJobs.get(String(kueJob.id)));
    assertNoSecretsInSerialized(outboxStore._docs);
  });

  test('materializes remove-tunnel task in memory only without persisting tasks in Kue',
    async () => {
      mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'removed' });

      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId: machineA,
        side: 'deviceA',
        opId: 'op-remove-1',
        revision: 1,
        action: 'remove',
        intent: {
          lifecycleGeneration: 2,
          tunnelNum: 7,
          trigger: 'api'
        }
      });

      const kueJob = await enqueueFromOutbox({
        store: outboxStore,
        queue: deviceQueues,
        opId: 'op-remove-1',
        machineId: machineA,
        org: orgId,
        username: 'admin'
      });

      const res = await runWorkerJob(kueJob);
      expect(res.state).toBe('complete');
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
      expect(mockDeviceSendMessage.mock.calls[0][2]).toEqual({
        entity: 'agent',
        message: 'remove-tunnel',
        params: { 'tunnel-id': 7 }
      });
      expect(kueJob.data.message.tasks).toBeUndefined();
      assertNoSecretsInSerialized(kueJob.data);
      assertNoSecretsInSerialized(mockFakeRedisJobs.get(String(kueJob.id)));
    });

  describe('superseded revision & stale operation fencing', () => {
    test('higher outbox revision before claim skips hydrator and never sends', async () => {
      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId: machineA,
        side: 'deviceA',
        opId: 'op-reprov-1',
        revision: 1,
        action: 'reprovision',
        intent: { lifecycleGeneration: 2 }
      });
      const staleJob = await enqueueFromOutbox({
        store: outboxStore,
        queue: deviceQueues,
        opId: 'op-reprov-1',
        machineId: machineA,
        org: orgId,
        username: 'admin'
      });

      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId: machineA,
        side: 'deviceA',
        opId: 'op-reprov-2',
        revision: 2,
        action: 'rollback'
      });

      const res = await runWorkerJob(staleJob);
      expect(res.state).toBe('complete');
      expect(findOneSpy).not.toHaveBeenCalled();
      expect(mockDeviceSendMessage).not.toHaveBeenCalled();

      const rev1 = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
      expect(rev1.status).toBe('superseded');
    });

    test('higher outbox revision landing during async tunnel DB load aborts as stale_rejected',
      async () => {
        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-reprov-1',
          revision: 1,
          action: 'reprovision',
          intent: { lifecycleGeneration: 2 }
        });
        const job1 = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: 'op-reprov-1',
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        let injected = false;
        findOneSpy.mockImplementation((filter) => makeChainableQuery(async () => {
          if (!injected) {
            injected = true;
            await outboxStore.create({
              opId: 'op-reprov-2',
              org: orgId,
              entityType: 'tunnel',
              entityId: tunnelId,
              machineId: machineA,
              side: 'deviceA',
              revision: 2,
              action: 'rollback',
              status: 'pending_enqueue',
              intent: {}
            });
          }
          const idStr = filter && filter._id ? String(filter._id) : null;
          return idStr ? tunnelStore.get(idStr) : null;
        }));

        const res = await runWorkerJob(job1);
        expect(res.state).toBe('complete');
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();

        const rev1 = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
        expect(rev1.status).toBe('stale_rejected');
        expect(rev1.dispatchToken).toBeNull();
        expect(rev1.requiresSyncBarrier).toBe(false);
        assertNoSecretsInSerialized(mockFakeRedisJobs.get(String(job1.id)));
      });

    test('superseded tunnel.endpointReprovision.operationId aborts as stale_rejected without send',
      async () => {
        const doc = buildAuthoritativeTunnelDoc({ orgId, tunnelId, machineA, machineB });
        doc.endpointReprovision.operationId = 'op-newer-on-tunnel';
        tunnelStore.set(tunnelId, doc);

        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-reprov-1',
          revision: 1,
          action: 'reprovision',
          intent: { lifecycleGeneration: 2 }
        });
        const job = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: 'op-reprov-1',
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        const res = await runWorkerJob(job);
        expect(res.state).toBe('complete');
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();

        const record = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
        expect(record.status).toBe('stale_rejected');
        expect(record.dispatchToken).toBeNull();
        expect(record.requiresSyncBarrier).toBe(false);
      });

    test('stale lifecycleGeneration on tunnel aborts as stale_rejected without send', async () => {
      const doc = buildAuthoritativeTunnelDoc({
        orgId,
        tunnelId,
        machineA,
        machineB,
        lifecycleGeneration: 5
      });
      doc.endpointReprovision.tunnelGeneration = 5;
      tunnelStore.set(tunnelId, doc);

      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId: machineA,
        side: 'deviceA',
        opId: 'op-reprov-1',
        revision: 1,
        action: 'reprovision',
        intent: { lifecycleGeneration: 2 }
      });
      const job = await enqueueFromOutbox({
        store: outboxStore,
        queue: deviceQueues,
        opId: 'op-reprov-1',
        machineId: machineA,
        org: orgId,
        username: 'admin'
      });

      const res = await runWorkerJob(job);
      expect(res.state).toBe('complete');
      expect(mockDeviceSendMessage).not.toHaveBeenCalled();

      const record = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
      expect(record.status).toBe('stale_rejected');
      expect(record.dispatchToken).toBeNull();
    });

    test('already-terminal endpointReprovision state aborts as stale_rejected without send',
      async () => {
        const doc = buildAuthoritativeTunnelDoc({ orgId, tunnelId, machineA, machineB });
        doc.endpointReprovision.state = 'completed';
        tunnelStore.set(tunnelId, doc);

        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-reprov-1',
          revision: 1,
          action: 'reprovision',
          intent: { lifecycleGeneration: 2 }
        });
        const job = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: 'op-reprov-1',
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        const res = await runWorkerJob(job);
        expect(res.state).toBe('complete');
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();

        const record = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
        expect(record.status).toBe('stale_rejected');
        expect(record.dispatchToken).toBeNull();
      });

    test('direct hydrator call rejects superseded outbox revision with SUPERSEDED_REVISION',
      async () => {
        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-reprov-1',
          revision: 1,
          action: 'reprovision',
          intent: { lifecycleGeneration: 2 }
        });
        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-reprov-2',
          revision: 2,
          action: 'rollback'
        });

        const record = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
        const fence = {
          version: 1,
          opId: 'op-reprov-1',
          revision: 1,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          action: 'reprovision'
        };

        await expect(
          hydrateTunnelOperation(record, fence, { outboxStore })
        ).rejects.toMatchObject({
          name: 'TunnelHydrationError',
          code: 'SUPERSEDED_REVISION',
          staleRevision: true
        });
        expect(findOneSpy).not.toHaveBeenCalled();
      });
  });

  describe('missing entity & entity mismatch validation', () => {
    test('missing tunnel document fails closed without sending or raising sync barrier',
      async () => {
        tunnelStore.clear();

        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-reprov-1',
          revision: 1,
          action: 'reprovision',
          intent: { lifecycleGeneration: 2 }
        });
        const job = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: 'op-reprov-1',
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        const res = await runWorkerJob(job);
        expect(res.state).toBe('failed');
        expect(String(res.err)).not.toContain(CANARY_PSKS.key1);
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();

        const record = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
        expect(record.status).toBe('failed');
        expect(record.requiresSyncBarrier).toBe(false);
        expect(record.dispatchToken).toBeNull();
        expect(record.lastError).toMatch(/not found/i);
      });

    test('inactive tunnel fails closed without sending', async () => {
      const doc = buildAuthoritativeTunnelDoc({ orgId, tunnelId, machineA, machineB });
      doc.isActive = false;
      tunnelStore.set(tunnelId, doc);

      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId: machineA,
        side: 'deviceA',
        opId: 'op-reprov-1',
        revision: 1,
        action: 'reprovision',
        intent: { lifecycleGeneration: 2 }
      });
      const job = await enqueueFromOutbox({
        store: outboxStore,
        queue: deviceQueues,
        opId: 'op-reprov-1',
        machineId: machineA,
        org: orgId,
        username: 'admin'
      });

      const res = await runWorkerJob(job);
      expect(res.state).toBe('failed');
      expect(mockDeviceSendMessage).not.toHaveBeenCalled();

      const record = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
      expect(record.status).toBe('failed');
      expect(record.requiresSyncBarrier).toBe(false);
    });

    test('org mismatch or machineId mismatch fails closed without sending', async () => {
      const wrongOrgDoc = buildAuthoritativeTunnelDoc({
        orgId: '507f1f77bcf86cd799439999',
        tunnelId,
        machineA,
        machineB
      });
      tunnelStore.set(tunnelId, wrongOrgDoc);

      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId: machineA,
        side: 'deviceA',
        opId: 'op-reprov-1',
        revision: 1,
        action: 'reprovision',
        intent: { lifecycleGeneration: 2 }
      });
      const job1 = await enqueueFromOutbox({
        store: outboxStore,
        queue: deviceQueues,
        opId: 'op-reprov-1',
        machineId: machineA,
        org: orgId,
        username: 'admin'
      });

      const res1 = await runWorkerJob(job1);
      expect(res1.state).toBe('failed');
      expect(mockDeviceSendMessage).not.toHaveBeenCalled();

      // Now restore org, but set wrong machineId on deviceA
      const wrongMachineDoc = buildAuthoritativeTunnelDoc({
        orgId,
        tunnelId,
        machineA: '99999999-2222-3333-4444-555555555555',
        machineB
      });
      wrongMachineDoc.endpointReprovision.operationId = 'op-reprov-2';
      tunnelStore.set(tunnelId, wrongMachineDoc);

      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId: machineA,
        side: 'deviceA',
        opId: 'op-reprov-2',
        revision: 2,
        action: 'reprovision',
        intent: { lifecycleGeneration: 2 }
      });
      const job2 = await enqueueFromOutbox({
        store: outboxStore,
        queue: deviceQueues,
        opId: 'op-reprov-2',
        machineId: machineA,
        org: orgId,
        username: 'admin'
      });

      const res2 = await runWorkerJob(job2);
      expect(res2.state).toBe('failed');
      expect(mockDeviceSendMessage).not.toHaveBeenCalled();
    });

    test('missing WAN interface on tunnel device fails closed without sending', async () => {
      const doc = buildAuthoritativeTunnelDoc({ orgId, tunnelId, machineA, machineB });
      doc.deviceB.interfaces = [];
      tunnelStore.set(tunnelId, doc);

      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId: machineA,
        side: 'deviceA',
        opId: 'op-reprov-1',
        revision: 1,
        action: 'reprovision',
        intent: { lifecycleGeneration: 2 }
      });
      const job = await enqueueFromOutbox({
        store: outboxStore,
        queue: deviceQueues,
        opId: 'op-reprov-1',
        machineId: machineA,
        org: orgId,
        username: 'admin'
      });

      const res = await runWorkerJob(job);
      expect(res.state).toBe('failed');
      expect(mockDeviceSendMessage).not.toHaveBeenCalled();
    });
  });

  describe('hydration failure safety & zero secret leakage', () => {
    test('missing stored PSK keys fails closed and NEVER calls findOneAndUpdate to regenerate',
      async () => {
        const doc = buildAuthoritativeTunnelDoc({ orgId, tunnelId, machineA, machineB });
        doc.tunnelKeys = null;
        tunnelStore.set(tunnelId, doc);

        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-reprov-1',
          revision: 1,
          action: 'reprovision',
          intent: { lifecycleGeneration: 2 }
        });
        const job = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: 'op-reprov-1',
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        const res = await runWorkerJob(job);
        expect(res.state).toBe('failed');
        // Never regenerates tunnelKeys; single-document CAS reducer projects side status,
        // immutable outcomeReceipt, and aggregate failed state in ONE atomic findOneAndUpdate.
        for (const call of findOneAndUpdateSpy.mock.calls) {
          expect(JSON.stringify(call[1])).not.toContain('tunnelKeys');
        }
        expect(findOneAndUpdateSpy).toHaveBeenCalledTimes(1);
        expect(findOneAndUpdateSpy.mock.calls[0][1].$set['endpointReprovision.deviceA.status'])
          .toBe('failed');
        expect(findOneAndUpdateSpy.mock.calls[0][1].$set['endpointReprovision.state'])
          .toBe('failed');
        expect(
          findOneAndUpdateSpy.mock.calls[0][1].$set['endpointReprovision.deviceA.outcomeReceipt']
        ).toMatchObject({
          operationId: 'op-reprov-1',
          dispatchRevision: 1,
          lifecycleGeneration: 2,
          side: 'deviceA',
          outcome: 'failed'
        });
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();

        const record = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
        expect(record.status).toBe('failed');
        expect(record.requiresSyncBarrier).toBe(false);
        expect(record.lastError).toMatch(/PSK keys/i);
      });

    test('broken same-LAN private endpoint invariant fails closed without sending', async () => {
      const doc = buildAuthoritativeTunnelDoc({ orgId, tunnelId, machineA, machineB });
      // Put deviceB in a different subnet so same-LAN invariant fails
      doc.deviceB.interfaces[0].IPv4 = '10.20.30.40';
      doc.deviceB.interfaces[0].gateway = '10.20.30.1';
      tunnelStore.set(tunnelId, doc);

      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId: machineA,
        side: 'deviceA',
        opId: 'op-reprov-1',
        revision: 1,
        action: 'reprovision',
        intent: { lifecycleGeneration: 2 }
      });
      const job = await enqueueFromOutbox({
        store: outboxStore,
        queue: deviceQueues,
        opId: 'op-reprov-1',
        machineId: machineA,
        org: orgId,
        username: 'admin'
      });

      const res = await runWorkerJob(job);
      expect(res.state).toBe('failed');
      expect(mockDeviceSendMessage).not.toHaveBeenCalled();

      const record = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
      expect(record.status).toBe('failed');
      expect(record.requiresSyncBarrier).toBe(false);
    });

    test('MongoDB read failure marks failed without sync barrier and redacts any secret in error',
      async () => {
        findOneSpy.mockImplementation(() => makeChainableQuery(async () => {
          throw new Error(`Mongo read failed near secret ${CANARY_PSKS.key1}`);
        }));

        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-reprov-1',
          revision: 1,
          action: 'reprovision',
          intent: { lifecycleGeneration: 2 }
        });
        const job = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: 'op-reprov-1',
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        const res = await runWorkerJob(job);
        expect(res.state).toBe('failed');
        expect(String(res.err)).not.toContain(CANARY_PSKS.key1);
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();

        const record = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
        expect(record.status).toBe('failed');
        expect(record.requiresSyncBarrier).toBe(false);
        expect(record.lastError).not.toContain(CANARY_PSKS.key1);
        expect(record.lastError).toContain('[REDACTED]');
        assertNoSecretsInSerialized(outboxStore._docs);
        assertNoSecretsInSerialized(mockFakeRedisJobs.get(String(job.id)));
      });

    test('tampered/mismatched PSK keys from prepareTunnelAddJob fail closed', async () => {
      const hydrator = createTunnelOperationHydrator({
        tunnelsModel: {
          findOne: () => makeChainableQuery(() =>
            buildAuthoritativeTunnelDoc({ orgId, tunnelId, machineA, machineB })
          )
        },
        prepareTunnelRemoveJob: jest.fn(async () => [
          [{ entity: 'agent', message: 'remove-tunnel', params: { 'tunnel-id': 7 } }],
          [{ entity: 'agent', message: 'remove-tunnel', params: { 'tunnel-id': 7 } }]
        ]),
        prepareTunnelAddJob: jest.fn(async () => [
          [{
            entity: 'agent',
            message: 'add-tunnel',
            params: {
              ipsec: {
                'local-sa': { 'crypto-key': 'wrong', 'integr-key': CANARY_PSKS.key2 },
                'remote-sa': { 'crypto-key': CANARY_PSKS.key3, 'integr-key': CANARY_PSKS.key4 }
              }
            }
          }],
          [{ entity: 'agent', message: 'add-tunnel', params: {} }]
        ])
      });

      const record = {
        opId: 'op-reprov-1',
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId: machineA,
        side: 'deviceA',
        revision: 1,
        action: 'reprovision',
        intent: { lifecycleGeneration: 2 }
      };
      const fence = {
        version: 1,
        opId: 'op-reprov-1',
        revision: 1,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId: machineA,
        side: 'deviceA',
        action: 'reprovision'
      };

      await expect(hydrator(record, fence)).rejects.toThrow(TunnelHydrationError);
      await expect(hydrator(record, fence)).rejects.toMatchObject({
        code: 'PSK_INTEGRITY_MISMATCH',
        staleRevision: false
      });
    });

    test('unsupported action or invalid side fails closed', async () => {
      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId: machineA,
        side: 'single',
        opId: 'op-bad-side',
        revision: 1,
        action: 'reprovision'
      });
      const badSideJob = await enqueueFromOutbox({
        store: outboxStore,
        queue: deviceQueues,
        opId: 'op-bad-side',
        machineId: machineA,
        org: orgId,
        username: 'admin'
      });

      const resBadSide = await runWorkerJob(badSideJob);
      expect(resBadSide.state).toBe('failed');
      expect(mockDeviceSendMessage).not.toHaveBeenCalled();

      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId: machineA,
        side: 'deviceA',
        opId: 'op-bad-action',
        revision: 2,
        action: 'bogus_action'
      });
      const badActionJob = await enqueueFromOutbox({
        store: outboxStore,
        queue: deviceQueues,
        opId: 'op-bad-action',
        machineId: machineA,
        org: orgId,
        username: 'admin'
      });

      const resBadAction = await runWorkerJob(badActionJob);
      expect(resBadAction.state).toBe('failed');
      expect(mockDeviceSendMessage).not.toHaveBeenCalled();
    });
  });

  describe('post-builder & immediately-before-socket tunnel revalidation (Finding 1)', () => {
    test('after-builder operationId mutation without higher outbox rev aborts as stale_rejected',
      async () => {
        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-reprov-1',
          revision: 1,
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
        const job = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: 'op-reprov-1',
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        // Mutate tunnel.endpointReprovision.operationId DURING async prepareTunnelAddJob
        // (via DevicesModel.aggregate), WITHOUT inserting any higher outbox revision.
        devicesAggregateSpy.mockImplementationOnce(() => ({
          allowDiskUse: jest.fn(async () => {
            const mutated = buildAuthoritativeTunnelDoc({ orgId, tunnelId, machineA, machineB });
            mutated.endpointReprovision.operationId = 'op-reprov-superseding-no-outbox';
            tunnelStore.set(tunnelId, mutated);
            return [];
          })
        }));

        const res = await runWorkerJob(job);
        expect(res.state).toBe('complete');
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();

        const record = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
        expect(record.status).toBe('stale_rejected');
        expect(record.dispatchToken).toBeNull();
        expect(record.requiresSyncBarrier).toBe(false);
        expect(findOneSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      });

    test('after-builder reprovision state terminal vs failed mutation without higher outbox rev',
      async () => {
        // Case A: terminal state ('rolled_back') during builder -> stale_rejected
        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-reprov-1',
          revision: 1,
          action: 'reprovision',
          intent: {
            targetUsePrivateEndpoints: true,
            lifecycleGeneration: 2,
            tunnelNum: 7,
            encryptionMethod: 'psk'
          }
        });
        const jobTerminal = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: 'op-reprov-1',
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        devicesAggregateSpy.mockImplementationOnce(() => ({
          allowDiskUse: jest.fn(async () => {
            const mutated = buildAuthoritativeTunnelDoc({ orgId, tunnelId, machineA, machineB });
            mutated.endpointReprovision.state = 'rolled_back';
            tunnelStore.set(tunnelId, mutated);
            return [];
          })
        }));

        const resTerminal = await runWorkerJob(jobTerminal);
        expect(resTerminal.state).toBe('complete');
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();
        const recTerminal = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
        expect(recTerminal.status).toBe('stale_rejected');
        expect(recTerminal.requiresSyncBarrier).toBe(false);

        // Case B: non-dispatchable 'failed' state during builder -> fails closed as 'failed'
        const freshDoc = buildAuthoritativeTunnelDoc({ orgId, tunnelId, machineA, machineB });
        freshDoc.endpointReprovision.operationId = 'op-reprov-2';
        tunnelStore.set(tunnelId, freshDoc);

        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-reprov-2',
          revision: 2,
          action: 'reprovision',
          intent: {
            targetUsePrivateEndpoints: true,
            lifecycleGeneration: 2,
            tunnelNum: 7,
            encryptionMethod: 'psk'
          }
        });
        const jobFailed = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: 'op-reprov-2',
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        devicesAggregateSpy.mockImplementationOnce(() => ({
          allowDiskUse: jest.fn(async () => {
            const mutated = buildAuthoritativeTunnelDoc({ orgId, tunnelId, machineA, machineB });
            mutated.endpointReprovision.operationId = 'op-reprov-2';
            mutated.endpointReprovision.state = 'failed';
            tunnelStore.set(tunnelId, mutated);
            return [];
          })
        }));

        const resFailed = await runWorkerJob(jobFailed);
        expect(resFailed.state).toBe('failed');
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();
        const recFailed = await outboxStore.findOne({ opId: 'op-reprov-2', machineId: machineA });
        expect(recFailed.status).toBe('failed');
        expect(recFailed.requiresSyncBarrier).toBe(false);
      });

    test('after-builder lifecycleGeneration bump without higher rev aborts as stale_rejected',
      async () => {
        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-reprov-1',
          revision: 1,
          action: 'reprovision',
          intent: {
            targetUsePrivateEndpoints: true,
            lifecycleGeneration: 2,
            tunnelNum: 7,
            encryptionMethod: 'psk'
          }
        });
        const job = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: 'op-reprov-1',
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        devicesAggregateSpy.mockImplementationOnce(() => ({
          allowDiskUse: jest.fn(async () => {
            const mutated = buildAuthoritativeTunnelDoc({
              orgId,
              tunnelId,
              machineA,
              machineB,
              lifecycleGeneration: 3
            });
            mutated.endpointReprovision.tunnelGeneration = 3;
            tunnelStore.set(tunnelId, mutated);
            return [];
          })
        }));

        const res = await runWorkerJob(job);
        expect(res.state).toBe('complete');
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();

        const record = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
        expect(record.status).toBe('stale_rejected');
        expect(record.requiresSyncBarrier).toBe(false);
      });

    test('pre-socket fence aborts stale tunnel mutation occurring after hydrator returns',
      async () => {
        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-reprov-1',
          revision: 1,
          action: 'reprovision',
          intent: {
            targetUsePrivateEndpoints: true,
            lifecycleGeneration: 2,
            tunnelNum: 7,
            encryptionMethod: 'psk'
          }
        });
        const job = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: 'op-reprov-1',
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        // Reads 1 (initial) and 2 (after-builder) see valid op-reprov-1.
        // Read 3 (immediately-before-socket verifyPreSendFence) sees mutated operationId
        // WITHOUT any higher outbox revision.
        let readCount = 0;
        findOneSpy.mockImplementation(() => makeChainableQuery(() => {
          readCount += 1;
          const doc = buildAuthoritativeTunnelDoc({ orgId, tunnelId, machineA, machineB });
          if (readCount >= 3) {
            doc.endpointReprovision.operationId = 'op-newer-pre-socket';
          }
          return doc;
        }));

        const res = await runWorkerJob(job);
        expect(res.state).toBe('complete');
        expect(readCount).toBe(3);
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();

        const record = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
        expect(record.status).toBe('stale_rejected');
        expect(record.dispatchToken).toBeNull();
        expect(record.requiresSyncBarrier).toBe(false);
      });

    test('pre-socket fence fails closed on non-stale DB/entity error without sending',
      async () => {
        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-reprov-1',
          revision: 1,
          action: 'reprovision',
          intent: {
            targetUsePrivateEndpoints: true,
            lifecycleGeneration: 2,
            tunnelNum: 7,
            encryptionMethod: 'psk'
          }
        });
        const job = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: 'op-reprov-1',
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        let readCount = 0;
        findOneSpy.mockImplementation(() => makeChainableQuery(async () => {
          readCount += 1;
          if (readCount >= 3) {
            throw new Error(`Mongo pre-send error near ${CANARY_PSKS.key1}`);
          }
          return buildAuthoritativeTunnelDoc({ orgId, tunnelId, machineA, machineB });
        }));

        const res = await runWorkerJob(job);
        expect(res.state).toBe('failed');
        // 3 hydrator/pre-send reads (3rd throws before socket send) + 1 post-outbox reducer read
        expect(readCount).toBe(4);
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();

        const record = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
        expect(record.status).toBe('failed');
        expect(record.requiresSyncBarrier).toBe(false);
        expect(record.lastError).not.toContain(CANARY_PSKS.key1);
        expect(record.lastError).toContain('[REDACTED]');
      });

    test('direct verifyPreSendFence rejects stale tunnel state without higher outbox revision',
      async () => {
        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-reprov-1',
          revision: 1,
          action: 'reprovision',
          intent: {
            targetUsePrivateEndpoints: true,
            lifecycleGeneration: 2
          }
        });
        const fence = {
          version: 1,
          opId: 'op-reprov-1',
          revision: 1,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          action: 'reprovision'
        };
        const claim = await preDispatchFence.claimForDispatch({ outboxStore, fence });
        expect(claim.allowed).toBe(true);

        // Mutate tunnel state to completed without creating any higher outbox revision
        const mutated = buildAuthoritativeTunnelDoc({ orgId, tunnelId, machineA, machineB });
        mutated.endpointReprovision.state = 'completed';
        tunnelStore.set(tunnelId, mutated);

        const check = await preDispatchFence.verifyPreSendFence({
          outboxStore,
          record: claim.record,
          fence,
          dispatchToken: claim.dispatchToken
        });
        expect(check.allowed).toBe(false);
        expect(check.staleRevision).toBe(true);
        expect(check.code).toBe('OPERATION_ALREADY_TERMINAL');
      });

    test('mid-dispatch pre-send fence aborts before task 2 and raises sync barrier on mutation',
      async () => {
        // Custom hydrator paired with tunnel pre-send validator returning 2 unaggregated tasks
        const baseHydrator = createTunnelOperationHydrator({
          tunnelsModel: TunnelsModel,
          prepareTunnelRemoveJob: jest.fn(async () => [
            [{ entity: 'agent', message: 'remove-tunnel', params: { 'tunnel-id': 7 } }],
            [{ entity: 'agent', message: 'remove-tunnel', params: { 'tunnel-id': 7 } }]
          ]),
          prepareTunnelAddJob: jest.fn(async () => [
            [{
              entity: 'agent',
              message: 'add-tunnel',
              params: {
                ipsec: {
                  'local-sa': { 'crypto-key': CANARY_PSKS.key1, 'integr-key': CANARY_PSKS.key2 },
                  'remote-sa': { 'crypto-key': CANARY_PSKS.key3, 'integr-key': CANARY_PSKS.key4 }
                }
              }
            }],
            [{ entity: 'agent', message: 'add-tunnel', params: {} }]
          ])
        });
        const twoTaskHydrator = async (record, fence, ctx) => {
          const aggregated = await baseHydrator(record, fence, ctx);
          return aggregated[0].params.requests;
        };
        twoTaskHydrator.verifyPreSend = baseHydrator.verifyPreSend;
        preDispatchFence.configureRuntime({
          outboxStore,
          hydrators: { tunnel: twoTaskHydrator }
        });

        mockDeviceSendMessage.mockImplementationOnce(async () => {
          // After task 1 succeeds, bump lifecycleGeneration without higher outbox revision
          const mutated = buildAuthoritativeTunnelDoc({
            orgId,
            tunnelId,
            machineA,
            machineB,
            lifecycleGeneration: 3
          });
          mutated.endpointReprovision.tunnelGeneration = 3;
          tunnelStore.set(tunnelId, mutated);
          return { ok: 1, message: 'removed' };
        });

        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-reprov-1',
          revision: 1,
          action: 'reprovision',
          intent: {
            targetUsePrivateEndpoints: true,
            lifecycleGeneration: 2
          }
        });
        const job = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: 'op-reprov-1',
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        const res = await runWorkerJob(job);
        expect(res.state).toBe('failed');
        expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

        const record = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
        expect(record.status).toBe('ambiguous');
        expect(record.requiresSyncBarrier).toBe(true);
        expect(record.completedTaskCount).toBe(1);
        expect(record.totalTaskCount).toBe(2);
      });

    test('post-revalidation dispatch lease expiry fails closed as ambiguous without sending',
      async () => {
        preDispatchFence.configureRuntime({
          outboxStore,
          dispatchLeaseMs: 40
        });

        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-reprov-1',
          revision: 1,
          action: 'reprovision',
          intent: {
            targetUsePrivateEndpoints: true,
            lifecycleGeneration: 2
          }
        });
        const job = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: 'op-reprov-1',
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        // Simulate the immediately-before-socket authoritative tunnel read stalling past lease
        let readCount = 0;
        findOneSpy.mockImplementation(() => makeChainableQuery(async () => {
          readCount += 1;
          if (readCount === 3) {
            await new Promise((resolve) => setTimeout(resolve, 75));
          }
          return buildAuthoritativeTunnelDoc({ orgId, tunnelId, machineA, machineB });
        }));

        const res = await runWorkerJob(job);
        expect(res.state).toBe('failed');
        // 3 hydrator/pre-send reads (3rd stalls past lease) + 1 post-outbox reducer read
        expect(readCount).toBe(4);
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();

        const record = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
        expect(record.status).toBe('ambiguous');
        expect(record.requiresSyncBarrier).toBe(true);
        expect(record.lastError).toMatch(/dispatch_lease_expired_before_send/);
      });

    test('materialized PSK drift before socket send fails closed without sending', async () => {
      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId: machineA,
        side: 'deviceA',
        opId: 'op-reprov-1',
        revision: 1,
        action: 'reprovision',
        intent: {
          targetUsePrivateEndpoints: true,
          lifecycleGeneration: 2
        }
      });
      const job = await enqueueFromOutbox({
        store: outboxStore,
        queue: deviceQueues,
        opId: 'op-reprov-1',
        machineId: machineA,
        org: orgId,
        username: 'admin'
      });

      let readCount = 0;
      findOneSpy.mockImplementation(() => makeChainableQuery(() => {
        readCount += 1;
        const doc = buildAuthoritativeTunnelDoc({ orgId, tunnelId, machineA, machineB });
        if (readCount >= 3) {
          doc.tunnelKeys = {
            ...CANARY_PSKS,
            key1: '00001111222233334444555566667777'
          };
        }
        return doc;
      }));

      const res = await runWorkerJob(job);
      expect(res.state).toBe('failed');
      // 3 hydrator/pre-send reads (3rd detects PSK drift before send) + 1 post-outbox reducer read
      expect(readCount).toBe(4);
      expect(mockDeviceSendMessage).not.toHaveBeenCalled();

      const record = await outboxStore.findOne({ opId: 'op-reprov-1', machineId: machineA });
      expect(record.status).toBe('failed');
      expect(record.requiresSyncBarrier).toBe(false);
      expect(record.lastError).toMatch(/drifted after task materialization/i);
    });
  });

  describe('mandatory lifecycleGeneration & tunnel slot reuse protection (Finding 2)', () => {
    test.each(['remove', 'add', 'reprovision', 'rollback'])(
      'omitted intent.lifecycleGeneration fails closed for %s before loading secrets or sending',
      async (action) => {
        const doc = buildAuthoritativeTunnelDoc({ orgId, tunnelId, machineA, machineB });
        doc.endpointReprovision.operationId = `op-missing-gen-${action}`;
        if (action === 'rollback') {
          doc.endpointReprovision.action = 'rollback';
          doc.endpointReprovision.state = 'rollback_queued';
          doc.endpointReprovision.targetUsePrivateEndpoints = false;
        }
        tunnelStore.set(tunnelId, doc);

        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: `op-missing-gen-${action}`,
          revision: 1,
          action,
          intent: { tunnelNum: 7 }
        });
        const job = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: `op-missing-gen-${action}`,
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        const res = await runWorkerJob(job);
        expect(res.state).toBe('failed');
        expect(findOneSpy).not.toHaveBeenCalled();
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();

        const record = await outboxStore.findOne({
          opId: `op-missing-gen-${action}`,
          machineId: machineA
        });
        expect(record.status).toBe('failed');
        expect(record.requiresSyncBarrier).toBe(false);
        expect(record.lastError).toMatch(/lifecycleGeneration/i);
      }
    );

    test('old remove without lifecycleGeneration cannot hydrate against reused active tunnel slot',
      async () => {
        // Tunnel slot was deleted and reused/reactivated at lifecycleGeneration 4 with same num=7
        const reusedDoc = buildAuthoritativeTunnelDoc({
          orgId,
          tunnelId,
          machineA,
          machineB,
          isActive: true,
          lifecycleGeneration: 4,
          endpointReprovision: null
        });
        tunnelStore.set(tunnelId, reusedDoc);

        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-old-remove-no-gen',
          revision: 1,
          action: 'remove',
          intent: { tunnelNum: 7 }
        });
        const job = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: 'op-old-remove-no-gen',
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        const res = await runWorkerJob(job);
        expect(res.state).toBe('failed');
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();

        const record = await outboxStore.findOne({
          opId: 'op-old-remove-no-gen',
          machineId: machineA
        });
        expect(record.status).toBe('failed');
        expect(record.requiresSyncBarrier).toBe(false);
      });

    test('old remove with prior lifecycleGeneration aborts as stale_rejected on reused slot',
      async () => {
        // Remove captured gen 2; slot was deleted (gen 3) and reused/reactivated (gen 4)
        const reusedDoc = buildAuthoritativeTunnelDoc({
          orgId,
          tunnelId,
          machineA,
          machineB,
          isActive: true,
          lifecycleGeneration: 4,
          endpointReprovision: null
        });
        tunnelStore.set(tunnelId, reusedDoc);

        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-old-remove-gen-2',
          revision: 1,
          action: 'remove',
          intent: {
            lifecycleGeneration: 2,
            tunnelNum: 7,
            trigger: 'api'
          }
        });
        const job = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: 'op-old-remove-gen-2',
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        const res = await runWorkerJob(job);
        expect(res.state).toBe('complete');
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();

        const record = await outboxStore.findOne({
          opId: 'op-old-remove-gen-2',
          machineId: machineA
        });
        expect(record.status).toBe('stale_rejected');
        expect(record.dispatchToken).toBeNull();
        expect(record.requiresSyncBarrier).toBe(false);
      });

    test('remove aborts as stale_rejected if slot is reused after builder or before socket send',
      async () => {
        // Initial read sees deleted tunnel at generation 3 matching remove intent.
        // Subsequent revalidation read sees slot reused/reactivated at generation 4.
        let readCount = 0;
        findOneSpy.mockImplementation(() => makeChainableQuery(() => {
          readCount += 1;
          return buildAuthoritativeTunnelDoc({
            orgId,
            tunnelId,
            machineA,
            machineB,
            isActive: readCount >= 2,
            lifecycleGeneration: readCount >= 2 ? 4 : 3,
            endpointReprovision: null
          });
        }));

        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-remove-race-slot-reuse',
          revision: 1,
          action: 'remove',
          intent: {
            lifecycleGeneration: 3,
            tunnelNum: 7,
            trigger: 'api'
          }
        });
        const job = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: 'op-remove-race-slot-reuse',
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        const res = await runWorkerJob(job);
        expect(res.state).toBe('complete');
        expect(readCount).toBeGreaterThanOrEqual(2);
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();

        const record = await outboxStore.findOne({
          opId: 'op-remove-race-slot-reuse',
          machineId: machineA
        });
        expect(record.status).toBe('stale_rejected');
        expect(record.requiresSyncBarrier).toBe(false);
      });

    test('remove on inactive deleted tunnel succeeds when captured lifecycleGeneration matches',
      async () => {
        mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'removed' });
        const deletedDoc = buildAuthoritativeTunnelDoc({
          orgId,
          tunnelId,
          machineA,
          machineB,
          isActive: false,
          lifecycleGeneration: 3,
          endpointReprovision: null
        });
        tunnelStore.set(tunnelId, deletedDoc);

        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-remove-deleted-gen-3',
          revision: 1,
          action: 'remove',
          intent: {
            lifecycleGeneration: 3,
            tunnelNum: 7,
            trigger: 'api'
          }
        });
        const job = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: 'op-remove-deleted-gen-3',
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        const res = await runWorkerJob(job);
        expect(res.state).toBe('complete');
        expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
        expect(mockDeviceSendMessage.mock.calls[0][2]).toEqual({
          entity: 'agent',
          message: 'remove-tunnel',
          params: { 'tunnel-id': 7 }
        });
      });
  });

  describe('legacy behavior with feature flags OFF', () => {
    test('real configs.js keeps both Phase 1 and Phase 2 flags OFF by default', () => {
      const savedFence = process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED;
      const savedRelay = process.env.BROKER_OUTBOX_RELAY_ENABLED;
      delete process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED;
      delete process.env.BROKER_OUTBOX_RELAY_ENABLED;
      try {
        let fenceDefault;
        let relayDefault;
        jest.isolateModules(() => {
          jest.unmock('../configs');
          const realConfigs = require('../configs')('testing');
          fenceDefault = realConfigs.get('brokerPreDispatchFenceEnabled', 'boolean');
          relayDefault = realConfigs.get('brokerOutboxRelayEnabled', 'boolean');
        });
        expect(fenceDefault).toBe(false);
        expect(relayDefault).toBe(false);
      } finally {
        if (savedFence !== undefined) process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED = savedFence;
        if (savedRelay !== undefined) process.env.BROKER_OUTBOX_RELAY_ENABLED = savedRelay;
      }
    });

    test('flags OFF executes legacy non-fenced jobs normally and blocks fenced tunnel jobs',
      async () => {
        mockFenceEnabled = false;
        mockDeviceSendMessage.mockResolvedValue({
          ok: 1,
          message: 'legacy-applied',
          'router-cfg-hash': 'hash-legacy'
        });

        // Legacy job follows exact legacy broker path (dispatcher.complete + updateSyncStatus)
        const legacyJob = await deviceQueues.addJob(
          machineA,
          'admin',
          orgId,
          { tasks: [{ entity: 'agent', message: 'modify-device', params: { name: 'edge-a' } }] },
          { method: 'modify', data: { deviceId: 'devA' } }
        );
        const legacyRes = await runWorkerJob(legacyJob);
        expect(legacyRes.state).toBe('complete');
        expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
        expect(mockDispatcherComplete).toHaveBeenCalledTimes(1);
        expect(mockUpdateSyncStatus).toHaveBeenCalledTimes(1);
        expect(findOneSpy).not.toHaveBeenCalled();

        // Fenced tunnel job fails closed without touching Mongo Tunnels or deviceSendMessage
        mockDeviceSendMessage.mockClear();
        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId: machineA,
          side: 'deviceA',
          opId: 'op-reprov-1',
          revision: 1,
          action: 'reprovision',
          intent: { lifecycleGeneration: 2 }
        });
        const fencedJob = await enqueueFromOutbox({
          store: outboxStore,
          queue: deviceQueues,
          opId: 'op-reprov-1',
          machineId: machineA,
          org: orgId,
          username: 'admin'
        });

        const fencedRes = await runWorkerJob(fencedJob);
        expect(fencedRes.state).toBe('failed');
        expect(findOneSpy).not.toHaveBeenCalled();
        expect(orgFindOneSpy).not.toHaveBeenCalled();
        expect(devicesAggregateSpy).not.toHaveBeenCalled();
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();
      });
  });
});
