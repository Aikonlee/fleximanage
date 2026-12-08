/** @jest-environment node */
'use strict';

const mongoose = require('mongoose');
const { TypedError, ErrorTypes } = require('../utils/errors');

// HARD GUARD: Offline tests MUST NEVER connect to default MongoDB or live Redis.
const mockMongoConnsFactory = jest.fn(() => {
  throw new Error('Default mongoConns() MUST NOT be called in offline Stage 2 journal tests');
});
jest.mock('../mongoConns', () => mockMongoConnsFactory);

const mockPrepareLegacyReplayRecoveryPermit = jest.fn();
jest.mock('../broker/legacyReplayRecoveryPermit', () => ({
  prepareLegacyReplayRecoveryPermit: (...args) =>
    mockPrepareLegacyReplayRecoveryPermit(...args)
}));

const mockConfigState = {
  environment: 'testing',
  kuePrefix: 'testq',
  redisUrl: 'redis://127.0.0.1:6379',
  httpsPort: 3443,
  jobTimeout: 15000,
  sequencePrefix: 'fw-seq',
  sequenceExpireTime: 300,
  deviceChannelPrefix: 'fw-dev',
  hostChannelPrefix: 'fw-host',
  devInfoChannelName: 'fw-dev-info',
  connectDevicePrefix: 'fw-conn',
  connectExpireTime: 300,
  brokerPreDispatchFenceEnabled: false,
  brokerOutboxRelayEnabled: false,
  brokerCutoverGuardEnabled: false,
  brokerLegacyReplayJournalEnabled: false,
  brokerLegacyReplayRecoveryEnabled: false
};

const mockConfigs = {
  get: jest.fn((key, type) => {
    const value = mockConfigState[key];
    if (type === 'boolean') return Boolean(value);
    if (type === 'number') return Number(value);
    return value;
  })
};
jest.mock('../configs', () => () => mockConfigs);

const mockLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn()
};
jest.mock('../logging/logging', () => () => mockLogger);

const queueProcessors = {};
const mockStartQueue = jest.fn(async (deviceId, processor) => {
  queueProcessors[deviceId] = processor;
});
const mockPauseQueue = jest.fn(async () => {});
const mockDeviceQueues = {
  startQueue: mockStartQueue,
  pauseQueue: mockPauseQueue,
  addJob: jest.fn(),
  getJobById: jest.fn(async () => null),
  registerJobRemoveCallback: jest.fn(),
  registerJobErrorCallback: jest.fn()
};
jest.mock('../utils/deviceQueue', () => () => mockDeviceQueues);

// Mock Connections dependencies so we can instantiate and exercise the REAL Connections
// class (including real deviceSendMessage -> redisClient.setex -> socket.send) completely
// offline without touching live Redis, MongoDB, or network sockets.
const mockRedisHashes = new Map();
const mockRedisSetex = jest.fn((key, ttl, val, cb) => {
  if (typeof cb === 'function') cb(null, 'OK');
});
const mockRedisPublish = jest.fn();
const defaultRedisHget = (key, field, cb) => {
  const hash = mockRedisHashes.get(key);
  const val = hash && hash.has(field) ? hash.get(field) : null;
  if (typeof cb === 'function') cb(null, val);
};
const defaultRedisHincrby = (key, field, increment, cb) => {
  let hash = mockRedisHashes.get(key);
  if (!hash) {
    hash = new Map();
    mockRedisHashes.set(key, hash);
  }
  const raw = hash.has(field) ? hash.get(field) : '0';
  if (!/^-?\d+$/.test(String(raw))) {
    const err = new Error('ERR hash value is not an integer');
    if (typeof cb === 'function') cb(err);
    return;
  }
  const next = Number(raw) + Number(increment);
  hash.set(field, String(next));
  if (typeof cb === 'function') cb(null, next);
};
const defaultRedisHset = (key, field, val, cb) => {
  let hash = mockRedisHashes.get(key);
  if (!hash) {
    hash = new Map();
    mockRedisHashes.set(key, hash);
  }
  hash.set(field, String(val));
  if (typeof cb === 'function') cb(null, 1);
};
const defaultRedisEval = (script, numKeys, key, field, seedArg, maxArg, jobId, cb) => {
  if (typeof script !== 'string' || !script.includes('HINCRBY') || Number(numKeys) !== 1) {
    if (typeof cb === 'function') cb(new Error('ERR invalid mock EVAL invocation'));
    return;
  }
  const seed = Number(seedArg);
  const maxAttempts = Number(maxArg);
  if (
    field !== 'legacy_pre_send_attempts' ||
    !Number.isSafeInteger(seed) ||
    seed < 0 ||
    !Number.isSafeInteger(maxAttempts) ||
    maxAttempts < 1
  ) {
    if (typeof cb === 'function') cb(null, ['ERR_CONFIG', 0, 0]);
    return;
  }
  if (key !== `testq:job:${jobId}`) {
    if (typeof cb === 'function') cb(null, ['ERR_IDENTITY', 0, 0]);
    return;
  }
  const hash = mockRedisHashes.get(key);
  if (!hash) {
    if (typeof cb === 'function') cb(null, ['ERR_MISSING_JOB', 0, 0]);
    return;
  }
  const raw = hash && hash.has(field) ? hash.get(field) : null;
  let persisted = 0;
  if (raw !== null) {
    if (typeof raw !== 'string' || raw.length > 16 || !/^\d+$/.test(raw)) {
      if (typeof cb === 'function') cb(null, ['ERR_CORRUPT', 0, 0]);
      return;
    }
    persisted = Number(raw);
    if (!Number.isSafeInteger(persisted) || persisted < 0) {
      if (typeof cb === 'function') cb(null, ['ERR_CORRUPT', 0, 0]);
      return;
    }
  }
  const effective = Math.max(persisted, seed);
  if (effective >= maxAttempts) {
    if (persisted < maxAttempts) {
      hash.set(field, String(maxAttempts));
    }
    if (typeof cb === 'function') cb(null, ['DENIED', effective, effective]);
    return;
  }
  const nextAttempts = effective + 1;
  hash.set(field, String(nextAttempts));
  if (typeof cb === 'function') cb(null, ['ALLOWED', effective, nextAttempts]);
};
const mockRedisHget = jest.fn(defaultRedisHget);
const mockRedisHincrby = jest.fn(defaultRedisHincrby);
const mockRedisHset = jest.fn(defaultRedisHset);
const mockRedisEval = jest.fn(defaultRedisEval);
const mockRedisClient = {
  setex: mockRedisSetex,
  publish: mockRedisPublish,
  hget: mockRedisHget,
  hincrby: mockRedisHincrby,
  hset: mockRedisHset,
  eval: mockRedisEval,
  auth: jest.fn(),
  on: jest.fn(),
  duplicate: jest.fn(() => ({
    subscribe: jest.fn(),
    on: jest.fn()
  }))
};
jest.mock('redis', () => ({
  createClient: jest.fn(() => mockRedisClient)
}));

jest.mock('../deviceLogic/modifyDevice', () => ({}));
jest.mock('../deviceLogic/events', () => jest.fn());
jest.mock('../deviceLogic/interfaceInventory', () => ({ applyInterfaceInventory: jest.fn() }));
jest.mock('../models/organizations', () => ({}));
jest.mock('../models/devices', () => ({
  devices: {
    findOneAndUpdate: jest.fn(async () => null)
  }
}));
jest.mock('../models/accounts', () => ({}));
jest.mock('../models/tunnels', () => ({}));
jest.mock('../notifications/notifications', () => () => ({}));
jest.mock('../deviceLogic/IKEv2', () => ({
  getRenewBeforeExpireTime: jest.fn(),
  queueCreateIKEv2Jobs: jest.fn()
}));
jest.mock('../limiters/reconfigErrors', () => ({ reconfigErrorsLimiter: {} }));
jest.mock('../services/JobsService', () => ({}));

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

jest.mock('../models/deviceDispatchOutbox', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  updateOne: jest.fn(),
  updateMany: jest.fn(),
  findOneAndUpdate: jest.fn()
}));

const realConnections = require('../websocket/Connections')();
// Stop background ping/alert intervals created by Connections constructor so Jest exits cleanly
if (realConnections.ping_interval) clearInterval(realConnections.ping_interval);
if (realConnections.alert_interval) clearInterval(realConnections.alert_interval);

const broker = require('../broker/broker');
const cutoverGuard = require('../broker/cutoverGuard');
const legacyReplayJournal = require('../broker/legacyReplayJournal');
const {
  LEGACY_REPLAY_JOURNAL_UNIQUE_INDEX_NAME,
  ALLOWED_JOURNAL_DOCUMENT_FIELDS
} = require('../models/legacyReplayJournal');

function makeDuplicateKeyError (key) {
  const err = new Error(`E11000 duplicate key error dup key: ${key}`);
  err.name = 'MongoServerError';
  err.code = 11000;
  return err;
}

function makeMockQuery (executor) {
  const opts = { readPreference: null, readConcern: null, session: null, lean: false };
  let promise = null;
  const run = () => {
    if (!promise) {
      promise = Promise.resolve().then(() => executor(opts));
    }
    return promise;
  };
  const query = {
    read (pref) {
      opts.readPreference = pref;
      return query;
    },
    readConcern (level) {
      opts.readConcern = level;
      return query;
    },
    session (s) {
      opts.session = s;
      return query;
    },
    lean () {
      opts.lean = true;
      return query;
    },
    then (resolve, reject) {
      return run().then(resolve, reject);
    },
    catch (reject) {
      return run().catch(reject);
    },
    finally (cb) {
      return run().finally(cb);
    }
  };
  return query;
}

function createInMemoryCutoverStores () {
  const cutoverDocs = [];
  const markerDocs = [];
  const workerDocs = [];

  const db = {
    async startSession () {
      let inTxn = false;
      let pendingOps = [];
      const session = {
        startTransaction () {
          inTxn = true;
          pendingOps = [];
        },
        inTransaction () {
          return inTxn;
        },
        _stage (fn) {
          pendingOps.push(fn);
        },
        async commitTransaction () {
          if (!inTxn) throw new Error('No active transaction');
          for (const op of pendingOps) op();
          pendingOps = [];
          inTxn = false;
        },
        async abortTransaction () {
          pendingOps = [];
          inTxn = false;
        },
        async endSession () {
          inTxn = false;
          pendingOps = [];
        }
      };
      return session;
    }
  };

  const matchFilter = (doc, filter) => {
    for (const [k, v] of Object.entries(filter || {})) {
      if (v && typeof v === 'object' && '$in' in v) {
        if (!v.$in.includes(doc[k])) return false;
      } else if (v && typeof v === 'object' && '$ne' in v) {
        if (doc[k] === v.$ne) return false;
      } else if (doc[k] !== v) {
        return false;
      }
    }
    return true;
  };

  const makeStore = (docs) => ({
    db,
    _docs: docs,
    findOne (filter) {
      return makeMockQuery(() => {
        const found = docs.find((d) => matchFilter(d, filter));
        return found ? { ...found } : null;
      });
    },
    find (filter) {
      return makeMockQuery(() => docs.filter((d) => matchFilter(d, filter)).map((d) => ({ ...d })));
    },
    async create (list, opts = {}) {
      const arr = Array.isArray(list) ? list : [list];
      const inserted = arr.map((item) => ({ _id: new mongoose.Types.ObjectId(), ...item }));
      const apply = () => {
        for (const row of inserted) {
          const isDup = row.scope && docs.some(
            (d) => d.scope === row.scope && (!row.workerId || d.workerId === row.workerId)
          );
          if (isDup) {
            throw makeDuplicateKeyError(row.scope);
          }
          docs.push(row);
        }
      };
      if (opts && opts.session && opts.session.inTransaction()) {
        opts.session._stage(apply);
      } else {
        apply();
      }
      return Array.isArray(list) ? inserted.map((d) => ({ ...d })) : { ...inserted[0] };
    },
    findOneAndUpdate (filter, update, opts = {}) {
      return makeMockQuery(() => {
        const idx = docs.findIndex((d) => matchFilter(d, filter));
        if (idx === -1) {
          if (opts && opts.upsert) {
            const doc = {
              _id: new mongoose.Types.ObjectId(),
              ...(update.$setOnInsert || {}),
              ...(update.$set || {})
            };
            docs.push(doc);
            return { ...doc };
          }
          return null;
        }
        const next = { ...docs[idx], ...(update.$set || {}) };
        docs[idx] = next;
        return { ...next };
      });
    }
  });

  return {
    cutoverStore: makeStore(cutoverDocs),
    markerStore: makeStore(markerDocs),
    workerStore: makeStore(workerDocs)
  };
}

function createStage2JournalStore ({
  indexes = [
    { v: 2, key: { _id: 1 }, name: '_id_' },
    {
      v: 2,
      key: { deploymentNamespace: 1, kueJobId: 1 },
      name: LEGACY_REPLAY_JOURNAL_UNIQUE_INDEX_NAME,
      unique: true
    }
  ],
  onIndexes = null,
  onFindOne = null,
  beforeInsertCommit = null,
  afterInsertCommit = null,
  eventLog = null
} = {}) {
  const rowsByKey = new Map();
  const recordedCreates = [];
  const recordedReads = [];
  const recordedIndexChecks = [];
  let currentIndexes = Array.isArray(indexes) ? indexes.map((i) => ({ ...i })) : indexes;

  const store = {
    rowsByKey,
    recordedCreates,
    recordedReads,
    recordedIndexChecks,
    setIndexes (next) {
      currentIndexes = Array.isArray(next) ? next.map((i) => ({ ...i })) : next;
    },
    collection: {
      async indexes () {
        if (eventLog) eventLog.push('journal:indexes');
        recordedIndexChecks.push({ at: Date.now() });
        if (typeof onIndexes === 'function') {
          const override = await onIndexes({ currentIndexes });
          if (override !== undefined) return override;
        }
        return currentIndexes;
      }
    },
    async create (docs, options) {
      if (eventLog) eventLog.push('journal:create:start');
      recordedCreates.push({ docs, options });
      if (!Array.isArray(docs) || docs.length !== 1) {
        throw new Error('Mock journal store expects create([doc], options)');
      }
      const doc = docs[0];
      const key = `${doc.deploymentNamespace}::${doc.kueJobId}`;

      if (typeof beforeInsertCommit === 'function') {
        await beforeInsertCommit({ doc, options, key, rowsByKey });
      }

      if (rowsByKey.has(key)) {
        if (eventLog) eventLog.push('journal:create:dup');
        throw makeDuplicateKeyError(key);
      }

      const stored = {
        _id: new mongoose.Types.ObjectId(),
        ...doc,
        createdAt: doc.createdAt instanceof Date ? new Date(doc.createdAt.getTime()) : doc.createdAt
      };
      rowsByKey.set(key, stored);
      if (eventLog) eventLog.push('journal:create:committed');

      if (typeof afterInsertCommit === 'function') {
        await afterInsertCommit({ doc: stored, options, key, rowsByKey });
      }

      return [{ ...stored }];
    },
    findOne (filter) {
      const readRecord = {
        filter: { ...filter },
        readPref: null,
        readConcern: null,
        leanCalled: false
      };
      recordedReads.push(readRecord);

      const executeRead = async () => {
        if (eventLog) eventLog.push('journal:findOne');
        if (typeof onFindOne === 'function') {
          const override = await onFindOne({ filter, readRecord, rowsByKey });
          if (override !== undefined) return override;
        }
        const key = `${filter.deploymentNamespace}::${filter.kueJobId}`;
        const existing = rowsByKey.get(key);
        return existing ? { ...existing } : null;
      };

      const query = {
        read (pref) {
          readRecord.readPref = pref;
          return query;
        },
        readConcern (level) {
          readRecord.readConcern = level;
          return query;
        },
        lean () {
          readRecord.leanCalled = true;
          return executeRead();
        },
        then (resolve, reject) {
          return executeRead().then(resolve, reject);
        },
        catch (reject) {
          return executeRead().catch(reject);
        }
      };
      return query;
    }
  };

  return store;
}

const TEST_ORG = '507f1f77bcf86cd799439011';
const TEST_DEVICE_ID = 'dev-stage2-machine-1';
const TEST_PSK_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function makeScopedLegacyJob ({
  id = '42001',
  method = 'tunnelEndpointReprovision',
  machineId = TEST_DEVICE_ID,
  org = TEST_ORG,
  tasks = [
    {
      entity: 'agent',
      message: 'remove-tunnel',
      params: { num: 1, 'crypto-key': TEST_PSK_SECRET }
    },
    {
      entity: 'agent',
      message: 'add-tunnel',
      params: { num: 1, 'crypto-key': TEST_PSK_SECRET }
    }
  ],
  sendAttempts = 0,
  remainingAttempts = 2,
  maxAttempts = 3
} = {}) {
  const job = {
    id,
    data: {
      message: { tasks },
      response: {
        method,
        data: {
          tunnelId: '507f1f77bcf86cd799439022',
          org,
          num: 1,
          operationId: `op-stage2-${id}`,
          tunnelGeneration: 1,
          action: 'reprovision',
          side: 'deviceA',
          deviceId: '507f1f77bcf86cd799439033',
          machineId
        }
      },
      metadata: {
        target: machineId,
        org,
        username: 'admin',
        sendAttempts
      }
    },
    progress: jest.fn(),
    state: jest.fn(),
    save: jest.fn(),
    attempts: jest.fn(),
    error: jest.fn(),
    failed: jest.fn(),
    toJSON: jest.fn(() => ({
      attempts: {
        remaining: remainingAttempts,
        max: maxAttempts
      }
    }))
  };
  if (/^[1-9]\d*$/.test(String(id))) {
    const jobKey = `testq:job:${id}`;
    if (!mockRedisHashes.has(jobKey)) {
      mockRedisHashes.set(jobKey, new Map([['data', JSON.stringify(job.data)]]));
    }
  }
  return job;
}

function attachLiveSocket ({
  machineId = TEST_DEVICE_ID,
  org = TEST_ORG,
  onSend = null,
  readyState = 1,
  eventLog = null
} = {}) {
  const sentFrames = [];
  const socket = {
    CLOSING: 2,
    CLOSED: 3,
    readyState,
    send: jest.fn((rawFrame) => {
      if (eventLog) eventLog.push('socket:send');
      const parsed = JSON.parse(rawFrame);
      sentFrames.push(parsed);
      if (typeof onSend === 'function') {
        onSend({ rawFrame, parsed, socket, sentFrames });
      }
    })
  };
  const info = {
    org,
    socket,
    deviceObj: { _id: new mongoose.Types.ObjectId(), machineId }
  };
  const getInfoSpy = jest.spyOn(realConnections.devices, 'getDeviceInfo')
    .mockImplementation((id) => (id === machineId ? info : undefined));

  const ackFrame = (seq, reply = { ok: 1, message: 'applied', 'router-cfg-hash': 'hash-ok' }) => {
    const entry = realConnections.msgQueue[seq];
    if (!entry) {
      throw new Error(`No pending msgQueue entry for seq=${seq}`);
    }
    clearTimeout(entry.tohandle);
    delete realConnections.msgQueue[seq];
    entry.resolver(reply);
  };

  const failFrame = (seq, err) => {
    const entry = realConnections.msgQueue[seq];
    if (!entry) {
      throw new Error(`No pending msgQueue entry for seq=${seq}`);
    }
    clearTimeout(entry.tohandle);
    delete realConnections.msgQueue[seq];
    entry.rejecter(err);
  };

  const cleanup = () => {
    getInfoSpy.mockRestore();
    for (const key of Object.keys(realConnections.msgQueue)) {
      clearTimeout(realConnections.msgQueue[key].tohandle);
      delete realConnections.msgQueue[key];
    }
  };

  return { socket, info, sentFrames, ackFrame, failFrame, cleanup };
}

describe(
  'Legacy Replay Journal Stage 2: broker wiring, direct Connections, and crash injection',
  () => {
    let cutoverStore;
    let markerStore;
    let workerStore;
    let socketHarness;

    beforeEach(async () => {
      jest.clearAllMocks();
      mockMongoConnsFactory.mockClear();
      mockRedisHashes.clear();
      mockRedisHget.mockImplementation(defaultRedisHget);
      mockRedisHincrby.mockImplementation(defaultRedisHincrby);
      mockRedisHset.mockImplementation(defaultRedisHset);
      mockRedisEval.mockImplementation(defaultRedisEval);
      broker.resetDrainState();
      cutoverGuard.resetRuntime();
      if (typeof legacyReplayJournal.resetRuntime === 'function') {
        legacyReplayJournal.resetRuntime();
      }

      mockConfigState.brokerPreDispatchFenceEnabled = false;
      mockConfigState.brokerOutboxRelayEnabled = false;
      mockConfigState.brokerCutoverGuardEnabled = false;
      mockConfigState.brokerLegacyReplayJournalEnabled = false;
      mockConfigState.brokerLegacyReplayRecoveryEnabled = false;

      ({ cutoverStore, markerStore, workerStore } = createInMemoryCutoverStores());
      cutoverGuard.configureRuntime({
        cutoverStore,
        markerStore,
        workerStore,
        configs: mockConfigs
      });

      await cutoverGuard.initializeCutoverState({
        cutoverStore,
        markerStore,
        workerStore,
        updatedBy: 'ops',
        reason: 'stage2-test-baseline'
      });

      socketHarness = null;
    });

    afterEach(() => {
      if (socketHarness) {
        socketHarness.cleanup();
        socketHarness = null;
      }
      if (typeof legacyReplayJournal.resetRuntime === 'function') {
        legacyReplayJournal.resetRuntime();
      }
      cutoverGuard.resetRuntime();
    });

    test(
      'default-OFF flag in real configs.js and flag-OFF preserves legacy behavior ' +
    'without touching journal',
      async () => {
        let realDefaultFlag = null;
        let realDefaultRecoveryFlag = null;
        jest.isolateModules(() => {
          const savedJournalFlag = process.env.BROKER_LEGACY_REPLAY_JOURNAL_ENABLED;
          const savedRecoveryFlag = process.env.BROKER_LEGACY_REPLAY_RECOVERY_ENABLED;
          delete process.env.BROKER_LEGACY_REPLAY_JOURNAL_ENABLED;
          delete process.env.BROKER_LEGACY_REPLAY_RECOVERY_ENABLED;
          const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
          try {
            const realCfg = require('../configs')('testing');
            realDefaultFlag = realCfg.get('brokerLegacyReplayJournalEnabled', 'boolean');
            realDefaultRecoveryFlag = realCfg.get(
              'brokerLegacyReplayRecoveryEnabled',
              'boolean'
            );
          } finally {
            logSpy.mockRestore();
            if (savedJournalFlag !== undefined) {
              process.env.BROKER_LEGACY_REPLAY_JOURNAL_ENABLED = savedJournalFlag;
            }
            if (savedRecoveryFlag !== undefined) {
              process.env.BROKER_LEGACY_REPLAY_RECOVERY_ENABLED = savedRecoveryFlag;
            }
          }
        });
        expect(realDefaultFlag).toBe(false);
        expect(realDefaultRecoveryFlag).toBe(false);

        // Configure a broken journal store with NO unique index; flag-OFF must NEVER touch it.
        const brokenJournalStore = createStage2JournalStore({
          indexes: [{ v: 2, key: { _id: 1 }, name: '_id_' }]
        });
        expect(typeof legacyReplayJournal.configureRuntime).toBe('function');
        legacyReplayJournal.configureRuntime({
          store: brokenJournalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-flag-off'
        });

        mockConfigState.brokerLegacyReplayJournalEnabled = false;
        await broker.deviceConnectionOpened(TEST_DEVICE_ID);
        const processor = queueProcessors[TEST_DEVICE_ID];

        socketHarness = attachLiveSocket({
          onSend: ({ parsed }) => {
            setImmediate(() => socketHarness.ackFrame(parsed.seq));
          }
        });

        const job = makeScopedLegacyJob({ id: '10001' });
        await expect(processor(job)).resolves.toBe(true);
        expect(socketHarness.sentFrames).toHaveLength(2);
        expect(brokenJournalStore.recordedIndexChecks).toHaveLength(0);
        expect(brokenJournalStore.recordedReads).toHaveLength(0);
        expect(brokenJournalStore.recordedCreates).toHaveLength(0);
        expect(mockMongoConnsFactory).not.toHaveBeenCalled();
      });

    test(
      'direct Connections.deviceSendMessage NEVER writes Redis sequence before journal ' +
    'or on dead socket',
      async () => {
        const eventLog = [];
        mockRedisSetex.mockImplementation((key, ttl, val, cb) => {
          eventLog.push('redis:setex');
          if (typeof cb === 'function') cb(null, 'OK');
        });

        // 1) Dead socket on direct job send -> zero Redis setex, zero hook, zero socket.send
        socketHarness = attachLiveSocket({ readyState: 3, eventLog });
        const beforeHook = jest.fn(async () => {
          eventLog.push('journal:beforeSocketSend');
          return { allowed: true };
        });

        await expect(realConnections.deviceSendMessage(
          TEST_ORG,
          TEST_DEVICE_ID,
          { entity: 'agent', message: 'remove-tunnel' },
          5000,
          '55001',
          undefined,
          { beforeSocketSend: beforeHook, requireDirectSocket: true }
        )).rejects.toThrow('Socket Connection Error');

        expect(beforeHook).not.toHaveBeenCalled();
        expect(mockRedisSetex).not.toHaveBeenCalled();
        expect(socketHarness.sentFrames).toHaveLength(0);
        expect(Object.keys(realConnections.msgQueue)).toHaveLength(0);
        socketHarness.cleanup();

        // 2) Live socket, but beforeSocketSend denies -> zero Redis setex, zero socket.send
        eventLog.length = 0;
        mockRedisSetex.mockClear();
        socketHarness = attachLiveSocket({ readyState: 1, eventLog });
        const denyingHook = jest.fn(async () => {
          eventLog.push('journal:deny');
          throw new Error('journal denied');
        });

        await expect(realConnections.deviceSendMessage(
          TEST_ORG,
          TEST_DEVICE_ID,
          { entity: 'agent', message: 'remove-tunnel' },
          5000,
          '55002',
          undefined,
          { beforeSocketSend: denyingHook, requireDirectSocket: true }
        )).rejects.toThrow('journal denied');

        expect(denyingHook).toHaveBeenCalledTimes(1);
        expect(mockRedisSetex).not.toHaveBeenCalled();
        expect(socketHarness.sentFrames).toHaveLength(0);
        expect(Object.keys(realConnections.msgQueue)).toHaveLength(0);
        socketHarness.cleanup();

        // 3) Live socket, beforeSocketSend grants -> journal -> redis:setex -> socket:send
        eventLog.length = 0;
        mockRedisSetex.mockClear();
        socketHarness = attachLiveSocket({
          readyState: 1,
          eventLog,
          onSend: ({ parsed }) => {
            setImmediate(() => socketHarness.ackFrame(parsed.seq));
          }
        });
        const allowingHook = jest.fn(async () => {
          eventLog.push('journal:grant');
          return { allowed: true };
        });

        const reply = await realConnections.deviceSendMessage(
          TEST_ORG,
          TEST_DEVICE_ID,
          { entity: 'agent', message: 'remove-tunnel' },
          5000,
          '55003',
          undefined,
          { beforeSocketSend: allowingHook, requireDirectSocket: true }
        );
        expect(reply.ok).toBe(1);
        expect(eventLog).toEqual(['journal:grant', 'redis:setex', 'socket:send']);
      });

    test(
      'missing unique index, TTL index, or admission read outage fails closed before ' +
    'any send or Redis setex',
      async () => {
        mockConfigState.brokerLegacyReplayJournalEnabled = true;

        // 1) Missing unique index -> startup, connection admission, and processor fail closed
        const missingIdxStore = createStage2JournalStore({
          indexes: [{ v: 2, key: { _id: 1 }, name: '_id_' }]
        });
        legacyReplayJournal.configureRuntime({
          store: missingIdxStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-missing-idx'
        });

        await expect(broker.validateStartupCompatibility())
          .rejects.toMatchObject({ code: 'JOURNAL_UNIQUE_INDEX_MISSING' });

        mockStartQueue.mockClear();
        const disconnectSpy = jest.spyOn(realConnections, 'deviceDisconnect')
          .mockImplementation(() => {});
        await broker.deviceConnectionOpened(TEST_DEVICE_ID);
        expect(mockStartQueue).not.toHaveBeenCalled();
        expect(disconnectSpy).toHaveBeenCalledWith(TEST_DEVICE_ID);
        disconnectSpy.mockRestore();

        // Capture processor while index is valid, then drop index to test runtime fail-closed
        const runtimeStore = createStage2JournalStore();
        legacyReplayJournal.configureRuntime({
          store: runtimeStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-runtime-idx'
        });
        await broker.deviceConnectionOpened(TEST_DEVICE_ID);
        const processor = queueProcessors[TEST_DEVICE_ID];

        socketHarness = attachLiveSocket({
          onSend: ({ parsed }) => setImmediate(() => socketHarness.ackFrame(parsed.seq))
        });

        // Drop unique index before job admission
        runtimeStore.setIndexes([{ v: 2, key: { _id: 1 }, name: '_id_' }]);
        const jobMissingIdx = makeScopedLegacyJob({ id: '42101' });
        await expect(processor(jobMissingIdx))
          .rejects.toMatchObject({ code: 'JOURNAL_UNIQUE_INDEX_MISSING', retrySafe: false });
        expect(socketHarness.sentFrames).toHaveLength(0);
        expect(mockRedisSetex).not.toHaveBeenCalled();
        expect(runtimeStore.recordedCreates).toHaveLength(0);
        expect(jobMissingIdx.save).not.toHaveBeenCalled();
        expect(mockDispatcherError).not.toHaveBeenCalled();

        // TTL index present on collection -> fails closed
        runtimeStore.setIndexes([
          { v: 2, key: { _id: 1 }, name: '_id_' },
          {
            v: 2,
            key: { deploymentNamespace: 1, kueJobId: 1 },
            name: LEGACY_REPLAY_JOURNAL_UNIQUE_INDEX_NAME,
            unique: true,
            expireAfterSeconds: 3600
          }
        ]);
        const jobTtlIdx = makeScopedLegacyJob({ id: '42102' });
        await expect(processor(jobTtlIdx))
          .rejects.toMatchObject({ code: 'JOURNAL_TTL_INDEX_FORBIDDEN', retrySafe: false });
        expect(socketHarness.sentFrames).toHaveLength(0);
        expect(mockRedisSetex).not.toHaveBeenCalled();
        expect(runtimeStore.recordedCreates).toHaveLength(0);

        // 2) Admission read outage -> fails closed before any send, Redis setex, or insert
        const readOutageStore = createStage2JournalStore({
          onFindOne: async () => {
            const err = new Error('MongoNetworkTimeoutError: read primary timed out');
            err.name = 'MongoNetworkTimeoutError';
            throw err;
          }
        });
        legacyReplayJournal.configureRuntime({
          store: readOutageStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-read-outage'
        });

        const jobReadOutage = makeScopedLegacyJob({ id: '42103' });
        await expect(processor(jobReadOutage))
          .rejects.toMatchObject({ code: 'JOURNAL_READ_FAILED', retrySafe: false });
        expect(socketHarness.sentFrames).toHaveLength(0);
        expect(mockRedisSetex).not.toHaveBeenCalled();
        expect(readOutageStore.recordedCreates).toHaveLength(0);
        expect(jobReadOutage.save).not.toHaveBeenCalled();
        expect(mockDispatcherError).not.toHaveBeenCalled();
      });

    test(
      'admission reads durable tombstone regardless of cutover epoch ' +
    '(legacy epoch 0 AND draining epoch 1)',
      async () => {
        mockConfigState.brokerLegacyReplayJournalEnabled = true;
        const journalStore = createStage2JournalStore();
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-admission-check'
        });

        // Seed existing durable tombstone for job 42201
        await legacyReplayJournal.acquireLegacyReplayPermit({
          store: journalStore,
          deploymentNamespace: 'testing:testq',
          kueJobId: '42201',
          ownerId: 'prior-worker-1'
        });
        journalStore.recordedCreates.length = 0;

        await broker.deviceConnectionOpened(TEST_DEVICE_ID);
        const processor = queueProcessors[TEST_DEVICE_ID];
        socketHarness = attachLiveSocket();

        // Case A: cutover guard flag OFF, epoch 0 (legacy) -> reads tombstone & denies dup
        const dupEpoch0Job = makeScopedLegacyJob({ id: '42201' });
        await expect(processor(dupEpoch0Job)).rejects.toMatchObject({
          code: 'LEGACY_REPLAY_TOMBSTONE_EXISTS',
          replayBlocked: true,
          journalDenied: true,
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false
        });
        expect(journalStore.recordedReads.length).toBeGreaterThanOrEqual(1);
        expect(journalStore.recordedReads[0].readPref).toBe('primary');
        expect(journalStore.recordedReads[0].readConcern).toBe('majority');
        expect(journalStore.recordedCreates).toHaveLength(0);
        expect(socketHarness.sentFrames).toHaveLength(0);
        expect(mockRedisSetex).not.toHaveBeenCalled();
        expect(dupEpoch0Job.save).not.toHaveBeenCalled();
        expect(dupEpoch0Job.state).not.toHaveBeenCalledWith('inactive');
        expect(mockDispatcherError).not.toHaveBeenCalled();

        // Case B: cutover draining (epoch 1) with cutover guard ON -> still reads tombstone
        mockConfigState.brokerCutoverGuardEnabled = true;
        await cutoverGuard.transitionToDraining({
          cutoverStore,
          markerStore,
          workerStore,
          expectedEpoch: 0,
          updatedBy: 'ops',
          reason: 'advance-for-epoch-test'
        });

        journalStore.recordedReads.length = 0;
        const dupEpoch1Job = makeScopedLegacyJob({ id: '42201' });
        await expect(processor(dupEpoch1Job)).rejects.toMatchObject({
          code: 'LEGACY_REPLAY_TOMBSTONE_EXISTS',
          replayBlocked: true,
          journalDenied: true
        });
        expect(journalStore.recordedReads).toHaveLength(1);
        expect(journalStore.recordedCreates).toHaveLength(0);
        expect(socketHarness.sentFrames).toHaveLength(0);
        expect(mockRedisSetex).not.toHaveBeenCalled();
      });

    test(
      'first-task proven pre-socket disconnect stays retryable BEFORE journal ' +
    '(no tombstone, no job.save, no setex)',
      async () => {
        mockConfigState.brokerLegacyReplayJournalEnabled = true;
        const journalStore = createStage2JournalStore();
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-presocket'
        });

        await broker.deviceConnectionOpened(TEST_DEVICE_ID);
        const processor = queueProcessors[TEST_DEVICE_ID];

        // Device socket is disconnected during attempt 1
        socketHarness = attachLiveSocket({ readyState: 3 });
        const job = makeScopedLegacyJob({ id: '42301', sendAttempts: 0 });

        const firstResult = await processor(job);
        expect(firstResult).toBe(false);
        expect(job.data.metadata.sendAttempts).toBe(1);
        expect(job.data.metadata.ambiguous).not.toBe(true);
        expect(job.state).toHaveBeenCalledWith('inactive');
        // NO full Kue job.save on journal-enabled path
        expect(job.save).not.toHaveBeenCalled();
        expect(job.failed).not.toHaveBeenCalled();
        expect(mockDispatcherError).not.toHaveBeenCalled();
        expect(journalStore.recordedCreates).toHaveLength(0);
        expect(journalStore.rowsByKey.size).toBe(0);
        expect(mockRedisSetex).not.toHaveBeenCalled();
        expect(socketHarness.sentFrames).toHaveLength(0);

        // Device reconnects -> retry succeeds cleanly with 1 tombstone and 2 sent tasks
        socketHarness.cleanup();
        socketHarness = attachLiveSocket({
          readyState: 1,
          onSend: ({ parsed }) => setImmediate(() => socketHarness.ackFrame(parsed.seq))
        });

        const retryResult = await processor(job);
        expect(retryResult).toBe(true);
        expect(journalStore.recordedCreates).toHaveLength(1);
        expect(journalStore.rowsByKey.size).toBe(1);
        expect(socketHarness.sentFrames).toHaveLength(2);
        expect(mockRedisSetex).toHaveBeenCalledTimes(2);
        expect(mockDispatcherComplete).toHaveBeenCalledTimes(1);
        expect(job.save).not.toHaveBeenCalled();

        // Tombstone kept forever -> subsequent replay denied with zero sends
        const replayJob = makeScopedLegacyJob({ id: '42301' });
        await expect(processor(replayJob)).rejects.toMatchObject({
          code: 'LEGACY_REPLAY_TOMBSTONE_EXISTS',
          replayBlocked: true
        });
        expect(socketHarness.sentFrames).toHaveLength(2);
      });

    test(
      'recovery flag selects the recovery coordinator with the real operation identity',
      async () => {
        mockConfigState.brokerLegacyReplayJournalEnabled = true;
        mockConfigState.brokerLegacyReplayRecoveryEnabled = true;
        const journalStore = createStage2JournalStore();
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-recovery-bridge'
        });

        const authenticPermitSpy = jest.spyOn(
          legacyReplayJournal,
          'isAuthenticLocalPermit'
        ).mockReturnValue(true);
        const acquirePermitSpy = jest.spyOn(
          legacyReplayJournal,
          'acquireLegacyReplayPermit'
        );
        mockPrepareLegacyReplayRecoveryPermit.mockResolvedValue({
          granted: true,
          outcome: 'granted',
          permit: { permitId: 'test-recovery-permit' }
        });

        try {
          await broker.deviceConnectionOpened(TEST_DEVICE_ID);
          const processor = queueProcessors[TEST_DEVICE_ID];
          socketHarness = attachLiveSocket({
            onSend: ({ parsed }) => setImmediate(() => socketHarness.ackFrame(parsed.seq))
          });
          const jobId = 42401;
          const job = makeScopedLegacyJob({ id: String(jobId) });

          await expect(processor(job)).resolves.toBe(true);

          expect(socketHarness.sentFrames).toHaveLength(2);
          expect(mockPrepareLegacyReplayRecoveryPermit).toHaveBeenCalledTimes(1);
          expect(mockPrepareLegacyReplayRecoveryPermit).toHaveBeenCalledWith({
            identity: {
              deploymentNamespace: 'testing:testq',
              kueJobId: String(jobId),
              ownerExecutionToken: 'worker-recovery-bridge',
              organizationId: TEST_ORG,
              tunnelId: '507f1f77bcf86cd799439022',
              generation: 1,
              operationId: `op-stage2-${jobId}`,
              action: 'reprovision',
              side: 'deviceA',
              machineId: TEST_DEVICE_ID
            }
          });
          expect(acquirePermitSpy).not.toHaveBeenCalled();
        } finally {
          authenticPermitSpy.mockRestore();
          acquirePermitSpy.mockRestore();
        }
      });

    test(
      'journal flag without recovery selects the local journal permit',
      async () => {
        mockConfigState.brokerLegacyReplayJournalEnabled = true;
        mockConfigState.brokerLegacyReplayRecoveryEnabled = false;
        const journalStore = createStage2JournalStore();
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-journal-only'
        });

        const acquirePermitSpy = jest.spyOn(
          legacyReplayJournal,
          'acquireLegacyReplayPermit'
        );

        try {
          await broker.deviceConnectionOpened(TEST_DEVICE_ID);
          const processor = queueProcessors[TEST_DEVICE_ID];
          socketHarness = attachLiveSocket({
            onSend: ({ parsed }) => setImmediate(() => socketHarness.ackFrame(parsed.seq))
          });
          const job = makeScopedLegacyJob({ id: '42402' });

          await expect(processor(job)).resolves.toBe(true);

          expect(acquirePermitSpy).toHaveBeenCalledTimes(1);
          expect(mockPrepareLegacyReplayRecoveryPermit).not.toHaveBeenCalled();
          expect(journalStore.recordedCreates).toHaveLength(1);
          expect(journalStore.rowsByKey.size).toBe(1);
          expect(socketHarness.sentFrames).toHaveLength(2);
        } finally {
          acquirePermitSpy.mockRestore();
        }
      });

    test(
      'recovery coordinator permit without local authenticity is denied before sending',
      async () => {
        mockConfigState.brokerLegacyReplayJournalEnabled = true;
        mockConfigState.brokerLegacyReplayRecoveryEnabled = true;
        const journalStore = createStage2JournalStore();
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-recovery-deny'
        });
        mockPrepareLegacyReplayRecoveryPermit.mockResolvedValue({
          granted: true,
          outcome: 'granted',
          permit: { permitId: 'not-authentic' }
        });
        const acquirePermitSpy = jest.spyOn(
          legacyReplayJournal,
          'acquireLegacyReplayPermit'
        );

        try {
          await broker.deviceConnectionOpened(TEST_DEVICE_ID);
          const processor = queueProcessors[TEST_DEVICE_ID];
          socketHarness = attachLiveSocket({
            onSend: ({ parsed }) => setImmediate(() => socketHarness.ackFrame(parsed.seq))
          });
          const job = makeScopedLegacyJob({ id: '42403' });

          await expect(processor(job)).rejects.toMatchObject({
            code: 'LEGACY_REPLAY_UNKNOWN_CLAIM',
            journalDenied: true,
            retrySafe: false
          });

          expect(mockPrepareLegacyReplayRecoveryPermit).toHaveBeenCalledTimes(1);
          expect(acquirePermitSpy).not.toHaveBeenCalled();
          expect(socketHarness.sentFrames).toHaveLength(0);
          expect(mockRedisSetex).not.toHaveBeenCalled();
        } finally {
          acquirePermitSpy.mockRestore();
        }
      });

    test(
      'crash injection BEFORE insert leaves zero tombstone and allows clean retry ' +
    'on restarted worker',
      async () => {
        mockConfigState.brokerLegacyReplayJournalEnabled = true;
        let indexChecks = 0;
        const journalStore = createStage2JournalStore({
          onIndexes: async () => {
            indexChecks += 1;
            // Admission check #1 passes; crash injected at pre-insert check #2 BEFORE create()
            if (indexChecks === 2) {
              throw new Error('INJECTED_CRASH_BEFORE_INSERT');
            }
            return undefined;
          }
        });
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-crash-pre-insert-1'
        });

        await broker.deviceConnectionOpened(TEST_DEVICE_ID);
        const processor = queueProcessors[TEST_DEVICE_ID];

        socketHarness = attachLiveSocket({
          readyState: 1,
          onSend: ({ parsed }) => setImmediate(() => socketHarness.ackFrame(parsed.seq))
        });

        const jobAttempt1 = makeScopedLegacyJob({ id: '42401' });
        await expect(processor(jobAttempt1)).rejects.toMatchObject({
          code: 'JOURNAL_UNIQUE_INDEX_UNVERIFIED',
          retrySafe: false
        });

        expect(journalStore.recordedCreates).toHaveLength(0);
        expect(journalStore.rowsByKey.size).toBe(0);
        expect(mockRedisSetex).not.toHaveBeenCalled();
        expect(socketHarness.sentFrames).toHaveLength(0);
        expect(jobAttempt1.save).not.toHaveBeenCalled();

        // Restarted worker retries cleanly since no tombstone was ever written
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-crash-pre-insert-2'
        });
        const jobAttempt2 = makeScopedLegacyJob({ id: '42401' });
        await expect(processor(jobAttempt2)).resolves.toBe(true);
        expect(journalStore.recordedCreates).toHaveLength(1);
        expect(socketHarness.sentFrames).toHaveLength(2);
        expect(mockRedisSetex).toHaveBeenCalledTimes(2);
      });

    test(
      'crash injection AFTER insert BEFORE socket quarantines ' +
    '(zero socket send, zero setex, tombstone retained, replay blocked)',
      async () => {
        const eventLog = [];
        mockConfigState.brokerLegacyReplayJournalEnabled = true;
        mockRedisSetex.mockImplementation((key, ttl, val, cb) => {
          eventLog.push('redis:setex');
          if (typeof cb === 'function') cb(null, 'OK');
        });

        socketHarness = attachLiveSocket({ readyState: 1, eventLog });

        const journalStore = createStage2JournalStore({
          eventLog,
          afterInsertCommit: async () => {
          // Simulate socket dropping / crash strictly AFTER majority+j commit & BEFORE socket.send
            socketHarness.socket.readyState = 3;
          }
        });
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-crash-after-insert-1'
        });

        await broker.deviceConnectionOpened(TEST_DEVICE_ID);
        const processor = queueProcessors[TEST_DEVICE_ID];

        const job = makeScopedLegacyJob({ id: '42501', sendAttempts: 0 });
        await expect(processor(job)).rejects.toMatchObject({
          message: 'Socket Connection Error',
          journalArmed: true,
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false
        });

        // After arming, even 'Socket Connection Error' MUST quarantine (no retry/job.save)!
        expect(journalStore.recordedCreates).toHaveLength(1);
        expect(journalStore.recordedCreates[0].options).toEqual({
          writeConcern: { w: 'majority', j: true }
        });
        expect(journalStore.rowsByKey.size).toBe(1);
        expect(mockRedisSetex).not.toHaveBeenCalled();
        expect(socketHarness.sentFrames).toHaveLength(0);
        expect(job.state).not.toHaveBeenCalledWith('inactive');
        expect(job.save).not.toHaveBeenCalled();
        expect(job.attempts).toHaveBeenCalledWith(1);
        expect(job.failed).toHaveBeenCalled();

        // Restarted worker with fresh memory & live socket MUST deny replay at admission
        socketHarness.socket.readyState = 1;
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-crash-after-insert-2'
        });
        const replayJob = makeScopedLegacyJob({ id: '42501' });
        await expect(processor(replayJob)).rejects.toMatchObject({
          code: 'LEGACY_REPLAY_TOMBSTONE_EXISTS',
          replayBlocked: true,
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false
        });
        expect(socketHarness.sentFrames).toHaveLength(0);
        expect(mockRedisSetex).not.toHaveBeenCalled();
      });

    test(
      'crash injection AFTER socket send BEFORE ACK quarantines, retains tombstone, ' +
    'and blocks restarted replay',
      async () => {
        mockConfigState.brokerLegacyReplayJournalEnabled = true;
        const eventLog = [];
        mockRedisSetex.mockImplementation((key, ttl, val, cb) => {
          eventLog.push('redis:setex');
          if (typeof cb === 'function') cb(null, 'OK');
        });

        const journalStore = createStage2JournalStore({ eventLog });
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-crash-after-socket-1'
        });

        await broker.deviceConnectionOpened(TEST_DEVICE_ID);
        const processor = queueProcessors[TEST_DEVICE_ID];

        socketHarness = attachLiveSocket({
          readyState: 1,
          eventLog,
          onSend: ({ parsed }) => {
            // Task 1 crossed the wire, then crash/timeout before ACK
            setImmediate(() => {
              socketHarness.failFrame(
                parsed.seq,
                new TypedError(ErrorTypes.TIMEOUT, 'Send Timeout')
              );
            });
          }
        });

        const job = makeScopedLegacyJob({ id: '42601' });
        await expect(processor(job)).rejects.toMatchObject({
          message: 'Send Timeout',
          journalArmed: true,
          sendAttempted: true,
          sentTaskCount: 0,
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false
        });

        // Strict ordering: journal insert committed strictly BEFORE redis:setex and socket:send
        expect(eventLog.indexOf('journal:create:committed'))
          .toBeLessThan(eventLog.indexOf('redis:setex'));
        expect(eventLog.indexOf('redis:setex'))
          .toBeLessThan(eventLog.indexOf('socket:send'));
        expect(socketHarness.sentFrames).toHaveLength(1);
        expect(mockRedisSetex).toHaveBeenCalledTimes(1);
        expect(journalStore.rowsByKey.size).toBe(1);
        expect(job.state).not.toHaveBeenCalledWith('inactive');
        expect(job.save).not.toHaveBeenCalled();
        expect(job.attempts).toHaveBeenCalledWith(1);
        expect(job.failed).toHaveBeenCalled();

        // Restarted worker with fresh memory MUST deny replay at admission with zero new sends
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-crash-after-socket-2'
        });
        const replayJob = makeScopedLegacyJob({ id: '42601' });
        await expect(processor(replayJob)).rejects.toMatchObject({
          code: 'LEGACY_REPLAY_TOMBSTONE_EXISTS',
          replayBlocked: true
        });
        expect(socketHarness.sentFrames).toHaveLength(1);
        expect(mockRedisSetex).toHaveBeenCalledTimes(1);
      });

    test(
      'Task 1 ACK then Task 2 cutover reject sends Task 1 once, blocks Task 2, ' +
    'quarantines, and blocks replay',
      async () => {
        mockConfigState.brokerLegacyReplayJournalEnabled = true;
        mockConfigState.brokerCutoverGuardEnabled = true;

        const journalStore = createStage2JournalStore();
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-task2-cutover'
        });

        await broker.deviceConnectionOpened(TEST_DEVICE_ID);
        const processor = queueProcessors[TEST_DEVICE_ID];

        let task1Seq = null;
        let resolveTask1Sent;
        const task1SentPromise = new Promise((resolve) => { resolveTask1Sent = resolve; });
        socketHarness = attachLiveSocket({
          readyState: 1,
          onSend: ({ parsed }) => {
            task1Seq = parsed.seq;
            resolveTask1Sent(parsed.seq);
          }
        });

        const job = makeScopedLegacyJob({ id: '42701' });
        const runPromise = processor(job);

        // Wait for Task 1 frame to be sent
        await task1SentPromise;
        expect(task1Seq).toBeTruthy();
        expect(socketHarness.sentFrames).toHaveLength(1);
        expect(journalStore.recordedCreates).toHaveLength(1);

        // Advance cutover legacy -> draining before Task 2 executes
        await cutoverGuard.transitionToDraining({
          cutoverStore,
          markerStore,
          workerStore,
          expectedEpoch: 0,
          updatedBy: 'ops',
          reason: 'draining-between-task1-and-task2'
        });

        // Deliver Task 1 ACK
        socketHarness.ackFrame(task1Seq, { ok: 1, message: 'removed', 'router-cfg-hash': 'h1' });

        await expect(runPromise).rejects.toMatchObject({
          code: 'CUTOVER_LEGACY_CONSUMER_BLOCKED',
          cutoverBlocked: true,
          journalArmed: true,
          sentTaskCount: 1,
          totalTaskCount: 2,
          taskIndex: 2,
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false
        });

        // Task 2 NEVER sent, journal NEVER re-inserted, NO job.save
        expect(socketHarness.sentFrames).toHaveLength(1);
        expect(mockRedisSetex).toHaveBeenCalledTimes(1);
        expect(journalStore.recordedCreates).toHaveLength(1);
        expect(journalStore.rowsByKey.size).toBe(1);
        expect(job.state).not.toHaveBeenCalledWith('inactive');
        expect(job.save).not.toHaveBeenCalled();
        expect(job.attempts).toHaveBeenCalledWith(1);
        expect(job.failed).toHaveBeenCalled();

        // Subsequent replay attempt denied at admission with zero sends
        const replayJob = makeScopedLegacyJob({ id: '42701' });
        await expect(processor(replayJob)).rejects.toMatchObject({
          code: 'LEGACY_REPLAY_TOMBSTONE_EXISTS',
          replayBlocked: true
        });
        expect(socketHarness.sentFrames).toHaveLength(1);
      });

    test(
      'concurrent workers racing past admission: ONLY confirmed first caller sends ' +
    '(tasks 1 & 2); loser denies with zero sends/setex',
      async () => {
        mockConfigState.brokerLegacyReplayJournalEnabled = true;

        // Barrier #1: synchronize both workers at admission findOne so BOTH see { exists: false }
        let readWaiters = 0;
        let releaseReads;
        const readBarrier = new Promise((resolve) => { releaseReads = resolve; });

        // Barrier #2: synchronize both workers at create() so BOTH race on the unique index
        let createWaiters = 0;
        let releaseCreates;
        const createBarrier = new Promise((resolve) => { releaseCreates = resolve; });

        const journalStore = createStage2JournalStore({
          onFindOne: async () => {
            readWaiters += 1;
            if (readWaiters === 2) releaseReads();
            await readBarrier;
            return undefined;
          },
          beforeInsertCommit: async () => {
            createWaiters += 1;
            if (createWaiters === 2) releaseCreates();
            await createBarrier;
          }
        });

        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-concurrent-race'
        });

        await broker.deviceConnectionOpened(TEST_DEVICE_ID);
        const processor = queueProcessors[TEST_DEVICE_ID];

        socketHarness = attachLiveSocket({
          readyState: 1,
          onSend: ({ parsed }) => setImmediate(() => socketHarness.ackFrame(parsed.seq))
        });

        const jobA = makeScopedLegacyJob({ id: '42801' });
        const jobB = makeScopedLegacyJob({ id: '42801' });

        const [resA, resB] = await Promise.allSettled([
          processor(jobA),
          processor(jobB)
        ]);

        const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
        const rejected = [resA, resB].filter((r) => r.status === 'rejected');
        expect(fulfilled).toHaveLength(1);
        expect(fulfilled[0].value).toBe(true);
        expect(rejected).toHaveLength(1);
        expect(rejected[0].reason).toMatchObject({
          code: 'LEGACY_REPLAY_DUPLICATE_CLAIM',
          journalDenied: true,
          replayBlocked: true,
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false
        });

        // ONLY the winning worker sent Task 1 and Task 2 (2 frames, 2 setex, 1 tombstone)
        expect(socketHarness.sentFrames).toHaveLength(2);
        expect(mockRedisSetex).toHaveBeenCalledTimes(2);
        expect(journalStore.rowsByKey.size).toBe(1);
        // Loser MUST NOT call dispatcher.error (would corrupt active winning worker!)
        expect(mockDispatcherError).not.toHaveBeenCalled();
        expect(mockDispatcherComplete).toHaveBeenCalledTimes(1);
        expect(jobA.save).not.toHaveBeenCalled();
        expect(jobB.save).not.toHaveBeenCalled();

        // Verify stored journal document contains ONLY allowlisted metadata and zero secrets
        const storedDoc = Array.from(journalStore.rowsByKey.values())[0];
        expect(Object.keys(storedDoc).sort()).toEqual([...ALLOWED_JOURNAL_DOCUMENT_FIELDS].sort());
        expect(JSON.stringify(storedDoc)).not.toContain(TEST_PSK_SECRET);

        // Verify journal log entries contain zero secrets
        const allLogCalls = [
          ...mockLogger.info.mock.calls,
          ...mockLogger.warn.mock.calls,
          ...mockLogger.error.mock.calls
        ];
        for (const [msg, meta] of allLogCalls) {
          if (/legacy replay journal/i.test(String(msg))) {
            expect(JSON.stringify(meta || {})).not.toContain(TEST_PSK_SECRET);
          }
        }
      });

    test(
      'lost-reply unknown insert outcome fails closed, quarantines, and denies ' +
    'subsequent retries with zero sends',
      async () => {
        mockConfigState.brokerLegacyReplayJournalEnabled = true;
        let firstInsert = true;
        const journalStore = createStage2JournalStore({
          afterInsertCommit: async () => {
            if (firstInsert) {
              firstInsert = false;
              const err = new Error('MongoNetworkTimeoutError: lost reply after majority commit');
              err.name = 'MongoNetworkTimeoutError';
              throw err;
            }
          }
        });

        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-lost-reply'
        });

        await broker.deviceConnectionOpened(TEST_DEVICE_ID);
        const processor = queueProcessors[TEST_DEVICE_ID];
        socketHarness = attachLiveSocket();

        const job1 = makeScopedLegacyJob({ id: '42901' });
        await expect(processor(job1)).rejects.toMatchObject({
          code: 'LEGACY_REPLAY_UNKNOWN_CLAIM',
          journalDenied: true,
          journalArmed: true,
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false
        });

        // Zero socket sends, zero Redis setex, zero job.save, tombstone committed & retained
        expect(socketHarness.sentFrames).toHaveLength(0);
        expect(mockRedisSetex).not.toHaveBeenCalled();
        expect(journalStore.rowsByKey.size).toBe(1);
        expect(job1.save).not.toHaveBeenCalled();
        expect(job1.state).not.toHaveBeenCalledWith('inactive');
        expect(job1.attempts).toHaveBeenCalledWith(1);
        expect(job1.failed).toHaveBeenCalled();

        // Retry by SAME owner MUST deny at admission (no matching-owner replay grant)
        const job2 = makeScopedLegacyJob({ id: '42901' });
        await expect(processor(job2)).rejects.toMatchObject({
          code: 'LEGACY_REPLAY_TOMBSTONE_EXISTS',
          replayBlocked: true
        });
        expect(socketHarness.sentFrames).toHaveLength(0);
        expect(mockRedisSetex).not.toHaveBeenCalled();
      });

    test(
      'Tasks 2+ allowed ONLY for original in-memory permit after prior ACK; ' +
    'Task 2 failure aborts Task 3 and quarantines',
      async () => {
        mockConfigState.brokerLegacyReplayJournalEnabled = true;
        const journalStore = createStage2JournalStore();
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-multitask'
        });

        await broker.deviceConnectionOpened(TEST_DEVICE_ID);
        const processor = queueProcessors[TEST_DEVICE_ID];

        // 1) 3-task happy path: 1 insert on Task 1, Tasks 2 & 3 use original local permit
        socketHarness = attachLiveSocket({
          readyState: 1,
          onSend: ({ parsed }) => setImmediate(() => socketHarness.ackFrame(parsed.seq))
        });

        const threeTaskJob = makeScopedLegacyJob({
          id: '43001',
          tasks: [
            { entity: 'agent', message: 'step-1' },
            { entity: 'agent', message: 'step-2' },
            { entity: 'agent', message: 'step-3' }
          ]
        });

        await expect(processor(threeTaskJob)).resolves.toBe(true);
        expect(journalStore.recordedCreates).toHaveLength(1);
        expect(socketHarness.sentFrames).toHaveLength(3);
        expect(mockRedisSetex).toHaveBeenCalledTimes(3);
        expect(threeTaskJob.save).not.toHaveBeenCalled();

        // 2) Task 1 ACKs, Task 2 returns non-OK ACK -> Task 3 MUST NOT send, job quarantines
        socketHarness.cleanup();
        mockRedisSetex.mockClear();
        let frameIndex = 0;
        socketHarness = attachLiveSocket({
          readyState: 1,
          onSend: ({ parsed }) => {
            frameIndex += 1;
            setImmediate(() => {
              if (frameIndex === 1) {
                socketHarness.ackFrame(
                  parsed.seq,
                  { ok: 1, message: 't1-ok', 'router-cfg-hash': 'h1' }
                );
              } else {
                socketHarness.ackFrame(parsed.seq, { ok: 0, message: { reason: 't2-failed' } });
              }
            });
          }
        });

        const partialFailJob = makeScopedLegacyJob({
          id: '43002',
          tasks: [
            { entity: 'agent', message: 'step-1' },
            { entity: 'agent', message: 'step-2' },
            { entity: 'agent', message: 'step-3' }
          ]
        });

        await expect(processor(partialFailJob)).rejects.toMatchObject({
          journalArmed: true,
          sentTaskCount: 1,
          totalTaskCount: 3,
          taskIndex: 2,
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false
        });
        expect(socketHarness.sentFrames).toHaveLength(2);
        expect(mockRedisSetex).toHaveBeenCalledTimes(2);
        expect(partialFailJob.save).not.toHaveBeenCalled();
        expect(partialFailJob.state).not.toHaveBeenCalledWith('inactive');
        expect(partialFailJob.attempts).toHaveBeenCalledWith(1);
        expect(partialFailJob.failed).toHaveBeenCalled();
      });

    test(
      'non-scoped legacy jobs are unaffected when scoped legacy replay journal flag is ON',
      async () => {
        mockConfigState.brokerLegacyReplayJournalEnabled = true;
        const journalStore = createStage2JournalStore();
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-nonscoped'
        });

        await broker.deviceConnectionOpened(TEST_DEVICE_ID);
        const processor = queueProcessors[TEST_DEVICE_ID];

        socketHarness = attachLiveSocket({
          readyState: 1,
          onSend: ({ parsed }) => setImmediate(() => socketHarness.ackFrame(parsed.seq))
        });

        const nonScopedJob = makeScopedLegacyJob({ id: 'non-scoped-modify', method: 'modify' });
        await expect(processor(nonScopedJob)).resolves.toBe(true);
        expect(socketHarness.sentFrames).toHaveLength(2);
        expect(journalStore.recordedReads).toHaveLength(0);
        expect(journalStore.recordedCreates).toHaveLength(0);
      });

    test(
      'verifyLegacyReplayJournalUniqueIndex rejects non-unique, partial, sparse, ' +
    'reversed-key, and unsupported stores',
      async () => {
        const badIndexCases = [
          [{ v: 2, key: { deploymentNamespace: 1, kueJobId: 1 }, name: 'non_uniq', unique: false }],
          [{
            v: 2,
            key: { deploymentNamespace: 1, kueJobId: 1 },
            name: 'partial_uniq',
            unique: true,
            partialFilterExpression: { status: 'claimed' }
          }],
          [{
            v: 2,
            key: { deploymentNamespace: 1, kueJobId: 1 },
            name: 'sparse_uniq',
            unique: true,
            sparse: true
          }],
          [{
            v: 2,
            key: { kueJobId: 1, deploymentNamespace: 1 },
            name: 'wrong_order',
            unique: true
          }]
        ];

        for (const indexes of badIndexCases) {
          const store = createStage2JournalStore({ indexes });
          await expect(legacyReplayJournal.verifyLegacyReplayJournalUniqueIndex({ store }))
            .rejects.toMatchObject({ code: 'JOURNAL_UNIQUE_INDEX_MISSING' });
        }

        await expect(legacyReplayJournal.verifyLegacyReplayJournalUniqueIndex({ store: {} }))
          .rejects.toMatchObject({ code: 'JOURNAL_INDEX_VERIFICATION_UNSUPPORTED' });
      });

    test(
      'direct Connections.deviceSendMessage rejects without Redis setex if socket dies ' +
    'during await beforeSocketSend',
      async () => {
        socketHarness = attachLiveSocket({ readyState: 1 });
        mockRedisSetex.mockClear();

        const dropDuringHook = jest.fn(async () => {
          socketHarness.socket.readyState = 3;
          return { allowed: true };
        });

        await expect(realConnections.deviceSendMessage(
          TEST_ORG,
          TEST_DEVICE_ID,
          { entity: 'agent', message: 'remove-tunnel' },
          5000,
          '55099',
          undefined,
          { beforeSocketSend: dropDuringHook, requireDirectSocket: true }
        )).rejects.toThrow('Socket Connection Error');

        expect(dropDuringHook).toHaveBeenCalledTimes(1);
        expect(mockRedisSetex).not.toHaveBeenCalled();
        expect(socketHarness.sentFrames).toHaveLength(0);
        expect(Object.keys(realConnections.msgQueue)).toHaveLength(0);
      });

    test(
      'post-insert worker heartbeat loss before socket quarantines with zero ' +
    'setex/socket send and blocks replay',
      async () => {
        mockConfigState.brokerLegacyReplayJournalEnabled = true;
        mockConfigState.brokerCutoverGuardEnabled = true;

        cutoverGuard.setWorkerLifecycleHealth(cutoverGuard.SCOPED_REPROVISION_SCOPE, {
          active: true,
          registered: true,
          healthy: true,
          draining: false,
          stopped: false,
          workerId: 'worker-health-post-insert',
          lastSuccessfulHeartbeatAt: Date.now(),
          heartbeatTimeoutMs: 30000
        });

        const journalStore = createStage2JournalStore({
          afterInsertCommit: async () => {
            // Worker loses DB heartbeat strictly after journal commit and before socket.send
            cutoverGuard.setWorkerLifecycleHealth(cutoverGuard.SCOPED_REPROVISION_SCOPE, {
              healthy: false,
              lastErrorCode: 'WORKER_HEARTBEAT_LOST',
              lastErrorMessage: 'Mongo heartbeat lost'
            });
          }
        });
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-health-post-insert'
        });

        await broker.deviceConnectionOpened(TEST_DEVICE_ID);
        const processor = queueProcessors[TEST_DEVICE_ID];
        socketHarness = attachLiveSocket({ readyState: 1 });

        const job = makeScopedLegacyJob({ id: '43101' });
        await expect(processor(job)).rejects.toMatchObject({
          code: 'WORKER_HEARTBEAT_LOST',
          healthGateBlocked: true,
          journalArmed: true,
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false
        });

        expect(socketHarness.sentFrames).toHaveLength(0);
        expect(mockRedisSetex).not.toHaveBeenCalled();
        expect(journalStore.rowsByKey.size).toBe(1);
        expect(job.save).not.toHaveBeenCalled();
        expect(job.state).not.toHaveBeenCalledWith('inactive');
        expect(job.attempts).toHaveBeenCalledWith(1);
        expect(job.failed).toHaveBeenCalled();
      });

    test(
      'Finding 1: pre-arm Task 1 disconnect persists secret-safe counter across fresh reloaded ' +
      'job objects and fresh workers, enforcing max 3 retries without job.save()',
      async () => {
        mockConfigState.brokerLegacyReplayJournalEnabled = true;
        const journalStore = createStage2JournalStore();

        await broker.deviceConnectionOpened(TEST_DEVICE_ID);
        const processor = queueProcessors[TEST_DEVICE_ID];
        socketHarness = attachLiveSocket({ readyState: 3 });

        const jobId = '42310';
        const jobHashKey = `testq:job:${jobId}`;
        const initialRawData = JSON.stringify({
          message: {
            tasks: [{
              entity: 'agent',
              message: 'remove-tunnel',
              params: { 'crypto-key': TEST_PSK_SECRET }
            }]
          },
          metadata: { target: TEST_DEVICE_ID, org: TEST_ORG, sendAttempts: 0 }
        });
        mockRedisHashes.set(jobHashKey, new Map([['data', initialRawData]]));

        // Simulate 3 consecutive disconnects where Kue reloads a fresh job object (sendAttempts=0)
        // on a fresh worker/process each time.
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          legacyReplayJournal.resetRuntime();
          legacyReplayJournal.configureRuntime({
            store: journalStore,
            configs: mockConfigs,
            deploymentNamespace: 'testing:testq',
            ownerId: `worker-fresh-reload-${attempt}`
          });

          const reloadedJob = makeScopedLegacyJob({
            id: jobId,
            sendAttempts: 0,
            remainingAttempts: 1,
            maxAttempts: 1
          });
          const res = await processor(reloadedJob);
          expect(res).toBe(false);
          expect(reloadedJob.state).toHaveBeenCalledWith('inactive');
          expect(reloadedJob.save).not.toHaveBeenCalled();
          expect(reloadedJob.failed).not.toHaveBeenCalled();
          expect(mockRedisHset).not.toHaveBeenCalled();
          expect(mockRedisHashes.get(jobHashKey).get('data')).toBe(initialRawData);
          expect(mockRedisHashes.get(jobHashKey).get('legacy_pre_send_attempts'))
            .toBe(String(attempt));
        }

        // 4th disconnect on a freshly reloaded job (sendAttempts=0) and fresh worker MUST hit
        // the persisted max bound and fail without re-queueing or calling job.save().
        legacyReplayJournal.resetRuntime();
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-fresh-reload-4'
        });
        const fourthReloadedJob = makeScopedLegacyJob({
          id: jobId,
          sendAttempts: 0,
          remainingAttempts: 1,
          maxAttempts: 1
        });
        await expect(processor(fourthReloadedJob)).rejects.toMatchObject({
          message: 'Socket Connection Error',
          preSendRetryExhausted: true,
          preSendAttempts: 3,
          maxPreSendAttempts: 3,
          retrySafe: false,
          ambiguous: false,
          requiresSyncBarrier: false
        });

        expect(fourthReloadedJob.state).not.toHaveBeenCalledWith('inactive');
        expect(fourthReloadedJob.save).not.toHaveBeenCalled();
        expect(fourthReloadedJob.attempts).toHaveBeenCalledWith(1);
        expect(fourthReloadedJob.failed).toHaveBeenCalled();
        expect(mockDispatcherError).toHaveBeenCalledWith(jobId, fourthReloadedJob.data.response);
        expect(journalStore.recordedCreates).toHaveLength(0);
        expect(journalStore.rowsByKey.size).toBe(0);
        expect(mockRedisSetex).not.toHaveBeenCalled();
        expect(socketHarness.sentFrames).toHaveLength(0);
        expect(mockRedisHset).not.toHaveBeenCalled();
        expect(mockRedisHashes.get(jobHashKey).get('data')).toBe(initialRawData);
        const persistedCounter = mockRedisHashes.get(jobHashKey).get('legacy_pre_send_attempts');
        expect(persistedCounter).toBe('3');
        expect(persistedCounter).not.toContain(TEST_PSK_SECRET);
      });

    test(
      'Finding 1: concurrent pre-arm disconnects racing at attempt 2 atomically cap retries at 3',
      async () => {
        mockConfigState.brokerLegacyReplayJournalEnabled = true;
        const journalStore = createStage2JournalStore();
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-counter-race'
        });

        await broker.deviceConnectionOpened(TEST_DEVICE_ID);
        const processor = queueProcessors[TEST_DEVICE_ID];
        socketHarness = attachLiveSocket({ readyState: 3 });

        const jobId = '42311';
        const jobHashKey = `testq:job:${jobId}`;
        const initialRawData = JSON.stringify({
          message: {
            tasks: [{
              entity: 'agent',
              message: 'remove-tunnel',
              params: { 'crypto-key': TEST_PSK_SECRET }
            }]
          },
          metadata: { target: TEST_DEVICE_ID, org: TEST_ORG, sendAttempts: 0 }
        });
        mockRedisHashes.set(jobHashKey, new Map([
          ['data', initialRawData],
          ['legacy_pre_send_attempts', '2']
        ]));

        // Synchronize both workers on HGET so any non-atomic HGET+HINCRBY implementation
        // deterministically reads '2' twice before incrementing (reproducing 3 & 4 / cap exceeded).
        let readers = 0;
        let releaseReaders;
        const readBarrier = new Promise((resolve) => { releaseReaders = resolve; });
        mockRedisHget.mockImplementation((key, field, cb) => {
          readers += 1;
          if (readers === 2) releaseReaders();
          readBarrier.then(() => defaultRedisHget(key, field, cb));
        });

        // Wrap atomic EVAL with async callback delivery so both workers stay concurrently
        // in-flight while the server-side Lua state transition executes atomically without
        // interleaving, and keep the HGET barrier to prove no non-atomic HGET+HINCRBY runs.
        mockRedisEval.mockImplementation((script, numKeys, key, field, seed, max, jobId, cb) => {
          defaultRedisEval(script, numKeys, key, field, seed, max, jobId, (err, res) => {
            setImmediate(() => cb(err, res));
          });
        });

        const jobA = makeScopedLegacyJob({ id: jobId, sendAttempts: 0 });
        const jobB = makeScopedLegacyJob({ id: jobId, sendAttempts: 0 });
        const [resA, resB] = await Promise.allSettled([processor(jobA), processor(jobB)]);

        const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
        const rejected = [resA, resB].filter((r) => r.status === 'rejected');
        expect(fulfilled).toHaveLength(1);
        expect(fulfilled[0].value).toBe(false);
        expect(rejected).toHaveLength(1);
        expect(rejected[0].reason).toMatchObject({
          message: 'Socket Connection Error',
          preSendRetryExhausted: true,
          preSendAttempts: 3,
          maxPreSendAttempts: 3,
          retrySafe: false,
          ambiguous: false,
          requiresSyncBarrier: false
        });
        expect(mockRedisHashes.get(jobHashKey).get('legacy_pre_send_attempts')).toBe('3');
        expect(mockRedisHashes.get(jobHashKey).get('data')).toBe(initialRawData);
        expect(mockRedisEval).toHaveBeenCalledTimes(2);
        expect(mockRedisHget).not.toHaveBeenCalled();
        expect(mockRedisHincrby).not.toHaveBeenCalled();
        expect(mockRedisHset).not.toHaveBeenCalled();
        expect(jobA.save).not.toHaveBeenCalled();
        expect(jobB.save).not.toHaveBeenCalled();
        expect(journalStore.recordedCreates).toHaveLength(0);
        expect(socketHarness.sentFrames).toHaveLength(0);

        // Direct consumePreSendRetryAttempt race at count=2:
        // exactly one allowed attempts=3, one denied attempts=3, persisted counter strictly '3'.
        const directJobId = '42317';
        const directKey = `testq:job:${directJobId}`;
        mockRedisHashes.set(directKey, new Map([
          ['data', initialRawData],
          ['legacy_pre_send_attempts', '2']
        ]));
        let directReaders = 0;
        let releaseDirectReaders;
        const directBarrier = new Promise((resolve) => { releaseDirectReaders = resolve; });
        mockRedisHget.mockImplementation((key, field, cb) => {
          directReaders += 1;
          if (directReaders === 2) releaseDirectReaders();
          directBarrier.then(() => defaultRedisHget(key, field, cb));
        });

        const [d1, d2] = await Promise.all([
          legacyReplayJournal.consumePreSendRetryAttempt({
            configs: mockConfigs,
            kueJobId: directJobId,
            deploymentNamespace: 'testing:testq',
            fallbackClients: [mockRedisClient],
            legacyInMemoryAttempts: 0
          }),
          legacyReplayJournal.consumePreSendRetryAttempt({
            configs: mockConfigs,
            kueJobId: directJobId,
            deploymentNamespace: 'testing:testq',
            fallbackClients: [mockRedisClient],
            legacyInMemoryAttempts: 0
          })
        ]);
        const allowedDirect = [d1, d2].filter((d) => d.allowed === true);
        const deniedDirect = [d1, d2].filter((d) => d.allowed === false);
        expect(allowedDirect).toHaveLength(1);
        expect(deniedDirect).toHaveLength(1);
        expect(allowedDirect[0]).toMatchObject({
          allowed: true,
          exhausted: false,
          previousAttempts: 2,
          attempts: 3,
          maxAttempts: 3
        });
        expect(deniedDirect[0]).toMatchObject({
          allowed: false,
          exhausted: true,
          previousAttempts: 3,
          attempts: 3,
          maxAttempts: 3
        });
        expect(mockRedisHashes.get(directKey).get('legacy_pre_send_attempts')).toBe('3');
        expect(mockRedisHashes.get(directKey).get('data')).toBe(initialRawData);

        // Migrated legacy seed race: persisted absent, two workers concurrently supply
        // legacyInMemoryAttempts=2 -> one allowed attempts=3, one denied attempts=3, persisted='3'.
        const migratedRaceJobId = '42318';
        const migratedRaceKey = `testq:job:${migratedRaceJobId}`;
        mockRedisHashes.set(migratedRaceKey, new Map([['data', initialRawData]]));
        let migratedReaders = 0;
        let releaseMigratedReaders;
        const migratedBarrier = new Promise((resolve) => { releaseMigratedReaders = resolve; });
        mockRedisHget.mockImplementation((key, field, cb) => {
          migratedReaders += 1;
          if (migratedReaders === 2) releaseMigratedReaders();
          migratedBarrier.then(() => defaultRedisHget(key, field, cb));
        });

        const [m1, m2] = await Promise.all([
          legacyReplayJournal.consumePreSendRetryAttempt({
            configs: mockConfigs,
            kueJobId: migratedRaceJobId,
            deploymentNamespace: 'testing:testq',
            fallbackClients: [mockRedisClient],
            legacyInMemoryAttempts: 2
          }),
          legacyReplayJournal.consumePreSendRetryAttempt({
            configs: mockConfigs,
            kueJobId: migratedRaceJobId,
            deploymentNamespace: 'testing:testq',
            fallbackClients: [mockRedisClient],
            legacyInMemoryAttempts: 2
          })
        ]);
        const allowedMigrated = [m1, m2].filter((d) => d.allowed === true);
        const deniedMigrated = [m1, m2].filter((d) => d.allowed === false);
        expect(allowedMigrated).toHaveLength(1);
        expect(deniedMigrated).toHaveLength(1);
        expect(allowedMigrated[0]).toMatchObject({
          allowed: true,
          exhausted: false,
          previousAttempts: 2,
          attempts: 3,
          maxAttempts: 3
        });
        expect(deniedMigrated[0]).toMatchObject({
          allowed: false,
          exhausted: true,
          previousAttempts: 3,
          attempts: 3,
          maxAttempts: 3
        });
        expect(mockRedisHashes.get(migratedRaceKey).get('legacy_pre_send_attempts')).toBe('3');
        expect(mockRedisHashes.get(migratedRaceKey).get('data')).toBe(initialRawData);

        // Migrated legacy seed already >= maxAttempts persists cap at 3 without incrementing past 3
        const migratedCappedJobId = '42321';
        const migratedCappedKey = `testq:job:${migratedCappedJobId}`;
        mockRedisHashes.set(migratedCappedKey, new Map([['data', initialRawData]]));
        const cappedFirst = await legacyReplayJournal.consumePreSendRetryAttempt({
          configs: mockConfigs,
          kueJobId: migratedCappedJobId,
          deploymentNamespace: 'testing:testq',
          fallbackClients: [mockRedisClient],
          legacyInMemoryAttempts: 4
        });
        expect(cappedFirst).toMatchObject({
          allowed: false,
          exhausted: true,
          previousAttempts: 4,
          attempts: 4,
          maxAttempts: 3
        });
        expect(mockRedisHashes.get(migratedCappedKey).get('legacy_pre_send_attempts')).toBe('3');
        const cappedReload = await legacyReplayJournal.consumePreSendRetryAttempt({
          configs: mockConfigs,
          kueJobId: migratedCappedJobId,
          deploymentNamespace: 'testing:testq',
          fallbackClients: [mockRedisClient],
          legacyInMemoryAttempts: 0
        });
        expect(cappedReload).toMatchObject({
          allowed: false,
          exhausted: true,
          previousAttempts: 3,
          attempts: 3,
          maxAttempts: 3
        });
        expect(mockRedisHashes.get(migratedCappedKey).get('legacy_pre_send_attempts')).toBe('3');
        expect(mockRedisHashes.get(migratedCappedKey).get('data')).toBe(initialRawData);
        expect(mockRedisHget).not.toHaveBeenCalled();
        expect(mockRedisHincrby).not.toHaveBeenCalled();
        expect(mockRedisHset).not.toHaveBeenCalled();
      });

    test(
      'Finding 1: counter script/read error, corrupt counter, invalid ID/client, and unavailable ' +
      'store fail closed without retry or job.save()',
      async () => {
        mockConfigState.brokerLegacyReplayJournalEnabled = true;
        const journalStore = createStage2JournalStore();
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-counter-fail-closed'
        });

        await broker.deviceConnectionOpened(TEST_DEVICE_ID);
        const processor = queueProcessors[TEST_DEVICE_ID];
        socketHarness = attachLiveSocket({ readyState: 3 });

        // 1) Read/transport error (EVAL fails with ECONNRESET) -> fail closed
        mockRedisEval.mockImplementationOnce((
          script, numKeys, key, field, seed, max, jobId, cb
        ) => {
          const err = new Error('ECONNRESET: redis read failed');
          err.code = 'ECONNRESET';
          cb(err);
        });
        const jobReadErr = makeScopedLegacyJob({ id: '42312', sendAttempts: 0 });
        await expect(processor(jobReadErr)).rejects.toMatchObject({
          code: 'PRE_SEND_RETRY_COUNTER_SCRIPT_FAILED',
          causeCode: 'NETWORK_ERROR',
          preSendCounterError: true,
          retrySafe: false,
          ambiguous: false,
          requiresSyncBarrier: false,
          journalArmed: false
        });
        expect(jobReadErr.state).not.toHaveBeenCalledWith('inactive');
        expect(jobReadErr.save).not.toHaveBeenCalled();
        expect(jobReadErr.attempts).toHaveBeenCalledWith(1);
        expect(jobReadErr.failed).toHaveBeenCalled();
        expect(mockDispatcherError).not.toHaveBeenCalled();

        // 2) Script/write error (EVAL fails with READONLY) -> fail closed
        mockRedisEval.mockImplementationOnce((
          script, numKeys, key, field, seed, max, jobId, cb
        ) => {
          cb(new Error('READONLY You cannot write against a read only replica'));
        });
        const jobWriteErr = makeScopedLegacyJob({ id: '42313', sendAttempts: 0 });
        await expect(processor(jobWriteErr)).rejects.toMatchObject({
          code: 'PRE_SEND_RETRY_COUNTER_SCRIPT_FAILED',
          preSendCounterError: true,
          retrySafe: false,
          ambiguous: false,
          requiresSyncBarrier: false,
          journalArmed: false
        });
        expect(jobWriteErr.state).not.toHaveBeenCalledWith('inactive');
        expect(jobWriteErr.save).not.toHaveBeenCalled();
        expect(jobWriteErr.attempts).toHaveBeenCalledWith(1);
        expect(jobWriteErr.failed).toHaveBeenCalled();
        expect(mockDispatcherError).not.toHaveBeenCalled();

        // 3) Corrupt stored counter -> fail closed
        mockRedisHashes.set('testq:job:42314', new Map([['legacy_pre_send_attempts', 'corrupt']]));
        const jobCorrupt = makeScopedLegacyJob({ id: '42314', sendAttempts: 0 });
        await expect(processor(jobCorrupt)).rejects.toMatchObject({
          code: 'PRE_SEND_RETRY_COUNTER_CORRUPT',
          preSendCounterError: true,
          retrySafe: false,
          ambiguous: false,
          requiresSyncBarrier: false
        });
        expect(jobCorrupt.state).not.toHaveBeenCalledWith('inactive');
        expect(jobCorrupt.save).not.toHaveBeenCalled();
        expect(jobCorrupt.attempts).toHaveBeenCalledWith(1);
        expect(jobCorrupt.failed).toHaveBeenCalled();

        // 4) Malformed or inconsistent EVAL response -> fail closed
        mockRedisEval.mockImplementationOnce((
          script, numKeys, key, field, seed, max, jobId, cb
        ) => {
          cb(null, ['ALLOWED', 2, 4]);
        });
        await expect(legacyReplayJournal.consumePreSendRetryAttempt({
          configs: mockConfigs,
          kueJobId: '42319',
          deploymentNamespace: 'testing:testq',
          fallbackClients: [mockRedisClient]
        })).rejects.toMatchObject({
          code: 'PRE_SEND_RETRY_COUNTER_CORRUPT'
        });

        // 5) ID validation fails closed BEFORE calling EVAL
        mockRedisEval.mockClear();
        await expect(legacyReplayJournal.consumePreSendRetryAttempt({
          configs: mockConfigs,
          kueJobId: 'bad-id',
          deploymentNamespace: 'testing:testq',
          fallbackClients: [mockRedisClient]
        })).rejects.toMatchObject({
          code: 'INVALID_KUE_JOB_ID'
        });
        await expect(legacyReplayJournal.consumePreSendRetryAttempt({
          configs: mockConfigs,
          kueJobId: '42320',
          deploymentNamespace: TEST_PSK_SECRET,
          fallbackClients: [mockRedisClient]
        })).rejects.toMatchObject({
          code: 'SECRET_LIKE_VALUE_REJECTED'
        });
        expect(mockRedisEval).not.toHaveBeenCalled();

        // A missing Kue job must not be recreated as a counter-only hash.
        await expect(legacyReplayJournal.consumePreSendRetryAttempt({
          configs: mockConfigs,
          kueJobId: '42321',
          deploymentNamespace: 'testing:testq',
          fallbackClients: [mockRedisClient]
        })).rejects.toMatchObject({
          code: 'PRE_SEND_RETRY_COUNTER_JOB_MISSING'
        });
        expect(mockRedisHashes.has('testq:job:42321')).toBe(false);

        // A client resolving an ID to a different Kue hash must not mutate that hash.
        const otherJobKey = 'testq:job:42322';
        mockRedisHashes.set(otherJobKey, new Map([['data', '{"unrelated":true}']]));
        const mismatchedRedisClient = {
          ...mockRedisClient,
          getKey: () => otherJobKey
        };
        await expect(legacyReplayJournal.consumePreSendRetryAttempt({
          store: mismatchedRedisClient,
          kueJobId: '42323',
          deploymentNamespace: 'testing:testq'
        })).rejects.toMatchObject({
          code: 'PRE_SEND_RETRY_COUNTER_JOB_IDENTITY'
        });
        expect(mockRedisHashes.get(otherJobKey).has('legacy_pre_send_attempts')).toBe(false);

        // 6) Unavailable or non-EVAL counter store (even if hget/hincrby exist) -> fail closed
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          preSendAttemptStore: { hget: mockRedisHget, hincrby: mockRedisHincrby },
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-counter-unavail'
        });
        const jobUnavail = makeScopedLegacyJob({ id: '42315', sendAttempts: 0 });
        await expect(processor(jobUnavail)).rejects.toMatchObject({
          code: 'PRE_SEND_RETRY_COUNTER_UNAVAILABLE',
          preSendCounterError: true,
          retrySafe: false,
          ambiguous: false,
          requiresSyncBarrier: false
        });
        expect(jobUnavail.state).not.toHaveBeenCalledWith('inactive');
        expect(jobUnavail.save).not.toHaveBeenCalled();
        expect(jobUnavail.attempts).toHaveBeenCalledWith(1);
        expect(jobUnavail.failed).toHaveBeenCalled();
        expect(journalStore.recordedCreates).toHaveLength(0);
        expect(socketHarness.sentFrames).toHaveLength(0);
        expect(mockRedisSetex).not.toHaveBeenCalled();

        // 7) Migrated job that already had sendAttempts=2 in job.data before flag-ON:
        // allows exactly 1 more pre-send retry (2 -> 3), then 2nd reload fails at max 3.
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-migrated-seed'
        });
        const migratedAttempt1 = makeScopedLegacyJob({
          id: '42316',
          sendAttempts: 2,
          remainingAttempts: 1,
          maxAttempts: 1
        });
        await expect(processor(migratedAttempt1)).resolves.toBe(false);
        expect(migratedAttempt1.state).toHaveBeenCalledWith('inactive');
        expect(migratedAttempt1.save).not.toHaveBeenCalled();
        expect(mockRedisHashes.get('testq:job:42316').get('legacy_pre_send_attempts')).toBe('3');

        const migratedAttempt2 = makeScopedLegacyJob({
          id: '42316',
          sendAttempts: 2,
          remainingAttempts: 1,
          maxAttempts: 1
        });
        await expect(processor(migratedAttempt2)).rejects.toMatchObject({
          message: 'Socket Connection Error',
          preSendRetryExhausted: true,
          preSendAttempts: 3,
          retrySafe: false
        });
        expect(migratedAttempt2.state).not.toHaveBeenCalledWith('inactive');
        expect(migratedAttempt2.save).not.toHaveBeenCalled();
      });

    test(
      'Finding 2: Connections.deviceSendMessage flag-OFF path preserves legacy dead-socket ' +
      'behavior for jobid while scoped journal hook keeps early preflight',
      async () => {
        // 1) Direct transport call WITHOUT beforeSocketSend (flag-OFF / non-journal jobid)
        socketHarness = attachLiveSocket({ readyState: 3 });
        mockRedisSetex.mockClear();
        mockRedisPublish.mockClear();
        const seqBefore = realConnections.msgSeq;

        let flagOffErr = null;
        try {
          await realConnections.deviceSendMessage(
            TEST_ORG,
            TEST_DEVICE_ID,
            { entity: 'agent', message: 'remove-tunnel' },
            5000,
            '55010'
          );
        } catch (err) {
          flagOffErr = err;
        }

        expect(flagOffErr).toBeInstanceOf(Error);
        expect(flagOffErr.message).toBe('Socket Connection Error');
        // Pre-Stage2 flag-OFF path does NOT run new journal preflight:
        // it allocates seq/msgQueue and writes Redis sequence key before rejecting on dead socket.
        expect(flagOffErr.provenPreSocketBeforeJournal).toBeUndefined();
        expect(realConnections.msgSeq).toBe(seqBefore + 1);
        expect(mockRedisSetex).toHaveBeenCalledTimes(1);
        expect(Object.keys(realConnections.msgQueue)).toHaveLength(1);
        expect(socketHarness.sentFrames).toHaveLength(0);
        expect(mockRedisPublish).not.toHaveBeenCalled();
        socketHarness.cleanup();

        // 2) Flag-OFF through broker.js on dead socket preserves existing behavior
        mockConfigState.brokerLegacyReplayJournalEnabled = false;
        const journalStore = createStage2JournalStore();
        legacyReplayJournal.configureRuntime({
          store: journalStore,
          configs: mockConfigs,
          deploymentNamespace: 'testing:testq',
          ownerId: 'worker-flag-off-transport'
        });
        await broker.deviceConnectionOpened(TEST_DEVICE_ID);
        const processor = queueProcessors[TEST_DEVICE_ID];

        socketHarness = attachLiveSocket({ readyState: 3 });
        mockRedisSetex.mockClear();
        const flagOffJob = makeScopedLegacyJob({ id: '55011', sendAttempts: 0 });
        await expect(processor(flagOffJob)).resolves.toBe(false);
        expect(flagOffJob.data.metadata.sendAttempts).toBe(1);
        expect(flagOffJob.state).toHaveBeenCalledWith('inactive');
        expect(flagOffJob.save).toHaveBeenCalledTimes(1);
        expect(mockRedisSetex).toHaveBeenCalledTimes(1);
        expect(socketHarness.sentFrames).toHaveLength(0);
        expect(journalStore.recordedReads).toHaveLength(0);
        expect(journalStore.recordedCreates).toHaveLength(0);
        socketHarness.cleanup();

        // 3) Flag-ON scoped journal path STILL enforces early preflight with zero setex/sends
        mockConfigState.brokerLegacyReplayJournalEnabled = true;
        socketHarness = attachLiveSocket({ readyState: 3 });
        mockRedisSetex.mockClear();
        const flagOnJob = makeScopedLegacyJob({ id: '55012', sendAttempts: 0 });
        await expect(processor(flagOnJob)).resolves.toBe(false);
        expect(mockRedisSetex).not.toHaveBeenCalled();
        expect(Object.keys(realConnections.msgQueue)).toHaveLength(0);
        expect(socketHarness.sentFrames).toHaveLength(0);
        expect(journalStore.recordedCreates).toHaveLength(0);
        expect(flagOnJob.save).not.toHaveBeenCalled();
      });
  });
