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
      if (forceNextSaveError) {
        const err = forceNextSaveError;
        forceNextSaveError = null;
        if (typeof cb === 'function') cb(err);
        return job;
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
        return job;
      }
      mockFakeRedisJobs.set(String(job.id), JSON.parse(JSON.stringify({
        id: job.id,
        type: job.type,
        data: job.data
      })));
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
      const stored = mockFakeRedisJobs.get(String(id));
      if (!stored) return cb(new Error(`job "${id}" doesnt exist`));
      return cb(null, stored);
    })
  }
}));

jest.mock('../configs', () => () => ({
  get: (key) => {
    if (key === 'brokerPreDispatchFenceEnabled') return mockFenceEnabled;
    return {
      kuePrefix: 'testq',
      redisUrl: 'redis://127.0.0.1:6379',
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
const deviceQueues = require('../utils/deviceQueue')('testq', 'redis://127.0.0.1:6379');
const DeviceDispatchOutbox = require('../models/deviceDispatchOutbox');
const {
  assertMetadataOnlyPayload,
  buildMetadataOnlyJobPayload,
  clearSyncBarrier,
  createDurableIntent,
  enqueueFromOutbox
} = require('../broker/dispatchOutbox');
const preDispatchFence = require('../broker/preDispatchFence');

// Minimal faithful in-memory Mongo CAS harness for DeviceDispatchOutbox
function createInMemoryOutboxStore () {
  const docs = [];

  const matches = (doc, filter = {}) => {
    for (const [k, cond] of Object.entries(filter)) {
      const actual = doc[k];
      if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
        if ('$in' in cond && !cond.$in.includes(actual)) return false;
        if ('$gt' in cond && !(actual > cond.$gt)) return false;
        if ('$lt' in cond && !(actual < cond.$lt)) return false;
        if ('$ne' in cond && actual === cond.$ne) return false;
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
        status: 'pending_enqueue',
        kueJobId: null,
        enqueueAttempts: 0,
        lastEnqueueError: '',
        dispatchToken: null,
        dispatchLeaseExpiresAt: null,
        dispatchedAt: null,
        completedAt: null,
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

describe('Phase 1: Broker pre-dispatch fence, metadata-only Kue payload & outbox', () => {
  const orgId = '507f1f77bcf86cd799439001';
  const tunnelId = '507f1f77bcf86cd799439301';
  const machineId = '11111111-2222-3333-4444-555555555555';

  let outboxStore;
  let tunnelSecretStore;

  beforeEach(async () => {
    mockFakeRedisJobs.clear();
    nextKueJobId = 1;
    forceNextSaveError = null;
    mockFenceEnabled = true;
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
    preDispatchFence.resetRuntime();
  });

  test('feature flag brokerPreDispatchFenceEnabled defaults to OFF (false) in real configs', () => {
    const savedEnv = process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED;
    delete process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED;
    try {
      let realDefault;
      jest.isolateModules(() => {
        jest.unmock('../configs');
        const realConfigs = require('../configs')('testing');
        realDefault = realConfigs.get('brokerPreDispatchFenceEnabled', 'boolean');
      });
      expect(realDefault).toBe(false);
    } finally {
      if (savedEnv !== undefined) {
        process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED = savedEnv;
      }
    }
  });

  test('flag OFF keeps legacy jobs unchanged and fails fenced jobs closed', async () => {
    mockFenceEnabled = false;
    mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'ok', 'router-cfg-hash': 'abc' });

    // Legacy job executes normally
    const legacyJob = await deviceQueues.addJob(
      machineId,
      'admin',
      orgId,
      { tasks: [{ entity: 'agent', message: 'modify-device', params: { name: 'edge1' } }] },
      { method: 'modify', data: {} }
    );
    const legacyRes = await runWorkerJob(legacyJob);
    expect(legacyRes.state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

    // Fenced job fails closed without calling deviceSendMessage
    mockDeviceSendMessage.mockClear();
    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      side: 'deviceA',
      opId: 'op-flag-off',
      revision: 1,
      action: 'reprovision'
    });
    const fencedJob = await enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-flag-off',
      machineId,
      org: orgId,
      username: 'admin'
    });
    const fencedRes = await runWorkerJob(fencedJob);
    expect(fencedRes.state).toBe('failed');
    expect(mockDeviceSendMessage).not.toHaveBeenCalled();
  });

  test('no PSK in Redis job; broker hydrates in memory only without Redis writes', async () => {
    mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'applied' });

    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      side: 'deviceA',
      opId: 'op-psk-1',
      revision: 1,
      action: 'reprovision',
      intent: { targetUsePrivateEndpoints: true }
    });

    const kueJob = await enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-psk-1',
      machineId,
      org: orgId,
      username: 'admin'
    });

    // Verify Redis/Kue job is strictly metadata-only BEFORE dispatch
    const storedBefore = mockFakeRedisJobs.get(String(kueJob.id));
    expect(storedBefore).toBeDefined();
    expect(storedBefore.data.message.fence).toEqual({
      version: 1,
      opId: 'op-psk-1',
      revision: 1,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      side: 'deviceA',
      action: 'reprovision'
    });
    expect(storedBefore.data.message.tasks).toBeUndefined();
    assertNoCanaryPskInSerialized(storedBefore);

    // Dispatch through real broker + sendMsg -> deviceSendMessage
    const res = await runWorkerJob(kueJob);
    expect(res.state).toBe('complete');

    // Hydrated PSK reached deviceSendMessage in memory
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
    const sentMsg = mockDeviceSendMessage.mock.calls[0][2];
    expect(sentMsg.message).toBe('add-tunnel');
    expect(sentMsg.params.ipsec['local-sa']['crypto-key']).toBe(CANARY_PSKS.key1);
    expect(sentMsg.params.ipsec['local-sa']['integr-key']).toBe(CANARY_PSKS.key2);
    expect(sentMsg.params.ipsec['remote-sa']['crypto-key']).toBe(CANARY_PSKS.key3);
    expect(sentMsg.params.ipsec['remote-sa']['integr-key']).toBe(CANARY_PSKS.key4);

    // Redis job and in-memory job.data remain strictly free of PSKs and tasks AFTER dispatch
    assertNoCanaryPskInSerialized(kueJob.data);
    expect(kueJob.data.message.tasks).toBeUndefined();
    const storedAfter = mockFakeRedisJobs.get(String(kueJob.id));
    if (storedAfter) {
      assertNoCanaryPskInSerialized(storedAfter);
    }

    // Outbox transitioned to completed and live sync was not altered
    const record = await outboxStore.findOne({ opId: 'op-psk-1', machineId });
    expect(record.status).toBe('completed');
    expect(mockUpdateSyncStatus).not.toHaveBeenCalled();

    // Validator fails closed if anyone tries to place PSKs or tasks in Kue payload
    expect(() => assertMetadataOnlyPayload({
      fence: { opId: 'x', revision: 1 },
      tasks: [{ params: { 'crypto-key': CANARY_PSKS.key1 } }]
    })).toThrow();
    expect(() => assertMetadataOnlyPayload({
      fence: { opId: 'x', revision: 1 },
      tunnelKeys: { key1: CANARY_PSKS.key1 }
    })).toThrow();
  });

  test('stale Kue job (superseded revision) never calls deviceSendMessage', async () => {
    mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'applied' });

    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-rev-1',
      revision: 1,
      action: 'reprovision'
    });
    const staleJob = await enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-rev-1',
      machineId,
      org: orgId,
      username: 'admin'
    });

    // Newer revision 2 supersedes revision 1 in Mongo before staleJob is processed
    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-rev-2',
      revision: 2,
      action: 'rollback'
    });
    const freshJob = await enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-rev-2',
      machineId,
      org: orgId,
      username: 'admin'
    });

    const staleRes = await runWorkerJob(staleJob);
    expect(staleRes.state).toBe('complete');
    expect(mockDeviceSendMessage).not.toHaveBeenCalled();

    const rev1Doc = await outboxStore.findOne({ opId: 'op-rev-1', machineId });
    expect(rev1Doc.status).toBe('superseded');

    const freshRes = await runWorkerJob(freshJob);
    expect(freshRes.state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
    const rev2Doc = await outboxStore.findOne({ opId: 'op-rev-2', machineId });
    expect(rev2Doc.status).toBe('completed');
  });

  test('stale job skips deviceSendMessage in crash window before supersede', async () => {
    mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'applied' });

    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-crash-1',
      revision: 1,
      action: 'reprovision'
    });
    const staleJob = await enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-crash-1',
      machineId,
      org: orgId,
      username: 'admin'
    });

    // Simulate crash after inserting rev 2 directly before superseding rev 1
    await outboxStore.create({
      opId: 'op-crash-2',
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      side: 'single',
      revision: 2,
      action: 'rollback',
      status: 'pending_enqueue',
      intent: {}
    });

    const staleRes = await runWorkerJob(staleJob);
    expect(staleRes.state).toBe('complete');
    expect(mockDeviceSendMessage).not.toHaveBeenCalled();

    const rev1Doc = await outboxStore.findOne({ opId: 'op-crash-1', machineId });
    expect(rev1Doc.status).toBe('stale_rejected');
  });

  test('duplicate jobs (concurrent/sequential) call deviceSendMessage once', async () => {
    let resolveFirstSend;
    mockDeviceSendMessage.mockImplementationOnce(() => new Promise((resolve) => {
      resolveFirstSend = resolve;
    }));

    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-dup-1',
      revision: 1,
      action: 'reprovision'
    });

    const job1 = await enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-dup-1',
      machineId,
      org: orgId,
      username: 'admin'
    });

    // Duplicate Kue job carrying the exact same opId and revision
    const dupPayload = buildMetadataOnlyJobPayload({
      opId: 'op-dup-1',
      revision: 1,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      side: 'single',
      action: 'reprovision'
    });
    const dupJobConcurrent = await deviceQueues.addJob(
      machineId,
      'admin',
      orgId,
      dupPayload,
      { method: 'fencedOutbox', data: {} }
    );
    const dupJobAfterComplete = await deviceQueues.addJob(
      machineId,
      'admin',
      orgId,
      dupPayload,
      { method: 'fencedOutbox', data: {} }
    );

    // Start job1 (hangs inside deviceSendMessage while in 'dispatching')
    const p1 = runWorkerJob(job1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

    // Concurrent duplicate must lose Mongo CAS and NOT call deviceSendMessage
    const rConcurrent = await runWorkerJob(dupJobConcurrent);
    expect(rConcurrent.state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

    // Finish job1
    resolveFirstSend({ ok: 1, message: 'done' });
    const r1 = await p1;
    expect(r1.state).toBe('complete');

    // Sequential duplicate after completion must also NOT call deviceSendMessage
    const rAfter = await runWorkerJob(dupJobAfterComplete);
    expect(rAfter.state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
  });

  test('Mongo intent survives enqueue failure and dispatches after recovery', async () => {
    mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'recovered' });

    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-survive-1',
      revision: 1,
      action: 'reprovision',
      intent: { targetUsePrivateEndpoints: true }
    });

    // Simulate Redis failure during Kue job.save()
    forceNextSaveError = new Error('ECONNREFUSED redis unavailable');

    await expect(enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-survive-1',
      machineId,
      org: orgId,
      username: 'admin'
    })).rejects.toMatchObject({
      intentPersisted: true,
      opId: 'op-survive-1',
      revision: 1
    });

    // Redis has no job, but Mongo outbox intent survived intact
    expect(mockFakeRedisJobs.size).toBe(0);
    const survived = await outboxStore.findOne({ opId: 'op-survive-1', machineId });
    expect(survived).toMatchObject({
      opId: 'op-survive-1',
      revision: 1,
      status: 'pending_enqueue',
      kueJobId: null,
      enqueueAttempts: 1
    });
    expect(survived.lastEnqueueError).toContain('ECONNREFUSED');

    // Redis recovers -> relay enqueues from surviving Mongo intent and broker dispatches cleanly
    const recoveredJob = await enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-survive-1',
      machineId,
      org: orgId,
      username: 'admin'
    });
    const queuedDoc = await outboxStore.findOne({ opId: 'op-survive-1', machineId });
    expect(queuedDoc.status).toBe('queued');
    expect(queuedDoc.enqueueAttempts).toBe(2);
    expect(queuedDoc.kueJobId).toBe(String(recoveredJob.id));
    assertNoCanaryPskInSerialized(mockFakeRedisJobs.get(String(recoveredJob.id)));

    const res = await runWorkerJob(recoveredJob);
    expect(res.state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
    const completedDoc = await outboxStore.findOne({ opId: 'op-survive-1', machineId });
    expect(completedDoc.status).toBe('completed');
  });

  test('first-task Send Timeout marks ambiguous with barrier and blocks next rev', async () => {
    mockDeviceSendMessage
      .mockRejectedValueOnce(new Error('Send Timeout'))
      .mockResolvedValueOnce({ ok: 1, message: 'applied-after-reconcile' });

    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-timeout-1',
      revision: 1,
      action: 'reprovision'
    });
    const job1 = await enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-timeout-1',
      machineId,
      org: orgId,
      username: 'admin'
    });

    const r1 = await runWorkerJob(job1);
    expect(r1.state).toBe('failed');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

    const ambiguousDoc = await outboxStore.findOne({ opId: 'op-timeout-1', machineId });
    expect(ambiguousDoc.status).toBe('ambiguous');
    expect(ambiguousDoc.requiresSyncBarrier).toBe(true);
    expect(ambiguousDoc.completedTaskCount).toBe(0);
    expect(ambiguousDoc.totalTaskCount).toBe(1);
    expect(ambiguousDoc.dispatchToken).toBeNull();
    expect(ambiguousDoc.dispatchLeaseExpiresAt).toBeNull();
    expect(ambiguousDoc.lastError).toContain('Send Timeout');

    // Redelivery of the same opId must NOT blindly replay after post-socket timeout
    const replayJob = await deviceQueues.addJob(
      machineId,
      'admin',
      orgId,
      buildMetadataOnlyJobPayload({
        opId: 'op-timeout-1',
        revision: 1,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        side: 'single',
        action: 'reprovision'
      }),
      { method: 'fencedOutbox', data: {} }
    );
    const rReplay = await runWorkerJob(replayJob);
    expect(rReplay.state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

    // Next revision must be blocked until reconciliation clears the sync barrier
    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-timeout-2',
      revision: 2,
      action: 'rollback'
    });
    const job2 = await enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-timeout-2',
      machineId,
      org: orgId,
      username: 'admin'
    });

    const blockedRev2 = await runWorkerJob(job2);
    expect(blockedRev2.state).toBe('failed');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
    const rev2Queued = await outboxStore.findOne({ opId: 'op-timeout-2', machineId });
    expect(rev2Queued.status).toBe('queued');

    // Clearing sync barrier permits next revision to proceed
    await clearSyncBarrier({
      store: outboxStore,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId
    });
    const reconciledRev1 = await outboxStore.findOne({ opId: 'op-timeout-1', machineId });
    expect(reconciledRev1.requiresSyncBarrier).toBe(false);
    expect(reconciledRev1.syncBarrierClearedAt).toBeTruthy();

    const allowedRev2 = await runWorkerJob(job2);
    expect(allowedRev2.state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(2);
    const rev2Completed = await outboxStore.findOne({ opId: 'op-timeout-2', machineId });
    expect(rev2Completed.status).toBe('completed');
  });

  test('first-task generic post-send error marks ambiguous and blocks next rev', async () => {
    preDispatchFence.configureRuntime({
      outboxStore,
      hydrators: {
        tunnel: async (record) => [
          { entity: 'agent', message: 'remove-tunnel', params: { tunnelId: record.entityId } },
          { entity: 'agent', message: 'add-tunnel', params: { tunnelId: record.entityId } }
        ]
      }
    });

    mockDeviceSendMessage
      .mockRejectedValueOnce(new Error('ECONNRESET waiting for device ACK'))
      .mockResolvedValue({ ok: 1, message: 'applied-after-reconcile' });

    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-postsend-1',
      revision: 1,
      action: 'reprovision'
    });
    const job1 = await enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-postsend-1',
      machineId,
      org: orgId,
      username: 'admin'
    });

    const attempt1 = await runWorkerJob(job1);
    expect(attempt1.state).toBe('failed');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

    const ambiguousDoc = await outboxStore.findOne({ opId: 'op-postsend-1', machineId });
    expect(ambiguousDoc.status).toBe('ambiguous');
    expect(ambiguousDoc.requiresSyncBarrier).toBe(true);
    expect(ambiguousDoc.completedTaskCount).toBe(0);
    expect(ambiguousDoc.totalTaskCount).toBe(2);
    expect(ambiguousDoc.dispatchToken).toBeNull();
    expect(ambiguousDoc.dispatchLeaseExpiresAt).toBeNull();
    expect(ambiguousDoc.lastError).toContain('ECONNRESET waiting for device ACK');

    // Replay of opId 1 must not resend
    const replayRes = await runWorkerJob(job1);
    expect(replayRes.state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

    // Next revision must remain blocked until sync barrier is cleared
    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-postsend-2',
      revision: 2,
      action: 'reprovision'
    });
    const job2 = await enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-postsend-2',
      machineId,
      org: orgId,
      username: 'admin'
    });

    const blockedRev2 = await runWorkerJob(job2);
    expect(blockedRev2.state).toBe('failed');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
    const rev2StillQueued = await outboxStore.findOne({ opId: 'op-postsend-2', machineId });
    expect(rev2StillQueued.status).toBe('queued');

    // Reconciling via clearSyncBarrier unblocks rev 2
    await clearSyncBarrier({
      store: outboxStore,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId
    });
    const afterClear = await runWorkerJob(job2);
    expect(afterClear.state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(3);
    const rev2Done = await outboxStore.findOne({ opId: 'op-postsend-2', machineId });
    expect(rev2Done.status).toBe('completed');
  });

  test('pre-socket Socket Connection Error releases claim back to queued without barrier',
    async () => {
      mockDeviceSendMessage
        .mockRejectedValueOnce(new Error('Socket Connection Error'))
        .mockResolvedValueOnce({ ok: 1, message: 'delivered-on-reconnect' });

      await createDurableIntent({
        store: outboxStore,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        opId: 'op-sock-1',
        revision: 1,
        action: 'reprovision'
      });
      const job = await enqueueFromOutbox({
        store: outboxStore,
        queue: deviceQueues,
        opId: 'op-sock-1',
        machineId,
        org: orgId,
        username: 'admin'
      });

      const firstAttempt = await runWorkerJob(job);
      expect(firstAttempt.state).toBe('failed');
      const releasedDoc = await outboxStore.findOne({ opId: 'op-sock-1', machineId });
      expect(releasedDoc.status).toBe('queued');
      expect(releasedDoc.requiresSyncBarrier).toBe(false);
      expect(releasedDoc.dispatchToken).toBeNull();
      expect(releasedDoc.dispatchLeaseExpiresAt).toBeNull();

      const retryAttempt = await runWorkerJob(job);
      expect(retryAttempt.state).toBe('complete');
      expect(mockDeviceSendMessage).toHaveBeenCalledTimes(2);
      const finalDoc = await outboxStore.findOne({ opId: 'op-sock-1', machineId });
      expect(finalDoc.status).toBe('completed');
    });

  test('DeviceDispatchOutbox schema validates required fields and revision', () => {
    const valid = new DeviceDispatchOutbox({
      opId: 'op-schema-1',
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      side: 'deviceA',
      revision: 1,
      action: 'reprovision'
    });
    expect(valid.validateSync()).toBeUndefined();

    const invalidRev = new DeviceDispatchOutbox({
      opId: 'op-schema-2',
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      revision: 0,
      action: 'reprovision'
    });
    expect(invalidRev.validateSync()).toBeDefined();
  });

  test('unknown opId or mismatched authoritative revision skips send', async () => {
    mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'ok' });

    const forgedJob = await deviceQueues.addJob(
      machineId,
      'admin',
      orgId,
      buildMetadataOnlyJobPayload({
        opId: 'op-does-not-exist',
        revision: 1,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        side: 'single',
        action: 'reprovision'
      }),
      { method: 'fencedOutbox', data: {} }
    );
    const forgedRes = await runWorkerJob(forgedJob);
    expect(forgedRes.state).toBe('complete');
    expect(mockDeviceSendMessage).not.toHaveBeenCalled();

    // Authoritative provider reports revision 5 while job carries revision 1
    preDispatchFence.configureRuntime({
      outboxStore,
      authoritativeRevisionProvider: async () => ({ revision: 5, opId: 'op-auth-5' }),
      hydrators: {
        tunnel: async () => [{ entity: 'agent', message: 'add-tunnel', params: {} }]
      }
    });

    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-auth-1',
      revision: 1,
      action: 'reprovision'
    });
    const staleAuthJob = await enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-auth-1',
      machineId,
      org: orgId,
      username: 'admin'
    });
    const staleAuthRes = await runWorkerJob(staleAuthJob);
    expect(staleAuthRes.state).toBe('complete');
    expect(mockDeviceSendMessage).not.toHaveBeenCalled();
    const doc = await outboxStore.findOne({ opId: 'op-auth-1', machineId });
    expect(doc.status).toBe('stale_rejected');
  });

  test('post-claim race aborts rev 1 if rev 2 lands concurrently during CAS claim', async () => {
    mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'ok' });

    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-race-1',
      revision: 1,
      action: 'reprovision'
    });
    const raceJob = await enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-race-1',
      machineId,
      org: orgId,
      username: 'admin'
    });

    // Inject rev 2 immediately as rev 1 wins findOneAndUpdate, before post-claim check
    const origFindOneAndUpdate = outboxStore.findOneAndUpdate.bind(outboxStore);
    let injected = false;
    outboxStore.findOneAndUpdate = async (filter, update, opts) => {
      const claimed = await origFindOneAndUpdate(filter, update, opts);
      if (claimed && !injected && claimed.opId === 'op-race-1') {
        injected = true;
        await outboxStore.create({
          opId: 'op-race-2',
          org: orgId,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId,
          side: 'single',
          revision: 2,
          action: 'rollback',
          status: 'pending_enqueue',
          intent: {}
        });
      }
      return claimed;
    };

    const res = await runWorkerJob(raceJob);
    expect(res.state).toBe('complete');
    expect(mockDeviceSendMessage).not.toHaveBeenCalled();
    const doc1 = await outboxStore.findOne({ opId: 'op-race-1', machineId });
    expect(doc1.status).toBe('stale_rejected');
    expect(doc1.dispatchToken).toBeNull();
  });

  test('tainted Redis payload and secret intent fail closed without send', async () => {
    await expect(createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-secret-intent',
      revision: 1,
      action: 'reprovision',
      intent: { tunnelKeys: { key1: CANARY_PSKS.key1 } }
    })).rejects.toThrow(/Sensitive secret key/i);

    const taintedJob = await deviceQueues.addJob(
      machineId,
      'admin',
      orgId,
      {
        fence: {
          version: 1,
          opId: 'op-tainted',
          revision: 1,
          entityType: 'tunnel',
          entityId: tunnelId,
          machineId,
          side: 'single',
          action: 'reprovision'
        },
        tasks: [{ params: { 'crypto-key': CANARY_PSKS.key1 } }]
      },
      { method: 'fencedOutbox', data: {} }
    );

    const res = await runWorkerJob(taintedJob);
    expect(res.state).toBe('failed');
    expect(mockDeviceSendMessage).not.toHaveBeenCalled();
  });

  test('fast broker completion before enqueue CAS never regresses to queued', async () => {
    mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'fast' });

    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-fast-1',
      revision: 1,
      action: 'reprovision'
    });

    const fastQueue = {
      addJob: async (devId, user, org, msg, resp, opts) => {
        const job = await deviceQueues.addJob(devId, user, org, msg, resp, opts);
        // Simulate broker picking up and completing the job before addJob returns to producer
        const res = await runWorkerJob(job);
        expect(res.state).toBe('complete');
        return job;
      }
    };

    await enqueueFromOutbox({
      store: outboxStore,
      queue: fastQueue,
      opId: 'op-fast-1',
      machineId,
      org: orgId,
      username: 'admin'
    });

    const doc = await outboxStore.findOne({ opId: 'op-fast-1', machineId });
    expect(doc.status).toBe('completed');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
  });

  test('post-hydration fence aborts rev 1 if rev 2 lands during hydration', async () => {
    mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'applied' });

    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-hydrate-race-1',
      revision: 1,
      action: 'reprovision'
    });
    const job1 = await enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-hydrate-race-1',
      machineId,
      org: orgId,
      username: 'admin'
    });

    preDispatchFence.configureRuntime({
      outboxStore,
      hydrators: {
        tunnel: async (record) => {
          // Simulate rev 2 landing in Mongo while rev 1 is asynchronously hydrating
          await outboxStore.create({
            opId: 'op-hydrate-race-2',
            org: orgId,
            entityType: 'tunnel',
            entityId: tunnelId,
            machineId,
            side: 'single',
            revision: 2,
            action: 'rollback',
            status: 'pending_enqueue',
            intent: {}
          });
          return [{
            entity: 'agent',
            message: 'add-tunnel',
            params: { tunnelId: record.entityId }
          }];
        }
      }
    });

    const res = await runWorkerJob(job1);
    expect(res.state).toBe('complete');
    expect(mockDeviceSendMessage).not.toHaveBeenCalled();

    const doc1 = await outboxStore.findOne({ opId: 'op-hydrate-race-1', machineId });
    expect(doc1.status).toBe('stale_rejected');
    expect(doc1.dispatchToken).toBeNull();
  });

  test('post-hydration fence aborts rev 1 if auth revision advances during hydration', async () => {
    mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'applied' });
    let currentAuthRev = { revision: 1, opId: 'op-auth-hydrate-1' };

    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-auth-hydrate-1',
      revision: 1,
      action: 'reprovision'
    });
    const job1 = await enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-auth-hydrate-1',
      machineId,
      org: orgId,
      username: 'admin'
    });

    preDispatchFence.configureRuntime({
      outboxStore,
      authoritativeRevisionProvider: async () => currentAuthRev,
      hydrators: {
        tunnel: async () => {
          currentAuthRev = { revision: 2, opId: 'op-auth-hydrate-2' };
          return [{ entity: 'agent', message: 'add-tunnel', params: {} }];
        }
      }
    });

    const res = await runWorkerJob(job1);
    expect(res.state).toBe('complete');
    expect(mockDeviceSendMessage).not.toHaveBeenCalled();

    const doc1 = await outboxStore.findOne({ opId: 'op-auth-hydrate-1', machineId });
    expect(doc1.status).toBe('stale_rejected');
    expect(doc1.dispatchToken).toBeNull();
  });

  test('strict allowlist rejects PSK under innocent keys and nested payloads', async () => {
    mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'applied' });

    // Outbox intent rejects PSK under innocent key
    await expect(createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-innocent-intent-1',
      revision: 1,
      action: 'reprovision',
      intent: { note: CANARY_PSKS.key1 }
    })).rejects.toThrow();

    // Outbox intent rejects nested arbitrary payload
    await expect(createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-nested-intent-1',
      revision: 1,
      action: 'reprovision',
      intent: { nested: { targetUsePrivateEndpoints: true } }
    })).rejects.toThrow();

    // Outbox intent rejects PSK stuffed into allowlisted boolean field
    await expect(createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-badtype-intent-1',
      revision: 1,
      action: 'reprovision',
      intent: { targetUsePrivateEndpoints: CANARY_PSKS.key1 }
    })).rejects.toThrow();

    // Schema also rejects non-allowlisted / nested intent
    const badSchemaDoc = new DeviceDispatchOutbox({
      opId: 'op-schema-bad-intent',
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      revision: 1,
      action: 'reprovision',
      intent: { note: CANARY_PSKS.key1 }
    });
    expect(badSchemaDoc.validateSync()).toBeDefined();

    // Create valid intent for enqueue checks
    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-strict-resp-1',
      revision: 1,
      action: 'reprovision',
      intent: { targetUsePrivateEndpoints: true }
    });

    // Kue response rejects PSK under innocent key in response.data
    await expect(enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-strict-resp-1',
      machineId,
      org: orgId,
      username: 'admin',
      response: { method: 'fencedOutbox', data: { memo: CANARY_PSKS.key1 } }
    })).rejects.toThrow();

    // Kue response rejects nested arbitrary payload in response.data
    await expect(enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-strict-resp-1',
      machineId,
      org: orgId,
      username: 'admin',
      response: { method: 'fencedOutbox', data: { nested: { ok: true } } }
    })).rejects.toThrow();

    // Kue response rejects extra top-level innocent key
    await expect(enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-strict-resp-1',
      machineId,
      org: orgId,
      username: 'admin',
      response: { method: 'fencedOutbox', label: CANARY_PSKS.key1, data: {} }
    })).rejects.toThrow();

    // Enqueue rejects PSK value in username metadata
    await expect(enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-strict-resp-1',
      machineId,
      org: orgId,
      username: CANARY_PSKS.key1
    })).rejects.toThrow();

    // Direct Kue payload validator rejects innocent keys and PSK in allowlisted scalar field
    const validFence = {
      version: 1,
      opId: 'op-strict-resp-1',
      revision: 1,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      side: 'single',
      action: 'reprovision'
    };
    expect(() => assertMetadataOnlyPayload({
      fence: validFence,
      memo: CANARY_PSKS.key1
    })).toThrow();
    expect(() => assertMetadataOnlyPayload({
      fence: { ...validFence, memo: CANARY_PSKS.key1 }
    })).toThrow();
    expect(() => assertMetadataOnlyPayload({
      fence: { ...validFence, opId: CANARY_PSKS.key1 }
    })).toThrow();

    // Broker rejects Kue job carrying PSK under innocent key in response.data without sending
    const sneakyJob = await deviceQueues.addJob(
      machineId,
      'admin',
      orgId,
      { fence: validFence },
      { method: 'fencedOutbox', data: { label: CANARY_PSKS.key2 } }
    );
    const sneakyRes = await runWorkerJob(sneakyJob);
    expect(sneakyRes.state).toBe('failed');
    expect(mockDeviceSendMessage).not.toHaveBeenCalled();

    // Broker rejects Kue job carrying PSK under innocent key in message or metadata without sending
    const sneakyMsgJob = await deviceQueues.addJob(
      machineId,
      'admin',
      orgId,
      { fence: validFence, note: CANARY_PSKS.key3 },
      { method: 'fencedOutbox', data: {} }
    );
    const sneakyMsgRes = await runWorkerJob(sneakyMsgJob);
    expect(sneakyMsgRes.state).toBe('failed');
    expect(mockDeviceSendMessage).not.toHaveBeenCalled();

    const sneakyMetaJob = await deviceQueues.addJob(
      machineId,
      'admin',
      orgId,
      { fence: validFence },
      { method: 'fencedOutbox', data: {} }
    );
    sneakyMetaJob.data.metadata.note = CANARY_PSKS.key4;
    const sneakyMetaRes = await runWorkerJob(sneakyMetaJob);
    expect(sneakyMetaRes.state).toBe('failed');
    expect(mockDeviceSendMessage).not.toHaveBeenCalled();
  });

  test('Socket Connection Error on later task marks ambiguous with sync barrier', async () => {
    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-partial-1',
      revision: 1,
      action: 'reprovision'
    });
    const job1 = await enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-partial-1',
      machineId,
      org: orgId,
      username: 'admin'
    });

    preDispatchFence.configureRuntime({
      outboxStore,
      hydrators: {
        tunnel: async (record) => [
          { entity: 'agent', message: 'remove-tunnel', params: { tunnelId: record.entityId } },
          { entity: 'agent', message: 'add-tunnel', params: { tunnelId: record.entityId } }
        ]
      }
    });

    // Task 1 succeeds over wire; task 2 hits Socket Connection Error
    mockDeviceSendMessage
      .mockResolvedValueOnce({ ok: 1, message: 'removed' })
      .mockRejectedValueOnce(new Error('Socket Connection Error'))
      .mockResolvedValue({ ok: 1, message: 'applied' });

    const attempt1 = await runWorkerJob(job1);
    expect(attempt1.state).toBe('failed');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(2);

    // Must NOT reset to queued; must mark ambiguous and require sync barrier
    const ambiguousDoc = await outboxStore.findOne({ opId: 'op-partial-1', machineId });
    expect(ambiguousDoc.status).toBe('ambiguous');
    expect(ambiguousDoc.requiresSyncBarrier).toBe(true);
    expect(ambiguousDoc.completedTaskCount).toBe(1);
    expect(ambiguousDoc.totalTaskCount).toBe(2);
    expect(ambiguousDoc.dispatchToken).toBeNull();

    // Replaying the same job must NOT replay the partial task list
    const replayAttempt = await runWorkerJob(job1);
    expect(replayAttempt.state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(2);

    // A newer op on the same entity+device is blocked until sync barrier is cleared
    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-partial-2',
      revision: 2,
      action: 'reprovision'
    });
    const job2 = await enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-partial-2',
      machineId,
      org: orgId,
      username: 'admin'
    });

    const blockedAttempt = await runWorkerJob(job2);
    expect(blockedAttempt.state).toBe('failed');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(2);
    const rev2StillQueued = await outboxStore.findOne({ opId: 'op-partial-2', machineId });
    expect(rev2StillQueued.status).toBe('queued');

    // Clearing the sync barrier allows rev 2 to proceed
    await clearSyncBarrier({
      store: outboxStore,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId
    });
    const clearedDoc = await outboxStore.findOne({ opId: 'op-partial-1', machineId });
    expect(clearedDoc.requiresSyncBarrier).toBe(false);
    expect(clearedDoc.syncBarrierClearedAt).toBeTruthy();

    const afterBarrierAttempt = await runWorkerJob(job2);
    expect(afterBarrierAttempt.state).toBe('complete');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(4);
    const rev2Completed = await outboxStore.findOne({ opId: 'op-partial-2', machineId });
    expect(rev2Completed.status).toBe('completed');
    expect(rev2Completed.completedTaskCount).toBe(2);
    expect(rev2Completed.totalTaskCount).toBe(2);
  });

  test('rev 2 landing mid-multi-task aborts task 2 and marks ambiguous', async () => {
    await createDurableIntent({
      store: outboxStore,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      opId: 'op-mid-race-1',
      revision: 1,
      action: 'reprovision'
    });
    const job1 = await enqueueFromOutbox({
      store: outboxStore,
      queue: deviceQueues,
      opId: 'op-mid-race-1',
      machineId,
      org: orgId,
      username: 'admin'
    });

    preDispatchFence.configureRuntime({
      outboxStore,
      hydrators: {
        tunnel: async (record) => [
          { entity: 'agent', message: 'remove-tunnel', params: { tunnelId: record.entityId } },
          { entity: 'agent', message: 'add-tunnel', params: { tunnelId: record.entityId } }
        ]
      }
    });

    mockDeviceSendMessage.mockImplementationOnce(async () => {
      // Simulate rev 2 landing after task 1 crossed the wire, before task 2
      await outboxStore.create({
        opId: 'op-mid-race-2',
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        side: 'single',
        revision: 2,
        action: 'rollback',
        status: 'pending_enqueue',
        intent: {}
      });
      return { ok: 1, message: 'removed' };
    });

    const res = await runWorkerJob(job1);
    expect(res.state).toBe('failed');
    expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

    const doc1 = await outboxStore.findOne({ opId: 'op-mid-race-1', machineId });
    expect(doc1.status).toBe('ambiguous');
    expect(doc1.requiresSyncBarrier).toBe(true);
    expect(doc1.completedTaskCount).toBe(1);
    expect(doc1.totalTaskCount).toBe(2);
    expect(doc1.dispatchToken).toBeNull();
  });
});
