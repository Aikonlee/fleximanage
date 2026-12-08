/** @jest-environment node */
'use strict';

// Requiring DeviceDispatchOutbox calls mongoConns(), which opens live connections.
// Keep this mock aligned with tools/test-models-setup.cjs so default npm test stays offline.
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

const mockFakeRedisJobs = new Map();
const mockProcessors = {};
let nextKueJobId = 1;
let forceNextSaveError = null;
let saveHook = null;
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
    set (field, val, cb) {
      if (field === 'data') {
        job.data = typeof val === 'string' ? JSON.parse(val) : val;
      }
      if (typeof cb === 'function') cb(null);
      return job;
    },
    remove (cb) {
      mockFakeRedisJobs.delete(String(job.id));
      if (typeof cb === 'function') cb(null);
      return Promise.resolve(job);
    },
    save (cb) {
      const finishSave = () => {
        if (forceNextSaveError) {
          const err = forceNextSaveError;
          forceNextSaveError = null;
          if (typeof cb === 'function') cb(err);
          return;
        }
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
          return;
        }
        mockFakeRedisJobs.set(String(job.id), JSON.parse(JSON.stringify({
          id: job.id,
          type: job.type,
          data: job.data
        })));
        if (typeof cb === 'function') cb(null);
      };

      if (saveHook && !(job.data && job.data.metadata && job.data.metadata.init)) {
        const hook = saveHook;
        Promise.resolve(hook(job)).then(finishSave, (err) => {
          if (typeof cb === 'function') cb(err);
        });
        return job;
      }
      finishSave();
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
      redisUrl: 'redis://127.0.0.1:16399',
      mongoUrl: 'mongodb://127.0.0.1:27099/flexi_outbox_test',
      redisTotalRetryTime: 1000,
      redisTotalAttempts: 1,
      jobTimeout: 60000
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

const broker = require('../broker/broker');
const deviceQueues = require('../utils/deviceQueue')('testq', 'redis://127.0.0.1:16399');
const DeviceDispatchOutbox = require('../models/deviceDispatchOutbox');
const {
  clearSyncBarrier,
  createDurableIntent,
  enqueueFromOutbox
} = require('../broker/dispatchOutbox');
const preDispatchFence = require('../broker/preDispatchFence');
const {
  ExplicitMongoTargetError,
  OutboxRelayWorker,
  assertExplicitMongoTarget,
  assertExplicitRedisTarget,
  isOutboxRelayEnabled,
  recoverExpiredDispatchLeases,
  recoverOrphanedQueuedJobs,
  relayPendingEnqueues,
  runOutboxRelayCycle
} = require('../broker/outboxRelay');

function toComparable (val) {
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(val)) {
    const parsed = Date.parse(val);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return val;
}

function cloneDoc (doc) {
  if (!doc) return doc;
  const copy = {};
  for (const [k, v] of Object.entries(doc)) {
    if (v instanceof Date) copy[k] = new Date(v.getTime());
    else if (v && typeof v === 'object') copy[k] = JSON.parse(JSON.stringify(v));
    else copy[k] = v;
  }
  return copy;
}

function createInMemoryOutboxStore () {
  const docs = [];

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
        if ('$gt' in cond) {
          if (actual === null || actual === undefined) return false;
          if (!(toComparable(actual) > toComparable(cond.$gt))) return false;
        }
        if ('$gte' in cond) {
          if (actual === null || actual === undefined) return false;
          if (!(toComparable(actual) >= toComparable(cond.$gte))) return false;
        }
        if ('$lt' in cond) {
          if (actual === null || actual === undefined) return false;
          if (!(toComparable(actual) < toComparable(cond.$lt))) return false;
        }
        if ('$lte' in cond) {
          if (actual === null || actual === undefined) return false;
          if (!(toComparable(actual) <= toComparable(cond.$lte))) return false;
        }
        if ('$ne' in cond && actual === cond.$ne) return false;
      } else if (cond === null) {
        if (actual !== null && actual !== undefined) return false;
      } else if (cond instanceof Date || actual instanceof Date) {
        if (toComparable(actual) !== toComparable(cond)) return false;
      } else if (actual !== cond) {
        return false;
      }
    }
    return true;
  };

  const applyUpdate = (doc, update = {}) => {
    if (update.$set) {
      for (const [k, v] of Object.entries(update.$set)) {
        doc[k] = v instanceof Date ? new Date(v.getTime()) : v;
      }
    }
    if (update.$inc) {
      for (const [k, v] of Object.entries(update.$inc)) {
        doc[k] = (doc[k] || 0) + v;
      }
    }
  };

  const makeQuery = (results) => {
    let items = results.slice();
    const q = {
      sort (spec) {
        const entries = Object.entries(spec || {});
        items.sort((a, b) => {
          for (const [field, dir] of entries) {
            const av = toComparable(a[field]);
            const bv = toComparable(b[field]);
            if (av === bv) continue;
            if (av === null || av === undefined) return -1 * dir;
            if (bv === null || bv === undefined) return 1 * dir;
            return (av < bv ? -1 : 1) * dir;
          }
          return 0;
        });
        return q;
      },
      limit (n) {
        items = items.slice(0, n);
        return q;
      },
      lean () {
        return q;
      },
      then (resolve, reject) {
        return Promise.resolve(items.map(cloneDoc)).then(resolve, reject);
      }
    };
    return q;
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
      const now = new Date();
      const stored = cloneDoc({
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
        lastError: '',
        createdAt: now,
        updatedAt: now,
        ...doc
      });
      docs.push(stored);
      return cloneDoc(stored);
    },
    find (filter = {}) {
      return makeQuery(docs.filter((d) => matches(d, filter)));
    },
    async findOne (filter) {
      const found = docs.find((d) => matches(d, filter));
      return found ? cloneDoc(found) : null;
    },
    async findOneAndUpdate (filter, update) {
      const found = docs.find((d) => matches(d, filter));
      if (!found) return null;
      applyUpdate(found, update);
      return cloneDoc(found);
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

function assertNoCanaryPskInSerialized (value) {
  const serialized = JSON.stringify(value);
  for (const keyVal of Object.values(CANARY_PSKS)) {
    expect(serialized).not.toContain(keyVal);
  }
  expect(serialized).not.toContain('crypto-key');
  expect(serialized).not.toContain('integr-key');
  expect(serialized).not.toContain('tunnelKeys');
  expect(serialized).not.toContain('preshared-key');
}

describe('Phase 2: Durable outbox relay, lease recovery, CAS & DB target guards', () => {
  const orgId = '507f1f77bcf86cd799439001';
  const tunnelId = '507f1f77bcf86cd799439301';
  const machineId = '11111111-2222-3333-4444-555555555555';

  let outboxStore;
  let tunnelSecretStore;

  beforeEach(async () => {
    mockFakeRedisJobs.clear();
    nextKueJobId = 1;
    forceNextSaveError = null;
    saveHook = null;
    mockFenceEnabled = true;
    mockRelayEnabled = true;
    deviceQueues.registerUpdateSyncMethod(async () => {});
    mockDeviceSendMessage.mockReset();
    mockUpdateSyncStatus.mockClear();
    mockUpdateSyncStatusBasedOnJobResult.mockClear();
    mockDispatcherComplete.mockClear();
    mockDispatcherError.mockClear();

    outboxStore = createInMemoryOutboxStore();
    tunnelSecretStore = new Map([
      [tunnelId, {
        _id: tunnelId,
        org: orgId,
        isActive: true,
        tunnelKeys: { ...CANARY_PSKS }
      }]
    ]);

    preDispatchFence.configureRuntime({
      outboxStore,
      hydrators: {
        tunnel: async (record) => {
          const tunnel = tunnelSecretStore.get(record.entityId);
          if (!tunnel || !tunnel.isActive) {
            throw new Error('Authoritative tunnel missing or inactive');
          }
          return [
            {
              entity: 'agent',
              message: 'add-tunnel',
              params: {
                tunnelId: record.entityId,
                ipsec: {
                  'local-sa': {
                    'crypto-key': tunnel.tunnelKeys.key1,
                    'integr-key': tunnel.tunnelKeys.key2
                  },
                  'remote-sa': {
                    'crypto-key': tunnel.tunnelKeys.key3,
                    'integr-key': tunnel.tunnelKeys.key4
                  }
                }
              }
            }
          ];
        }
      }
    });

    await broker.deviceConnectionOpened(machineId);
  });

  afterEach(() => {
    deviceQueues.registerUpdateSyncMethod(async () => {});
    preDispatchFence.resetRuntime();
  });

  test('feature flags default to OFF (false) and worker stays idle when disabled', async () => {
    const savedFence = process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED;
    const savedRelay = process.env.BROKER_OUTBOX_RELAY_ENABLED;
    delete process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED;
    delete process.env.BROKER_OUTBOX_RELAY_ENABLED;
    try {
      let realFenceDefault;
      let realRelayDefault;
      jest.isolateModules(() => {
        jest.unmock('../configs');
        const realConfigs = require('../configs')('testing');
        realFenceDefault = realConfigs.get('brokerPreDispatchFenceEnabled', 'boolean');
        realRelayDefault = realConfigs.get('brokerOutboxRelayEnabled', 'boolean');
      });
      expect(realFenceDefault).toBe(false);
      expect(realRelayDefault).toBe(false);
    } finally {
      if (savedFence !== undefined) process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED = savedFence;
      if (savedRelay !== undefined) process.env.BROKER_OUTBOX_RELAY_ENABLED = savedRelay;
    }

    const makeFlagConfigs = (fence, relay) => ({
      get: (k) => ({
        brokerPreDispatchFenceEnabled: fence,
        brokerOutboxRelayEnabled: relay,
        mongoUrl: 'mongodb://127.0.0.1:27099/flexi_outbox_test'
      }[k])
    });

    expect(isOutboxRelayEnabled(makeFlagConfigs(false, false))).toBe(false);
    expect(isOutboxRelayEnabled(makeFlagConfigs(true, false))).toBe(false);
    expect(isOutboxRelayEnabled(makeFlagConfigs(false, true))).toBe(false);
    expect(isOutboxRelayEnabled(makeFlagConfigs(true, true))).toBe(true);

    const disabledWorker = new OutboxRelayWorker({
      configs: makeFlagConfigs(false, false),
      store: outboxStore,
      queue: deviceQueues,
      mongoUrl: 'mongodb://127.0.0.1:27099/flexi_outbox_test'
    });
    expect(disabledWorker.start()).toBe(false);
    const cycleRes = await disabledWorker.runOnce();
    expect(cycleRes).toEqual({ skipped: true, reason: 'feature_flag_disabled' });
    disabledWorker.stop();
  });

  test('startup explicit DB target guard rejects missing/implicit/production targets', async () => {
    expect(() => assertExplicitMongoTarget('')).toThrow(ExplicitMongoTargetError);
    expect(() => assertExplicitMongoTarget('http://127.0.0.1:27099/testdb'))
      .toThrow(ExplicitMongoTargetError);
    expect(() => assertExplicitMongoTarget('mongodb://127.0.0.1:27099'))
      .toThrow(ExplicitMongoTargetError);
    expect(() => assertExplicitMongoTarget('mongodb://127.0.0.1:27099/?replicaSet=rs'))
      .toThrow(ExplicitMongoTargetError);

    // Isolated loopback mode blocks production hosts, ports, and DB names
    expect(() => assertExplicitMongoTarget(
      'mongodb://db.prod.internal:27099/flexi_outbox_test',
      { requireIsolatedLoopback: true }
    )).toThrow(ExplicitMongoTargetError);
    expect(() => assertExplicitMongoTarget(
      'mongodb+srv://cluster.example.com/flexi_outbox_test',
      { requireIsolatedLoopback: true }
    )).toThrow(ExplicitMongoTargetError);
    expect(() => assertExplicitMongoTarget(
      'mongodb://127.0.0.1:27017/flexi_outbox_test',
      { requireIsolatedLoopback: true }
    )).toThrow(ExplicitMongoTargetError);
    expect(() => assertExplicitMongoTarget(
      'mongodb://127.0.0.1:27099/flexiwan',
      { requireIsolatedLoopback: true }
    )).toThrow(ExplicitMongoTargetError);
    expect(() => assertExplicitMongoTarget(
      'mongodb://127.0.0.1:27099/prod_custom',
      { requireIsolatedLoopback: true }
    )).toThrow(ExplicitMongoTargetError);

    const validIsolated = assertExplicitMongoTarget(
      'mongodb://127.0.0.1:27099/flexi_outbox_test',
      { requireIsolatedLoopback: true }
    );
    expect(validIsolated.dbName).toBe('flexi_outbox_test');
    expect(validIsolated.hosts).toEqual(['127.0.0.1:27099']);

    // Redis isolated guard blocks default port 6379 and remote hosts
    expect(() => assertExplicitRedisTarget('redis://127.0.0.1:6379', {
      requireIsolatedLoopback: true
    })).toThrow();
    expect(() => assertExplicitRedisTarget('redis://redis.prod.internal:16399', {
      requireIsolatedLoopback: true
    })).toThrow();
    expect(assertExplicitRedisTarget('redis://127.0.0.1:16399', {
      requireIsolatedLoopback: true
    })).toEqual({ host: '127.0.0.1', port: 16399 });

    // Worker startup refuses to start with implicit DB target even when feature flags are ON
    const enabledConfigs = {
      get: (k) => ({
        brokerPreDispatchFenceEnabled: true,
        brokerOutboxRelayEnabled: true,
        mongoUrl: 'mongodb://127.0.0.1:27099/'
      }[k])
    };
    const badWorker = new OutboxRelayWorker({
      configs: enabledConfigs,
      store: outboxStore,
      queue: deviceQueues
    });
    expect(() => badWorker.start()).toThrow(ExplicitMongoTargetError);
    await expect(badWorker.runOnce()).rejects.toThrow(ExplicitMongoTargetError);
    badWorker.stop();
  });

  test('enqueue failure retry persists intent, respects backoff, and dispatches once', async () => {
    mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'applied' });
    const t0 = new Date('2026-12-07T12:00:00.000Z');

    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      side: 'deviceA',
      opId: 'op-retry-1',
      revision: 1,
      action: 'reprovision',
      intent: { targetUsePrivateEndpoints: true },
      now: t0
    });

    // Producer initial enqueue fails against Redis
    forceNextSaveError = new Error('ECONNREFUSED 127.0.0.1:16399');
    await expect(enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-retry-1',
      machineId,
      org: orgId,
      username: 'admin',
      now: t0
    })).rejects.toThrow(/Failed to enqueue outbox/);

    let doc = await outboxStore.findOne({ opId: 'op-retry-1', machineId });
    expect(doc.status).toBe('pending_enqueue');
    expect(doc.enqueueAttempts).toBe(1);
    expect(doc.kueJobId).toBeNull();

    // Relay attempt 1 also hits Redis failure -> sets backoff & clears relay lease
    const t1 = new Date(t0.getTime() + 1000);
    forceNextSaveError = new Error('ETIMEDOUT redis');
    const r1 = await relayPendingEnqueues({
      store: outboxStore,
      queue: deviceQueues,
      now: t1,
      baseBackoffMs: 2000,
      maxBackoffMs: 30000
    });
    expect(r1.enqueued).toBe(0);
    expect(r1.enqueueFailed).toBe(1);

    doc = await outboxStore.findOne({ opId: 'op-retry-1', machineId });
    expect(doc.status).toBe('pending_enqueue');
    expect(doc.enqueueAttempts).toBe(2);
    expect(doc.relayToken).toBeNull();
    expect(doc.relayLeaseExpiresAt).toBeNull();
    expect(doc.nextEnqueueAt.getTime()).toBeGreaterThan(t1.getTime());

    // Relay tick BEFORE nextEnqueueAt must skip (no Redis churn)
    const addJobSpy = jest.spyOn(deviceQueues, 'addJob');
    const rBeforeBackoff = await relayPendingEnqueues({
      store: outboxStore,
      queue: deviceQueues,
      now: new Date(doc.nextEnqueueAt.getTime() - 100)
    });
    expect(rBeforeBackoff.enqueued).toBe(0);
    expect(addJobSpy).not.toHaveBeenCalled();

    // Relay tick AT/AFTER nextEnqueueAt succeeds when Redis recovers
    const tRecover = new Date(doc.nextEnqueueAt.getTime() + 50);
    const r2 = await relayPendingEnqueues({
      store: outboxStore,
      queue: deviceQueues,
      now: tRecover
    });
    expect(r2.enqueued).toBe(1);
    expect(r2.enqueueFailed).toBe(0);
    expect(addJobSpy).toHaveBeenCalledTimes(1);
    addJobSpy.mockRestore();

    doc = await outboxStore.findOne({ opId: 'op-retry-1', machineId });
    expect(doc.status).toBe('queued');
    expect(doc.kueJobId).toBeTruthy();
    expect(doc.enqueueAttempts).toBe(3);
    expect(doc.lastEnqueueError).toBe('');
    expect(doc.relayToken).toBeNull();
    expect(doc.nextEnqueueAt).toBeNull();

    // Verify zero PSKs in Redis and broker dispatches once with in-memory hydration
    const storedJob = mockFakeRedisJobs.get(String(doc.kueJobId));
    expect(storedJob).toBeDefined();
    assertNoCanaryPskInSerialized(storedJob);
    expect(storedJob.data.message.tasks).toBeUndefined();

    const kueJob = makeKueJob(machineId, storedJob.data);
    kueJob.id = storedJob.id;
    const brokerRes = await runWorkerJob(kueJob);
    expect(brokerRes.state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
    expect(mockDeviceSendMessage.mock.calls[0][2].params.ipsec['local-sa']['crypto-key'])
      .toBe(CANARY_PSKS.key1);
    assertNoCanaryPskInSerialized(kueJob.data);

    const finalDoc = await outboxStore.findOne({ opId: 'op-retry-1', machineId });
    expect(finalDoc.status).toBe('completed');
    expect(finalDoc.dispatchToken).toBeNull();
  });

  test(
    'duplicate concurrent relay workers use CAS so only one holds an active lease before expiry',
    async () => {
      const t0 = new Date('2026-12-07T12:05:00.000Z');
      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        opId: 'op-dup-relay-1',
        revision: 1,
        action: 'reprovision',
        now: t0
      });

      // Delay addJob slightly so both relay workers overlap in flight
      saveHook = () => new Promise((resolve) => setTimeout(resolve, 15));
      const addJobSpy = jest.spyOn(deviceQueues, 'addJob');

      const [w1, w2] = await Promise.all([
        relayPendingEnqueues({ store: outboxStore, queue: deviceQueues, now: t0 }),
        relayPendingEnqueues({ store: outboxStore, queue: deviceQueues, now: t0 })
      ]);

      expect(w1.enqueued + w2.enqueued).toBe(1);
      expect(w1.casMissed + w2.casMissed).toBe(1);
      expect(addJobSpy).toHaveBeenCalledTimes(1);
      expect(mockFakeRedisJobs.size).toBe(1);
      addJobSpy.mockRestore();
    });

  test('worker crash/restart after Redis enqueue before Mongo update stays replay-safe',
    async () => {
      mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'applied' });
      const t0 = new Date('2026-12-07T12:10:00.000Z');

      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        opId: 'op-restart-1',
        revision: 1,
        action: 'reprovision',
        now: t0
      });

      // Simulate Worker 1 acquiring relay lease, writing Job #1 to Redis, and crashing
      // BEFORE updating Mongo status from pending_enqueue -> queued.
      const crashedLeaseExp = new Date(t0.getTime() + 10000);
      await outboxStore.updateOne(
        { opId: 'op-restart-1', machineId, status: 'pending_enqueue' },
        {
          $set: {
            relayToken: 'crashed-worker-token',
            relayLeaseExpiresAt: crashedLeaseExp,
            lastRelayAt: t0
          }
        }
      );
      const job1 = await deviceQueues.addJob(
        machineId,
        'outbox-relay',
        orgId,
        {
          fence: {
            version: 1,
            opId: 'op-restart-1',
            revision: 1,
            entityType: 'tunnel',
            entityId: tunnelId,
            machineId,
            side: 'single',
            action: 'reprovision'
          }
        },
        { method: 'fencedOutbox', data: {} }
      );

      // Before relay lease expires, Worker 2 must NOT steal the lease
      const beforeExp = await relayPendingEnqueues({
        store: outboxStore,
        queue: deviceQueues,
        now: new Date(crashedLeaseExp.getTime() - 1000)
      });
      expect(beforeExp.enqueued).toBe(0);
      expect(mockFakeRedisJobs.size).toBe(1);

      // After relay lease expires, restarted Worker 2 reclaims and enqueues Job #2
      const afterExp = await relayPendingEnqueues({
        store: outboxStore,
        queue: deviceQueues,
        now: new Date(crashedLeaseExp.getTime() + 1000)
      });
      expect(afterExp.enqueued).toBe(1);
      expect(mockFakeRedisJobs.size).toBe(2);

      const docAfterRelay = await outboxStore.findOne({ opId: 'op-restart-1', machineId });
      expect(docAfterRelay.status).toBe('queued');
      const storedJob2 = mockFakeRedisJobs.get(String(docAfterRelay.kueJobId));
      const job2 = makeKueJob(machineId, storedJob2.data);
      job2.id = storedJob2.id;

      // Both Job #1 (from crashed worker) and Job #2 (from restarted worker) reach broker;
      // pre-dispatch CAS guarantees deviceSendMessage executes at most once (once here).
      const [r1, r2] = await Promise.all([runWorkerJob(job1), runWorkerJob(job2)]);
      expect(r1.state).toBe('complete');
      expect(r2.state).toBe('complete');
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

      const finalDoc = await outboxStore.findOne({ opId: 'op-restart-1', machineId });
      expect(finalDoc.status).toBe('completed');
    });

  test('stalled relay worker losing lease cannot regress completed or newer lease via CAS',
    async () => {
      mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'applied' });
      const t0 = new Date('2026-12-07T12:15:00.000Z');

      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        opId: 'op-stale-relay-1',
        revision: 1,
        action: 'reprovision',
        now: t0
      });

      let releaseSlowSave;
      const slowSaveStarted = new Promise((resolve) => {
        const markStarted = resolve;
        saveHook = () => {
          markStarted();
          return new Promise((resolve) => { releaseSlowSave = resolve; });
        };
      });

      // Worker 1 starts relaying with 5s lease, then hangs inside addJob
      const worker1Promise = relayPendingEnqueues({
        store: outboxStore,
        queue: deviceQueues,
        now: t0,
        relayLeaseMs: 5000
      });
      await slowSaveStarted;

      // Lease expires -> Worker 2 takes over, enqueues, and broker completes the op
      saveHook = null;
      const tAfterLease = new Date(t0.getTime() + 6000);
      const w2 = await relayPendingEnqueues({
        store: outboxStore,
        queue: deviceQueues,
        now: tAfterLease,
        relayLeaseMs: 5000
      });
      expect(w2.enqueued).toBe(1);

      const queuedDoc = await outboxStore.findOne({ opId: 'op-stale-relay-1', machineId });
      const storedJob2 = mockFakeRedisJobs.get(String(queuedDoc.kueJobId));
      const job2 = makeKueJob(machineId, storedJob2.data);
      job2.id = storedJob2.id;
      const brokerRes = await runWorkerJob(job2);
      expect(brokerRes.state).toBe('complete');
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

      // Now stalled Worker 1 finishes addJob and attempts its post-enqueue Mongo update
      releaseSlowSave();
      await worker1Promise;

      // Status MUST remain completed (never regressed to queued)
      const docAfterStaleWake = await outboxStore.findOne({ opId: 'op-stale-relay-1', machineId });
      expect(docAfterStaleWake.status).toBe('completed');
    });

  test('expired dispatching lease marks ambiguous with sync barrier and never blindly replays',
    async () => {
      mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'applied' });
      const t0 = new Date('2026-12-07T12:20:00.000Z');
      const leaseExp = new Date(t0.getTime() + 60000);

      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        opId: 'op-expired-1',
        revision: 1,
        action: 'reprovision',
        now: t0
      });
      const job1 = await enqueueFromOutbox({
        store: outboxStore,
        queue: deviceQueues,
        opId: 'op-expired-1',
        machineId,
        org: orgId,
        username: 'admin',
        now: t0
      });

      // Broker claims op-expired-1 and crashes after possible socket send
      const claim = await preDispatchFence.claimForDispatch({
        outboxStore,
        fence: job1.data.message.fence,
        dispatchLeaseMs: 60000,
        now: t0
      });
      expect(claim.allowed).toBe(true);
      const staleToken = claim.dispatchToken;

      // Before lease expiry: recovery must NOT touch active dispatching record
      const earlyRecovery = await recoverExpiredDispatchLeases({
        store: outboxStore,
        now: new Date(leaseExp.getTime() - 1000)
      });
      expect(earlyRecovery.recoveredAmbiguous).toBe(0);
      expect((await outboxStore.findOne({ opId: 'op-expired-1', machineId })).status)
        .toBe('dispatching');

      // Rev 2 arrives while Rev 1 is STILL un-reaped dispatching -> broker MUST block Rev 2
      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        opId: 'op-expired-2',
        revision: 2,
        action: 'rollback',
        now: new Date(t0.getTime() + 1000)
      });

      const directRev2Claim = await preDispatchFence.claimForDispatch({
        outboxStore,
        fence: {
          version: 1,
          opId: 'op-expired-2',
          revision: 2,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId,
          side: 'single',
          action: 'rollback'
        },
        now: new Date(leaseExp.getTime() + 500)
      });
      expect(directRev2Claim.allowed).toBe(false);
      expect(directRev2Claim.reason).toBe('in_flight_dispatch_active');

      // After lease expiry: runOutboxRelayCycle recovers Rev 1 FIRST -> ambiguous + sync barrier,
      // and blocks Rev 2 from being enqueued until sync barrier is cleared.
      const tExpired = new Date(leaseExp.getTime() + 1000);
      const addJobSpy = jest.spyOn(deviceQueues, 'addJob');

      const [cycleA, cycleB] = await Promise.all([
        runOutboxRelayCycle({ store: outboxStore, queue: deviceQueues, now: tExpired }),
        runOutboxRelayCycle({ store: outboxStore, queue: deviceQueues, now: tExpired })
      ]);

      // Duplicate recovery workers CAS: exactly one recovers Rev 1; ZERO Kue jobs enqueued
      expect(cycleA.recovery.recoveredAmbiguous + cycleB.recovery.recoveredAmbiguous).toBe(1);
      expect(cycleA.relay.enqueued + cycleB.relay.enqueued).toBe(0);
      expect(addJobSpy).not.toHaveBeenCalled();
      addJobSpy.mockRestore();

      const rev1Doc = await outboxStore.findOne({ opId: 'op-expired-1', machineId });
      expect(rev1Doc.status).toBe('ambiguous');
      expect(rev1Doc.requiresSyncBarrier).toBe(true);
      expect(rev1Doc.dispatchToken).toBeNull();
      expect(rev1Doc.dispatchLeaseExpiresAt).toBeNull();
      expect(rev1Doc.leaseRecoveredAt).toBeTruthy();
      expect(rev1Doc.lastError).toMatch(/lease expired/i);

      // Replaying old Rev 1 Kue job MUST NOT call deviceSendMessage
      const replayRes = await runWorkerJob(job1);
      expect(replayRes.state).toBe('complete');
      expect(mockDeviceSendMessage).not.toHaveBeenCalled();

      // Stalled original broker waking up with staleToken fails pre-send fence & cannot clobber
      const preSendCheck = await preDispatchFence.verifyPreSendFence({
        outboxStore,
        fence: job1.data.message.fence,
        dispatchToken: staleToken,
        now: tExpired
      });
      expect(preSendCheck.allowed).toBe(false);

      const staleFinalize = await outboxStore.updateOne(
        {
          opId: 'op-expired-1',
          machineId,
          status: 'dispatching',
          dispatchToken: staleToken
        },
        { $set: { status: 'completed' } }
      );
      expect(staleFinalize.modifiedCount).toBe(0);
      expect((await outboxStore.findOne({ opId: 'op-expired-1', machineId })).status)
        .toBe('ambiguous');

      // Rev 2 stays pending_enqueue while barrier is unresolved
      const rev2Blocked = await outboxStore.findOne({ opId: 'op-expired-2', machineId });
      expect(rev2Blocked.status).toBe('pending_enqueue');

      // After reconciliation clears the sync barrier:
      // - Rev 1 remains ambiguous and NEVER replays
      // - Rev 2 is relayed and dispatched cleanly once
      await clearSyncBarrier({
        store: outboxStore,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        now: new Date(tExpired.getTime() + 1000)
      });

      const cycleAfterClear = await runOutboxRelayCycle({
        store: outboxStore,
        queue: deviceQueues,
        now: new Date(tExpired.getTime() + 2000)
      });
      expect(cycleAfterClear.relay.enqueued).toBe(1);

      const rev1AfterClear = await outboxStore.findOne({ opId: 'op-expired-1', machineId });
      expect(rev1AfterClear.status).toBe('ambiguous');
      expect(rev1AfterClear.requiresSyncBarrier).toBe(false);
      await runWorkerJob(job1);
      expect(mockDeviceSendMessage).not.toHaveBeenCalled();

      const rev2Queued = await outboxStore.findOne({ opId: 'op-expired-2', machineId });
      expect(rev2Queued.status).toBe('queued');
      const storedRev2Job = mockFakeRedisJobs.get(String(rev2Queued.kueJobId));
      assertNoCanaryPskInSerialized(storedRev2Job);

      const job2 = makeKueJob(machineId, storedRev2Job.data);
      job2.id = storedRev2Job.id;
      const rev2Res = await runWorkerJob(job2);
      expect(rev2Res.state).toBe('complete');
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
      expect((await outboxStore.findOne({ opId: 'op-expired-2', machineId })).status)
        .toBe('completed');
    });

  test('relay supersedes stale pending_enqueue without touching Redis and fails closed on secrets',
    async () => {
      const t0 = new Date('2026-12-07T12:30:00.000Z');
      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        opId: 'op-stale-pending-1',
        revision: 1,
        action: 'reprovision',
        now: t0
      });

      // Directly insert rev 2 (simulating producer crash before supersede updateMany)
      await outboxStore.create({
        opId: 'op-stale-pending-2',
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        side: 'single',
        revision: 2,
        action: 'rollback',
        status: 'pending_enqueue',
        intent: {},
        createdAt: new Date(t0.getTime() + 100),
        updatedAt: new Date(t0.getTime() + 100)
      });

      // Also inject a tampered outbox doc carrying a secret-like scalar in opId
      await outboxStore.create({
        opId: CANARY_PSKS.key1,
        org: orgId,
        entityType: 'tunnel',
        entityId: '507f1f77bcf86cd799439399',
        machineId,
        side: 'single',
        revision: 1,
        action: 'reprovision',
        status: 'pending_enqueue',
        intent: {},
        createdAt: new Date(t0.getTime() + 200),
        updatedAt: new Date(t0.getTime() + 200)
      });

      const res = await relayPendingEnqueues({
        store: outboxStore,
        queue: deviceQueues,
        now: new Date(t0.getTime() + 500)
      });

      expect(res.superseded).toBe(1);
      expect(res.enqueued).toBe(1);
      expect(res.enqueueFailed).toBe(1);

      const rev1 = await outboxStore.findOne({ opId: 'op-stale-pending-1', machineId });
      expect(rev1.status).toBe('superseded');
      expect(rev1.kueJobId).toBeNull();

      const rev2 = await outboxStore.findOne({ opId: 'op-stale-pending-2', machineId });
      expect(rev2.status).toBe('queued');
      expect(rev2.kueJobId).toBeTruthy();

      const tampered = await outboxStore.findOne({ opId: CANARY_PSKS.key1, machineId });
      expect(tampered.status).toBe('pending_enqueue');
      expect(tampered.kueJobId).toBeNull();
      expect(tampered.relayToken).toBeNull();
      expect(tampered.lastEnqueueError).toMatch(/secret-like/i);

      // Only rev 2 reached Redis, and zero PSKs exist anywhere in Redis
      expect(mockFakeRedisJobs.size).toBe(1);
      for (const stored of mockFakeRedisJobs.values()) {
        assertNoCanaryPskInSerialized(stored);
      }
    });

  test('DeviceDispatchOutbox schema declares unique and Phase 2 relay/recovery indexes', () => {
    const indexes = DeviceDispatchOutbox.schema.indexes();
    const hasIndex = (keySpec, optsCheck = () => true) =>
      indexes.some(([keys, opts]) =>
        JSON.stringify(keys) === JSON.stringify(keySpec) && optsCheck(opts || {})
      );

    expect(hasIndex({ opId: 1, machineId: 1 }, (o) => o.unique === true)).toBe(true);
    expect(hasIndex(
      { entityType: 1, entityId: 1, machineId: 1, revision: 1 },
      (o) => o.unique === true
    )).toBe(true);
    expect(hasIndex({ status: 1, dispatchLeaseExpiresAt: 1 })).toBe(true);
    expect(hasIndex({
      status: 1,
      nextEnqueueAt: 1,
      relayLeaseExpiresAt: 1,
      createdAt: 1
    })).toBe(true);
  });

  test('slow hydration hitting expired lease aborts before send as ambiguous with sync barrier',
    async () => {
      mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'should-not-send' });
      const t0 = new Date();

      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        opId: 'op-hydrate-lease-exp',
        revision: 1,
        action: 'reprovision',
        now: t0
      });
      const job = await enqueueFromOutbox({
        store: outboxStore,
        queue: deviceQueues,
        opId: 'op-hydrate-lease-exp',
        machineId,
        org: orgId,
        username: 'admin',
        now: t0
      });

      // Configure very short dispatch lease (20ms) and hydration slower than lease (60ms)
      preDispatchFence.configureRuntime({
        outboxStore,
        dispatchLeaseMs: 20,
        hydrators: {
          tunnel: async (record) => {
            await new Promise((resolve) => setTimeout(resolve, 60));
            return [{
              entity: 'agent',
              message: 'add-tunnel',
              params: { tunnelId: record.entityId }
            }];
          }
        }
      });

      const res = await runWorkerJob(job);
      expect(res.state).toBe('failed');
      expect(mockDeviceSendMessage).not.toHaveBeenCalled();

      const doc = await outboxStore.findOne({ opId: 'op-hydrate-lease-exp', machineId });
      expect(doc.status).toBe('ambiguous');
      expect(doc.requiresSyncBarrier).toBe(true);
      expect(doc.dispatchToken).toBeNull();
      expect(doc.dispatchLeaseExpiresAt).toBeNull();
    });

  test('recoverOrphanedQueuedJobs re-enqueues only proven-pre-socket failed/missing Kue jobs',
    async () => {
      mockDeviceSendMessage
        .mockRejectedValueOnce(new Error('Socket Connection Error'))
        .mockResolvedValueOnce({ ok: 1, message: 'delivered-after-requeue' });
      const t0 = new Date('2026-12-07T12:40:00.000Z');

      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        opId: 'op-orphan-q-1',
        revision: 1,
        action: 'reprovision',
        now: t0
      });
      const job1 = await enqueueFromOutbox({
        store: outboxStore,
        queue: deviceQueues,
        opId: 'op-orphan-q-1',
        machineId,
        org: orgId,
        username: 'admin',
        now: t0
      });

      // Pre-socket Socket Connection Error releases claim back to queued without barrier
      const attempt1 = await runWorkerJob(job1);
      expect(attempt1.state).toBe('failed');
      expect((await outboxStore.findOne({ opId: 'op-orphan-q-1', machineId })).status)
        .toBe('queued');

      // When Kue job is still inactive, recoverOrphanedQueuedJobs leaves it alone
      const untouched = await recoverOrphanedQueuedJobs({
        store: outboxStore,
        queuedJobStateResolver: async () => 'inactive',
        now: new Date(t0.getTime() + 1000)
      });
      expect(untouched.requeuedToPending).toBe(0);
      expect(untouched.stillActiveInQueue).toBe(1);

      // When Kue job is proven failed, cycle transitions queued -> pending_enqueue -> new Kue job
      const cycle = await runOutboxRelayCycle({
        store: outboxStore,
        queue: deviceQueues,
        queuedJobStateResolver: async () => 'failed',
        now: new Date(t0.getTime() + 2000)
      });
      expect(cycle.orphanedQueued.requeuedToPending).toBe(1);
      expect(cycle.relay.enqueued).toBe(1);

      const requeuedDoc = await outboxStore.findOne({ opId: 'op-orphan-q-1', machineId });
      expect(requeuedDoc.status).toBe('queued');
      expect(requeuedDoc.kueJobId).not.toBe(String(job1.id));

      const storedJob2 = mockFakeRedisJobs.get(String(requeuedDoc.kueJobId));
      assertNoCanaryPskInSerialized(storedJob2);
      const job2 = makeKueJob(machineId, storedJob2.data);
      job2.id = storedJob2.id;
      const attempt2 = await runWorkerJob(job2);
      expect(attempt2.state).toBe('complete');
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(2);
      expect((await outboxStore.findOne({ opId: 'op-orphan-q-1', machineId })).status)
        .toBe('completed');
    });

  test('OutboxRelayWorker enforces single-flight lock and clean start/stop lifecycle',
    async () => {
      const t0 = new Date('2026-12-07T12:50:00.000Z');
      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        opId: 'op-worker-sf-1',
        revision: 1,
        action: 'reprovision',
        now: t0
      });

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
        requireIsolatedLoopback: true,
        intervalMs: 60000
      });

      expect(worker.start()).toBe(true);
      expect(worker.start()).toBe(true); // idempotent

      let releaseSave;
      const saveStarted = new Promise((resolve) => {
        const markStarted = resolve;
        saveHook = () => {
          markStarted();
          return new Promise((resolve) => { releaseSave = resolve; });
        };
      });

      const firstRun = worker.runOnce({ now: t0 });
      await saveStarted;
      const overlappingRun = await worker.runOnce({ now: t0 });
      expect(overlappingRun).toEqual({ skipped: true, reason: 'already_running' });

      releaseSave();
      const firstResult = await firstRun;
      expect(firstResult.relay.enqueued).toBe(1);
      worker.stop();
    });

  test('lost enqueue ACK creates 2 Kue jobs in Redis but broker claim CAS allows <=1 device send',
    async () => {
      const t0 = new Date('2026-12-07T13:00:00.000Z');
      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        side: 'deviceA',
        opId: 'op-lost-ack-1',
        revision: 1,
        action: 'reprovision',
        intent: { targetUsePrivateEndpoints: true },
        now: t0
      });

      // Simulate Redis persisting Job #1 while the enqueue ACK is lost before reaching caller.
      let persistedJob1Id = null;
      saveHook = (job) => {
        persistedJob1Id = String(job.id);
        mockFakeRedisJobs.set(persistedJob1Id, JSON.parse(JSON.stringify({
          id: job.id,
          type: job.type,
          data: job.data
        })));
        return Promise.reject(new Error('ETIMEDOUT lost Redis enqueue ACK'));
      };

      const r1 = await relayPendingEnqueues({
        store: outboxStore,
        queue: deviceQueues,
        now: t0,
        baseBackoffMs: 2000,
        maxBackoffMs: 30000
      });
      expect(r1.enqueued).toBe(0);
      expect(r1.enqueueFailed).toBe(1);
      expect(mockFakeRedisJobs.size).toBe(1);

      const docAfterLostAck = await outboxStore.findOne({ opId: 'op-lost-ack-1', machineId });
      expect(docAfterLostAck.status).toBe('pending_enqueue');
      expect(docAfterLostAck.enqueueAttempts).toBe(1);
      expect(docAfterLostAck.kueJobId).toBeNull();
      expect(docAfterLostAck.relayToken).toBeNull();
      expect(docAfterLostAck.nextEnqueueAt.getTime()).toBeGreaterThan(t0.getTime());

      // After backoff elapses, retry enqueues Job #2 -> Redis now holds 2 duplicate Kue jobs.
      saveHook = null;
      const tRetry = new Date(docAfterLostAck.nextEnqueueAt.getTime() + 50);
      const r2 = await relayPendingEnqueues({
        store: outboxStore,
        queue: deviceQueues,
        now: tRetry
      });
      expect(r2.enqueued).toBe(1);
      expect(r2.enqueueFailed).toBe(0);
      expect(mockFakeRedisJobs.size).toBe(2);

      const docQueued = await outboxStore.findOne({ opId: 'op-lost-ack-1', machineId });
      expect(docQueued.status).toBe('queued');
      expect(docQueued.kueJobId).toBeTruthy();
      expect(docQueued.kueJobId).not.toBe(persistedJob1Id);

      const storedJob1 = mockFakeRedisJobs.get(persistedJob1Id);
      const storedJob2 = mockFakeRedisJobs.get(String(docQueued.kueJobId));
      expect(storedJob1).toBeDefined();
      expect(storedJob2).toBeDefined();
      assertNoCanaryPskInSerialized(storedJob1);
      assertNoCanaryPskInSerialized(storedJob2);

      const job1 = makeKueJob(machineId, storedJob1.data);
      job1.id = storedJob1.id;
      const job2 = makeKueJob(machineId, storedJob2.data);
      job2.id = storedJob2.id;

      // Deterministically pause Job #1 mid-send so Job #2 overlaps while Job #1 holds dispatching.
      let releaseDeviceSend;
      let markSendEntered;
      const sendEntered = new Promise((resolve) => { markSendEntered = resolve; });
      mockDeviceSendMessage.mockImplementationOnce(() => {
        markSendEntered();
        return new Promise((resolve) => { releaseDeviceSend = resolve; });
      });

      const run1 = runWorkerJob(job1);
      await sendEntered;

      const res2 = await runWorkerJob(job2);
      expect(res2.state).toBe('complete');
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

      releaseDeviceSend({ ok: 1, message: 'applied' });
      const res1 = await run1;
      expect(res1.state).toBe('complete');

      // Sequential duplicate replay after completion also must not send again.
      const res2Again = await runWorkerJob(job2);
      expect(res2Again.state).toBe('complete');

      expect(mockFakeRedisJobs.size).toBe(2);
      expect(mockDeviceSendMessage.mock.calls.length).toBeLessThanOrEqual(1);
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

      const finalDoc = await outboxStore.findOne({ opId: 'op-lost-ack-1', machineId });
      expect(finalDoc.status).toBe('completed');
      expect(finalDoc.dispatchToken).toBeNull();
      expect(finalDoc.relayToken).toBeNull();
      expect(finalDoc.relayLeaseExpiresAt).toBeNull();
      expect(finalDoc.nextEnqueueAt).toBeNull();
    });

  test('relay lease expiry creates 2 Kue jobs in Redis but broker claim CAS allows <=1 device send',
    async () => {
      const t0 = new Date('2026-12-07T13:10:00.000Z');
      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        side: 'deviceA',
        opId: 'op-lease-exp-dup-1',
        revision: 1,
        action: 'reprovision',
        intent: { targetUsePrivateEndpoints: true },
        now: t0
      });

      // Worker 1 acquires a 5s relay lease and stalls mid-addJob before saving to Redis.
      let releaseWorker1Save;
      let worker1JobId = null;
      const worker1Stalled = new Promise((resolve) => {
        const markStalled = resolve;
        saveHook = (job) => {
          worker1JobId = String(job.id);
          markStalled();
          return new Promise((resolve) => { releaseWorker1Save = resolve; });
        };
      });

      const worker1Promise = relayPendingEnqueues({
        store: outboxStore,
        queue: deviceQueues,
        now: t0,
        relayLeaseMs: 5000
      });
      await worker1Stalled;

      // Before lease expiry, another relay worker cannot steal the active lease.
      saveHook = null;
      const beforeExpiry = await relayPendingEnqueues({
        store: outboxStore,
        queue: deviceQueues,
        now: new Date(t0.getTime() + 4000),
        relayLeaseMs: 5000
      });
      expect(beforeExpiry.enqueued).toBe(0);

      // After lease expiry, Worker 2 acquires a new lease and enqueues Job #2.
      const tAfterExpiry = new Date(t0.getTime() + 6000);
      const worker2Res = await relayPendingEnqueues({
        store: outboxStore,
        queue: deviceQueues,
        now: tAfterExpiry,
        relayLeaseMs: 5000
      });
      expect(worker2Res.enqueued).toBe(1);
      expect(mockFakeRedisJobs.size).toBe(1);

      const docAfterW2 = await outboxStore.findOne({ opId: 'op-lease-exp-dup-1', machineId });
      expect(docAfterW2.status).toBe('queued');
      const worker2JobId = String(docAfterW2.kueJobId);

      // Stalled Worker 1 now resumes, persists Job #1 to Redis, and misses the relayToken CAS.
      releaseWorker1Save();
      await worker1Promise;

      expect(mockFakeRedisJobs.size).toBe(2);
      expect(worker1JobId).not.toBe(worker2JobId);

      const docAfterW1Wake = await outboxStore.findOne({ opId: 'op-lease-exp-dup-1', machineId });
      expect(docAfterW1Wake.status).toBe('queued');
      expect(docAfterW1Wake.kueJobId).toBe(worker2JobId);

      const storedJob1 = mockFakeRedisJobs.get(worker1JobId);
      const storedJob2 = mockFakeRedisJobs.get(worker2JobId);
      assertNoCanaryPskInSerialized(storedJob1);
      assertNoCanaryPskInSerialized(storedJob2);

      const job1 = makeKueJob(machineId, storedJob1.data);
      job1.id = storedJob1.id;
      const job2 = makeKueJob(machineId, storedJob2.data);
      job2.id = storedJob2.id;

      // Deterministically overlap both duplicate Kue jobs in broker; CAS allows <=1 device send.
      let releaseDeviceSend;
      let markSendEntered;
      const sendEntered = new Promise((resolve) => { markSendEntered = resolve; });
      mockDeviceSendMessage.mockImplementationOnce(() => {
        markSendEntered();
        return new Promise((resolve) => { releaseDeviceSend = resolve; });
      });

      const run2 = runWorkerJob(job2);
      await sendEntered;

      const res1 = await runWorkerJob(job1);
      expect(res1.state).toBe('complete');
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

      releaseDeviceSend({ ok: 1, message: 'applied' });
      const res2 = await run2;
      expect(res2.state).toBe('complete');

      expect(mockFakeRedisJobs.size).toBe(2);
      expect(mockDeviceSendMessage.mock.calls.length).toBeLessThanOrEqual(1);
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

      const finalDoc = await outboxStore.findOne({ opId: 'op-lease-exp-dup-1', machineId });
      expect(finalDoc.status).toBe('completed');
      expect(finalDoc.dispatchToken).toBeNull();
      expect(finalDoc.relayToken).toBeNull();
      expect(finalDoc.relayLeaseExpiresAt).toBeNull();
      expect(finalDoc.nextEnqueueAt).toBeNull();
    });

  test('completed-before-retry skips duplicate enqueue and clears dangling relay state',
    async () => {
      mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'applied' });
      const t0 = new Date('2026-12-07T13:20:00.000Z');

      // Variant A: lost ACK records backoff on pending_enqueue, then broker completes Job #1
      // BEFORE the retry tick runs.
      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        opId: 'op-completed-before-retry-a',
        revision: 1,
        action: 'reprovision',
        now: t0
      });

      let jobA1Id = null;
      saveHook = (job) => {
        jobA1Id = String(job.id);
        mockFakeRedisJobs.set(jobA1Id, JSON.parse(JSON.stringify({
          id: job.id,
          type: job.type,
          data: job.data
        })));
        return Promise.reject(new Error('ETIMEDOUT lost ACK variant A'));
      };

      const failA = await relayPendingEnqueues({
        store: outboxStore,
        queue: deviceQueues,
        now: t0,
        baseBackoffMs: 2000
      });
      expect(failA.enqueueFailed).toBe(1);
      expect(mockFakeRedisJobs.size).toBe(1);

      const pendingA = await outboxStore.findOne({
        opId: 'op-completed-before-retry-a',
        machineId
      });
      expect(pendingA.status).toBe('pending_enqueue');
      expect(pendingA.nextEnqueueAt).toBeTruthy();

      // Broker consumes persisted Job #1 BEFORE retry window opens.
      const storedA1 = mockFakeRedisJobs.get(jobA1Id);
      const jobA1 = makeKueJob(machineId, storedA1.data);
      jobA1.id = storedA1.id;
      const brokerA = await runWorkerJob(jobA1);
      expect(brokerA.state).toBe('complete');
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

      const completedA = await outboxStore.findOne({
        opId: 'op-completed-before-retry-a',
        machineId
      });
      expect(completedA.status).toBe('completed');
      expect(completedA.relayToken).toBeNull();
      expect(completedA.relayLeaseExpiresAt).toBeNull();
      expect(completedA.nextEnqueueAt).toBeNull();

      // Scheduled retry after nextEnqueueAt must skip and enqueue 0 additional Kue jobs.
      saveHook = null;
      const retryA = await relayPendingEnqueues({
        store: outboxStore,
        queue: deviceQueues,
        now: new Date(pendingA.nextEnqueueAt.getTime() + 100)
      });
      expect(retryA.scanned).toBe(0);
      expect(retryA.enqueued).toBe(0);
      expect(mockFakeRedisJobs.size).toBe(1);
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

      // Variant B: broker consumes and completes Job #1 WHILE Worker 1's lost-ACK error is still
      // in-flight (before enqueueFromOutbox's catch block executes store.updateOne).
      mockFakeRedisJobs.clear();
      mockDeviceSendMessage.mockClear();
      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        opId: 'op-completed-before-retry-b',
        revision: 2,
        action: 'reprovision',
        now: new Date(t0.getTime() + 5000)
      });

      let rejectWorkerB;
      let jobB1Id = null;
      const jobB1Persisted = new Promise((resolve) => {
        const markPersisted = resolve;
        saveHook = (job) => {
          jobB1Id = String(job.id);
          mockFakeRedisJobs.set(jobB1Id, JSON.parse(JSON.stringify({
            id: job.id,
            type: job.type,
            data: job.data
          })));
          markPersisted();
          return new Promise((_resolve, reject) => { rejectWorkerB = reject; });
        };
      });

      const workerBPromise = relayPendingEnqueues({
        store: outboxStore,
        queue: deviceQueues,
        now: new Date(t0.getTime() + 5000),
        relayLeaseMs: 5000,
        baseBackoffMs: 2000
      });
      await jobB1Persisted;

      // Broker completes Job #1 while Worker 1 still holds relayToken on pending_enqueue.
      const storedB1 = mockFakeRedisJobs.get(jobB1Id);
      const jobB1 = makeKueJob(machineId, storedB1.data);
      jobB1.id = storedB1.id;
      const brokerB = await runWorkerJob(jobB1);
      expect(brokerB.state).toBe('complete');
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

      // Now Worker 1's lost-ACK rejection unwinds; failureFilter CAS must NOT clobber completed.
      rejectWorkerB(new Error('ETIMEDOUT lost ACK variant B'));
      const workerBRes = await workerBPromise;
      expect(workerBRes.enqueueFailed).toBe(1);

      const completedB = await outboxStore.findOne({
        opId: 'op-completed-before-retry-b',
        machineId
      });
      expect(completedB.status).toBe('completed');
      expect(completedB.relayToken).toBeNull();
      expect(completedB.relayLeaseExpiresAt).toBeNull();
      expect(completedB.nextEnqueueAt).toBeNull();
      expect(completedB.lastEnqueueError).toBe('');

      saveHook = null;
      const retryB = await relayPendingEnqueues({
        store: outboxStore,
        queue: deviceQueues,
        now: new Date(t0.getTime() + 20000)
      });
      expect(retryB.scanned).toBe(0);
      expect(retryB.enqueued).toBe(0);
      expect(mockFakeRedisJobs.size).toBe(1);
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
    });

  test('updateSyncState callback failure after job.save creates 2 Kue jobs on retry but <=1 send',
    async () => {
      mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'applied' });
      const t0 = new Date('2026-12-07T13:30:00.000Z');

      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        side: 'deviceA',
        opId: 'op-cb-fail-1',
        revision: 1,
        action: 'reprovision',
        intent: { targetUsePrivateEndpoints: true },
        now: t0
      });

      // Real DeviceQueues.addJob persists Job #1 via job.save(), then invokes updateSyncState().
      // Fail the callback on the 1st enqueue attempt and succeed on the 2nd attempt.
      let syncStateCalls = 0;
      deviceQueues.registerUpdateSyncMethod(async () => {
        syncStateCalls += 1;
        if (syncStateCalls === 1) {
          throw new Error('updateSyncState callback DB failure');
        }
      });

      const firstAttempt = await relayPendingEnqueues({
        store: outboxStore,
        queue: deviceQueues,
        now: t0,
        baseBackoffMs: 2000
      });
      expect(firstAttempt.enqueued).toBe(0);
      expect(firstAttempt.enqueueFailed).toBe(1);
      expect(syncStateCalls).toBe(1);
      expect(mockFakeRedisJobs.size).toBe(1);

      const job1Id = Array.from(mockFakeRedisJobs.keys())[0];
      const docAfterCbFail = await outboxStore.findOne({ opId: 'op-cb-fail-1', machineId });
      expect(docAfterCbFail.status).toBe('pending_enqueue');
      expect(docAfterCbFail.enqueueAttempts).toBe(1);
      expect(docAfterCbFail.kueJobId).toBeNull();
      expect(docAfterCbFail.lastEnqueueError).toMatch(/updateSyncState callback DB failure/);
      expect(docAfterCbFail.nextEnqueueAt).toBeTruthy();

      // Retry after backoff succeeds and persists Job #2 -> Redis now contains 2 duplicate jobs.
      const retryAttempt = await relayPendingEnqueues({
        store: outboxStore,
        queue: deviceQueues,
        now: new Date(docAfterCbFail.nextEnqueueAt.getTime() + 50)
      });
      expect(retryAttempt.enqueued).toBe(1);
      expect(retryAttempt.enqueueFailed).toBe(0);
      expect(syncStateCalls).toBe(2);
      expect(mockFakeRedisJobs.size).toBe(2);

      const docQueued = await outboxStore.findOne({ opId: 'op-cb-fail-1', machineId });
      expect(docQueued.status).toBe('queued');
      const job2Id = String(docQueued.kueJobId);
      expect(job2Id).not.toBe(job1Id);

      const storedJob1 = mockFakeRedisJobs.get(job1Id);
      const storedJob2 = mockFakeRedisJobs.get(job2Id);
      assertNoCanaryPskInSerialized(storedJob1);
      assertNoCanaryPskInSerialized(storedJob2);

      const job1 = makeKueJob(machineId, storedJob1.data);
      job1.id = storedJob1.id;
      const job2 = makeKueJob(machineId, storedJob2.data);
      job2.id = storedJob2.id;

      // Both Job #1 (from failed updateSyncState callback) and Job #2 (from retry) hit broker.
      const [res1, res2] = await Promise.all([runWorkerJob(job1), runWorkerJob(job2)]);
      expect(res1.state).toBe('complete');
      expect(res2.state).toBe('complete');
      expect(mockFakeRedisJobs.size).toBe(2);
      expect(mockDeviceSendMessage.mock.calls.length).toBeLessThanOrEqual(1);
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

      const finalDoc = await outboxStore.findOne({ opId: 'op-cb-fail-1', machineId });
      expect(finalDoc.status).toBe('completed');

      // Also verify that if Job #1 hits a post-send Send Timeout (marking ambiguous + barrier),
      // duplicate Job #2 still loses broker claim CAS and makes 0 additional sends (total <= 1).
      mockFakeRedisJobs.clear();
      mockDeviceSendMessage.mockReset();
      const timeoutErr = new Error('Send Timeout');
      timeoutErr.type = 'timeout';
      mockDeviceSendMessage.mockRejectedValueOnce(timeoutErr);

      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        side: 'deviceA',
        opId: 'op-cb-fail-timeout-2',
        revision: 2,
        action: 'reprovision',
        now: new Date(t0.getTime() + 10000)
      });

      let cbCalls2 = 0;
      deviceQueues.registerUpdateSyncMethod(async () => {
        cbCalls2 += 1;
        if (cbCalls2 === 1) {
          throw new Error('updateSyncState transient error');
        }
      });

      const f1 = await relayPendingEnqueues({
        store: outboxStore,
        queue: deviceQueues,
        now: new Date(t0.getTime() + 10000),
        baseBackoffMs: 1000
      });
      expect(f1.enqueueFailed).toBe(1);
      expect(mockFakeRedisJobs.size).toBe(1);
      const tJob1Id = Array.from(mockFakeRedisJobs.keys())[0];

      const f2 = await relayPendingEnqueues({
        store: outboxStore,
        queue: deviceQueues,
        now: new Date(t0.getTime() + 12000)
      });
      expect(f2.enqueued).toBe(1);
      expect(mockFakeRedisJobs.size).toBe(2);

      const doc2Queued = await outboxStore.findOne({ opId: 'op-cb-fail-timeout-2', machineId });
      const tJob2Id = String(doc2Queued.kueJobId);
      const tStored1 = mockFakeRedisJobs.get(tJob1Id);
      const tStored2 = mockFakeRedisJobs.get(tJob2Id);
      const tJob1 = makeKueJob(machineId, tStored1.data);
      tJob1.id = tStored1.id;
      const tJob2 = makeKueJob(machineId, tStored2.data);
      tJob2.id = tStored2.id;

      const tRes1 = await runWorkerJob(tJob1);
      expect(tRes1.state).toBe('failed');
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

      const docAmbiguous = await outboxStore.findOne({ opId: 'op-cb-fail-timeout-2', machineId });
      expect(docAmbiguous.status).toBe('ambiguous');
      expect(docAmbiguous.requiresSyncBarrier).toBe(true);

      const tRes2 = await runWorkerJob(tJob2);
      expect(tRes2.state).toBe('complete');
      expect(mockFakeRedisJobs.size).toBe(2);
      expect(mockDeviceSendMessage.mock.calls.length).toBeLessThanOrEqual(1);
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
    });

  test(
    'OutboxRelayWorker.stop awaits in-flight cycle, refuses new cycles, stops before next ' +
    'batch item, and reports stopped only after DB write finishes',
    async () => {
      const t0 = new Date('2026-12-08T01:00:00.000Z');
      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: 'tun-drain-1',
        machineId,
        opId: 'op-drain-graceful-1',
        revision: 1,
        action: 'reprovision',
        now: t0
      });
      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: 'tun-drain-2',
        machineId,
        opId: 'op-drain-graceful-2',
        revision: 1,
        action: 'reprovision',
        now: new Date(t0.getTime() + 10)
      });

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
        requireIsolatedLoopback: true,
        intervalMs: 60000
      });

      expect(worker.start()).toBe(true);

      let releaseSave;
      let markSaveEntered;
      const saveEntered = new Promise((resolve) => { markSaveEntered = resolve; });
      saveHook = () => {
        markSaveEntered();
        return new Promise((resolve) => { releaseSave = resolve; });
      };

      const cyclePromise = worker.runOnce({ now: t0 });
      await saveEntered;

      let stopSettled = false;
      const stopPromise = worker.stop({ drainTimeoutMs: 5000 }).then((res) => {
        stopSettled = true;
        return res;
      });

      // Flush microtasks: stop must STILL be waiting on the in-flight cycle
      await Promise.resolve();
      await Promise.resolve();
      expect(stopSettled).toBe(false);
      expect(worker.handle).toBeNull();
      expect(worker.isStopped()).toBe(false);

      // New cycles must be refused while draining
      const refusedRun = await worker.runOnce({ now: t0 });
      expect(refusedRun).toEqual({ skipped: true, reason: 'stopping' });

      // Release in-flight enqueue/DB write so graceful drain completes
      saveHook = null;
      releaseSave();

      const [cycleRes, stopRes] = await Promise.all([cyclePromise, stopPromise]);
      expect(cycleRes.relay.enqueued).toBe(1);
      expect(stopRes).toMatchObject({
        stopped: true,
        drained: true,
        timedOut: false,
        hadInFlight: true,
        inFlight: false
      });
      expect(worker.isStopped()).toBe(true);

      // Doc 1 finished cleanly; Doc 2 was NOT claimed after stop was requested
      const doc1 = await outboxStore.findOne({ opId: 'op-drain-graceful-1', machineId });
      const doc2 = await outboxStore.findOne({ opId: 'op-drain-graceful-2', machineId });
      expect(doc1.status).toBe('queued');
      expect(doc1.relayToken).toBeNull();
      expect(doc2.status).toBe('pending_enqueue');
      expect(doc2.relayToken).toBeNull();
    });

  test(
    'OutboxRelayWorker.stop force-timeout does NOT falsely claim stopped and preserves leased ' +
    'state for safe recovery while DB write is ongoing',
    async () => {
      jest.useFakeTimers();
      try {
        const t0 = new Date('2026-12-08T01:10:00.000Z');
        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: 'tun-timeout-1',
          machineId,
          opId: 'op-drain-timeout-1',
          revision: 1,
          action: 'reprovision',
          now: t0
        });

        const enabledConfigs = {
          get: (k) => ({
            brokerPreDispatchFenceEnabled: true,
            brokerOutboxRelayEnabled: true,
            mongoUrl: 'mongodb://127.0.0.1:27099/flexi_outbox_test'
          }[k])
        };
        const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

        const worker = new OutboxRelayWorker({
          configs: enabledConfigs,
          store: outboxStore,
          queue: deviceQueues,
          requireIsolatedLoopback: true,
          intervalMs: 60000,
          relayLeaseMs: 30000,
          logger: mockLogger
        });

        expect(worker.start()).toBe(true);

        // Pause inside store.updateOne (after queue.addJob) to simulate an ongoing DB write
        // with uncertain dispatch/enqueue persistence
        let releaseDbWrite;
        let markDbWriteEntered;
        const dbWriteEntered = new Promise((resolve) => { markDbWriteEntered = resolve; });
        const origUpdateOne = outboxStore.updateOne.bind(outboxStore);
        outboxStore.updateOne = async (...args) => {
          markDbWriteEntered();
          await new Promise((resolve) => { releaseDbWrite = resolve; });
          return origUpdateOne(...args);
        };

        const cyclePromise = worker.runOnce({ now: t0 });
        await dbWriteEntered;

        const stopPromise = worker.stop({ drainTimeoutMs: 500 });
        await jest.advanceTimersByTimeAsync(500);
        const stopRes = await stopPromise;

        // Must NOT falsely claim stopped while DB write is still ongoing
        expect(stopRes).toMatchObject({
          stopped: false,
          drained: false,
          timedOut: true,
          hadInFlight: true,
          inFlight: true
        });
        expect(worker.isStopped()).toBe(false);
        expect(worker.running).toBe(true);
        expect(mockLogger.warn).toHaveBeenCalled();

        // Leased state MUST be preserved (not cleared/abandoned) on force timeout
        const docDuringHang = await outboxStore.findOne({ opId: 'op-drain-timeout-1', machineId });
        expect(docDuringHang.status).toBe('pending_enqueue');
        expect(docDuringHang.relayToken).toBeTruthy();
        expect(docDuringHang.relayLeaseExpiresAt).toEqual(new Date(t0.getTime() + 30000));

        // While still in-flight after timeout, new cycles and restart must be refused
        expect(await worker.runOnce({ now: t0 })).toEqual({ skipped: true, reason: 'stopping' });
        expect(worker.start()).toBe(false);

        // A competing relay before lease expiry cannot touch the preserved leased record
        const beforeExpiry = await relayPendingEnqueues({
          store: outboxStore,
          queue: deviceQueues,
          now: new Date(t0.getTime() + 15000)
        });
        expect(beforeExpiry.scanned).toBe(0);

        // Once the hung DB write finally settles, worker transitions cleanly to stopped
        releaseDbWrite();
        await cyclePromise;
        expect(worker.isStopped()).toBe(true);
        expect(worker.running).toBe(false);

        const docAfterSettle = await outboxStore.findOne({ opId: 'op-drain-timeout-1', machineId });
        expect(docAfterSettle.status).toBe('queued');
      } finally {
        jest.useRealTimers();
      }
    });

  test(
    'OutboxRelayWorker handles reentrant start/stop cleanly during drain, after clean stop, ' +
    'and after force timeout',
    async () => {
      jest.useFakeTimers();
      try {
        const t0 = new Date('2026-12-08T01:20:00.000Z');
        await createDurableIntent({
          store: outboxStore,
          org: orgId,
          entityType: 'tunnel',
          entityId: 'tun-reentrant-1',
          machineId,
          opId: 'op-reentrant-1',
          revision: 1,
          action: 'reprovision',
          now: t0
        });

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
          requireIsolatedLoopback: true,
          intervalMs: 60000
        });

        // Idempotent start
        expect(worker.start()).toBe(true);
        expect(worker.start()).toBe(true);
        expect(jest.getTimerCount()).toBe(1);

        let releaseSave;
        let markSaveEntered;
        const saveEntered = new Promise((resolve) => { markSaveEntered = resolve; });
        saveHook = () => {
          markSaveEntered();
          return new Promise((resolve) => { releaseSave = resolve; });
        };

        const cyclePromise = worker.runOnce({ now: t0 });
        await saveEntered;

        // Reentrant concurrent stop() calls coalesce on the single drain
        const stopP1 = worker.stop({ drainTimeoutMs: 5000 });
        const stopP2 = worker.stop({ drainTimeoutMs: 5000 });

        // Reentrant start() during active drain MUST be refused and create zero interval timers
        expect(worker.start()).toBe(false);
        expect(worker.handle).toBeNull();

        saveHook = null;
        releaseSave();
        await cyclePromise;

        const [res1, res2] = await Promise.all([stopP1, stopP2]);
        expect(res1).toMatchObject({ stopped: true, drained: true, timedOut: false });
        expect(res2).toEqual(res1);
        expect(worker.isStopped()).toBe(true);
        expect(jest.getTimerCount()).toBe(0);

        // After clean stop finishes, start() cleanly restarts the worker and allows new cycles
        expect(worker.start()).toBe(true);
        expect(jest.getTimerCount()).toBe(1);

        const nextCycle = await worker.runOnce({ now: new Date(t0.getTime() + 1000) });
        expect(nextCycle.skipped).toBeUndefined();

        const finalStop = await worker.stop();
        expect(finalStop).toMatchObject({
          stopped: true,
          drained: true,
          timedOut: false,
          hadInFlight: false,
          inFlight: false
        });
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });
});
