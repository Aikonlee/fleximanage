/** @jest-environment node */
'use strict';

const mongoose = require('mongoose');
const { TypedError, ErrorTypes } = require('../utils/errors');

// Mutable runtime config stub so tests can simulate default-OFF, enabled, and flag reversal
const mockConfigState = {
  kuePrefix: 'testq',
  redisUrl: 'redis://127.0.0.1:6379',
  brokerPreDispatchFenceEnabled: false,
  brokerOutboxRelayEnabled: false,
  brokerCutoverGuardEnabled: false
};

const mockConfigs = {
  get: jest.fn((key, type) => {
    const value = mockConfigState[key];
    if (type === 'boolean') return Boolean(value);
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
const mockQueueAddJob = jest.fn();
const mockGetJobById = jest.fn(async () => null);
const mockDeviceQueues = {
  startQueue: mockStartQueue,
  pauseQueue: mockPauseQueue,
  addJob: mockQueueAddJob,
  getJobById: mockGetJobById,
  registerJobRemoveCallback: jest.fn(),
  registerJobErrorCallback: jest.fn()
};
jest.mock('../utils/deviceQueue', () => () => mockDeviceQueues);

const mockDeviceSendMessage = jest.fn();
const mockIsConnected = jest.fn(() => true);
const mockIsSocketAlive = jest.fn(() => true);
const mockGetDeviceInfo = jest.fn((mId) => ({
  socket: { readyState: 1 },
  deviceObj: { _id: new mongoose.Types.ObjectId(), machineId: mId }
}));
const mockDeviceDisconnect = jest.fn();
const mockConnections = {
  deviceSendMessage: mockDeviceSendMessage,
  isConnected: mockIsConnected,
  isSocketAlive: mockIsSocketAlive,
  getDeviceInfo: mockGetDeviceInfo,
  deviceDisconnect: mockDeviceDisconnect
};
jest.mock('../websocket/Connections', () => () => mockConnections);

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

const mockPrepareTunnelAddJob = jest.fn();
const mockPrepareTunnelRemoveJob = jest.fn();
jest.mock('../deviceLogic/tunnels', () => ({
  ACTIVE_REPROVISION_STATES: ['preparing', 'queued', 'rollback_preparing', 'rollback_queued'],
  prepareTunnelAddJob: mockPrepareTunnelAddJob,
  prepareTunnelRemoveJob: mockPrepareTunnelRemoveJob
}));

const mockTunnelFindOne = jest.fn();
const mockTunnelFindOneAndUpdate = jest.fn();
const mockTunnelUpdateOne = jest.fn();
jest.mock('../models/tunnels', () => ({
  findOne: mockTunnelFindOne,
  findOneAndUpdate: mockTunnelFindOneAndUpdate,
  updateOne: mockTunnelUpdateOne
}));

const broker = require('../broker/broker');
const preDispatchFence = require('../broker/preDispatchFence');
const tunnelEndpointReprovision = require('../deviceLogic/tunnelEndpointReprovision');
const cutoverGuard = require('../broker/cutoverGuard');

// Faithful in-memory transactional Mongo connection mock supporting replica-set sessions,
// staged inserts/updates/upserts, write conflicts, and query readPreference/readConcern tracking
function makeMockQuery (executor, readLog = null) {
  const opts = { readPreference: null, readConcern: null, session: null, lean: false };
  let promise = null;
  const run = () => {
    if (!promise) {
      if (readLog) readLog.push({ ...opts });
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

function createInMemoryTransactionDb () {
  const activeSessions = new Set();
  const createdSessions = [];

  const db = {
    _sessions: createdSessions,
    _activeSessions: activeSessions,
    startSession: jest.fn(async () => {
      const staged = [];
      let inTxn = false;
      let ended = false;
      let txOptions = null;

      const session = {
        id: `mock-session-${createdSessions.length + 1}`,
        _db: db,
        _staged: staged,
        get txOptions () {
          return txOptions;
        },
        inTransaction: jest.fn(() => inTxn),
        startTransaction: jest.fn((options = {}) => {
          if (ended) throw new Error('Cannot start transaction on ended session');
          if (inTxn) throw new Error('Transaction already in progress');
          inTxn = true;
          txOptions = options;
          activeSessions.add(session);
        }),
        commitTransaction: jest.fn(async () => {
          if (!inTxn) throw new Error('No transaction in progress');
          // Verify unique constraints atomically at commit time
          for (const entry of staged) {
            if (entry.op === 'insert') {
              const uniqueKey = entry.uniqueKey || 'scope';
              if (entry.targetDocs.some((d) => d[uniqueKey] === entry.doc[uniqueKey])) {
                const err = new Error(`E11000 duplicate key error: ${uniqueKey}`);
                err.code = 11000;
                throw err;
              }
            }
          }
          for (const entry of staged) {
            if (entry.op === 'insert') {
              entry.targetDocs.push(entry.doc);
            } else if (entry.op === 'update') {
              const idx = entry.targetDocs.findIndex((d) => d._id === entry.docId);
              if (idx !== -1) {
                Object.assign(entry.targetDocs[idx], entry.afterDoc);
              }
            }
          }
          staged.length = 0;
          inTxn = false;
          activeSessions.delete(session);
        }),
        abortTransaction: jest.fn(async () => {
          staged.length = 0;
          inTxn = false;
          activeSessions.delete(session);
        }),
        endSession: jest.fn(async () => {
          staged.length = 0;
          inTxn = false;
          ended = true;
          activeSessions.delete(session);
        })
      };
      createdSessions.push(session);
      return session;
    })
  };
  return db;
}

// Faithful in-memory Mongo CAS store for DispatchCutoverState
function createInMemoryCutoverStore ({ db = null } = {}) {
  const docs = [];
  const readLog = [];

  const matches = (doc, filter = {}) => {
    for (const [k, cond] of Object.entries(filter)) {
      const actual = doc[k];
      if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
        if ('$ne' in cond && actual === cond.$ne) return false;
        if ('$in' in cond && !cond.$in.includes(actual)) return false;
        if ('$gt' in cond && !(actual > cond.$gt)) return false;
        if ('$gte' in cond && !(actual >= cond.$gte)) return false;
        if ('$lt' in cond && !(actual < cond.$lt)) return false;
        if ('$lte' in cond && !(actual <= cond.$lte)) return false;
      } else if (actual !== cond) {
        return false;
      }
    }
    return true;
  };

  const applyUpdate = (doc, update = {}) => {
    if (update.$set) {
      for (const [k, v] of Object.entries(update.$set)) {
        doc[k] = v && typeof v === 'object' && !(v instanceof Date)
          ? JSON.parse(JSON.stringify(v))
          : v;
      }
    }
    if (update.$inc) {
      for (const [k, delta] of Object.entries(update.$inc)) {
        doc[k] = (typeof doc[k] === 'number' ? doc[k] : 0) + delta;
      }
    }
  };

  const clone = (doc) => {
    if (!doc) return null;
    return {
      ...doc,
      quiescenceGate: doc.quiescenceGate ? { ...doc.quiescenceGate } : null
    };
  };

  return {
    db,
    _docs: docs,
    _readLog: readLog,
    findOne (filter = {}) {
      return makeMockQuery(() => {
        const found = docs.find((d) => matches(d, filter));
        return clone(found);
      }, readLog);
    },
    async create (docOrDocs, options = {}) {
      const isArray = Array.isArray(docOrDocs);
      const session = options && options.session ? options.session : null;
      if (session && !isArray) {
        throw new Error(
          'Mongoose Model.create() requires an array as the first argument when passing { session }'
        );
      }
      const items = isArray ? docOrDocs : [docOrDocs];
      const results = [];
      for (const doc of items) {
        if (session && session.inTransaction()) {
          // Check write conflict against any other active uncommitted transaction on same scope
          for (const other of session._db._activeSessions) {
            if (other !== session && other._staged.some(
              (s) => s.targetDocs === docs && s.scope === doc.scope
            )) {
              const conflictErr = new Error('WriteConflict during concurrent transaction');
              conflictErr.code = 112;
              conflictErr.codeName = 'WriteConflict';
              conflictErr.errorLabels = ['TransientTransactionError'];
              throw conflictErr;
            }
          }
          if (
            docs.some((d) => d.scope === doc.scope) ||
            session._staged.some(
              (s) => s.op === 'insert' && s.targetDocs === docs && s.doc.scope === doc.scope
            )
          ) {
            const err = new Error('E11000 duplicate key error: scope');
            err.code = 11000;
            throw err;
          }
        } else if (docs.some((d) => d.scope === doc.scope)) {
          const err = new Error('E11000 duplicate key error: scope');
          err.code = 11000;
          throw err;
        }
        const defaultGate = {
          attested: false,
          attestedBy: '',
          attestedAt: null,
          drainingEpoch: null,
          oldWorkersTerminatedConfirmed: false,
          kueDrainVerifiedConfirmed: false,
          attestationTicket: '',
          notes: ''
        };
        const stored = {
          _id: new mongoose.Types.ObjectId(),
          registrationSeq: 0,
          ...doc,
          quiescenceGate: doc.quiescenceGate ? { ...doc.quiescenceGate } : defaultGate
        };
        if (session && session.inTransaction()) {
          session._staged.push({
            op: 'insert',
            uniqueKey: 'scope',
            scope: stored.scope,
            targetDocs: docs,
            doc: stored
          });
        } else {
          docs.push(stored);
        }
        results.push(clone(stored));
      }
      return isArray ? results : results[0];
    },
    async findOneAndUpdate (filter, update, options = {}) {
      const session = options && options.session ? options.session : null;
      const idx = docs.findIndex((d) => matches(d, filter));
      if (idx === -1) return null;
      const existing = docs[idx];
      if (session && session.inTransaction()) {
        for (const other of session._db._activeSessions) {
          if (other !== session && other._staged.some(
            (s) => s.targetDocs === docs && (s.docId === existing._id || s.scope === existing.scope)
          )) {
            const conflictErr = new Error('WriteConflict during concurrent transaction');
            conflictErr.code = 112;
            conflictErr.codeName = 'WriteConflict';
            conflictErr.errorLabels = ['TransientTransactionError'];
            throw conflictErr;
          }
        }
        const before = clone(existing);
        const after = clone(existing);
        applyUpdate(after, update);
        session._staged.push({
          op: 'update',
          scope: existing.scope,
          docId: existing._id,
          targetDocs: docs,
          afterDoc: after
        });
        return options.new ? clone(after) : before;
      }
      const before = clone(existing);
      applyUpdate(existing, update);
      return options.new ? clone(existing) : before;
    }
  };
}

// Faithful in-memory Mongo store for DispatchCutoverMarker (durable monotonic watermark)
function createInMemoryMarkerStore ({ db = null } = {}) {
  const docs = [];
  const readLog = [];

  const matches = (doc, filter = {}) => {
    for (const [k, cond] of Object.entries(filter)) {
      const actual = doc[k];
      if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
        if ('$ne' in cond && actual === cond.$ne) return false;
        if ('$in' in cond && !cond.$in.includes(actual)) return false;
        if ('$gt' in cond && !(actual > cond.$gt)) return false;
        if ('$gte' in cond && !(actual >= cond.$gte)) return false;
        if ('$lt' in cond && !(actual < cond.$lt)) return false;
        if ('$lte' in cond && !(actual <= cond.$lte)) return false;
      } else if (actual !== cond) {
        return false;
      }
    }
    return true;
  };

  return {
    db,
    _docs: docs,
    _readLog: readLog,
    findOne (filter = {}) {
      return makeMockQuery(() => {
        const found = docs.find((d) => matches(d, filter));
        return found ? { ...found } : null;
      }, readLog);
    },
    async create (docOrDocs, options = {}) {
      const isArray = Array.isArray(docOrDocs);
      const session = options && options.session ? options.session : null;
      if (session && !isArray) {
        throw new Error(
          'Mongoose Model.create() requires an array as the first argument when passing { session }'
        );
      }
      const items = isArray ? docOrDocs : [docOrDocs];
      const results = [];
      for (const doc of items) {
        if (session && session.inTransaction()) {
          for (const other of session._db._activeSessions) {
            if (other !== session && other._staged.some(
              (s) => s.targetDocs === docs && s.scope === doc.scope
            )) {
              const conflictErr = new Error('WriteConflict during concurrent transaction');
              conflictErr.code = 112;
              conflictErr.codeName = 'WriteConflict';
              conflictErr.errorLabels = ['TransientTransactionError'];
              throw conflictErr;
            }
          }
          if (
            docs.some((d) => d.scope === doc.scope) ||
            session._staged.some(
              (s) => s.op === 'insert' && s.targetDocs === docs && s.doc.scope === doc.scope
            )
          ) {
            const err = new Error('E11000 duplicate key error: scope');
            err.code = 11000;
            throw err;
          }
        } else if (docs.some((d) => d.scope === doc.scope)) {
          const err = new Error('E11000 duplicate key error: scope');
          err.code = 11000;
          throw err;
        }
        const stored = { _id: new mongoose.Types.ObjectId(), ...doc };
        if (session && session.inTransaction()) {
          session._staged.push({
            op: 'insert',
            uniqueKey: 'scope',
            scope: stored.scope,
            targetDocs: docs,
            doc: stored
          });
        } else {
          docs.push(stored);
        }
        results.push({ ...stored });
      }
      return isArray ? results : results[0];
    },
    async findOneAndUpdate (filter, update, options = {}) {
      const idx = docs.findIndex((d) => matches(d, filter));
      if (idx === -1) {
        if (!options.upsert) return null;
        if (docs.some((d) => d.scope === filter.scope)) {
          const err = new Error('E11000 duplicate key error: scope');
          err.code = 11000;
          throw err;
        }
        const created = {
          _id: new mongoose.Types.ObjectId(),
          ...(filter.scope ? { scope: filter.scope } : {}),
          ...(update.$setOnInsert || {}),
          ...(update.$set || {})
        };
        docs.push(created);
        return { ...created };
      }
      const before = { ...docs[idx] };
      if (update.$set) Object.assign(docs[idx], update.$set);
      return options.new ? { ...docs[idx] } : before;
    }
  };
}

// Faithful in-memory Mongo store for DispatchWorkerCapability
function createInMemoryWorkerStore ({ db = null } = {}) {
  const docs = [];
  const readLog = [];

  const matches = (doc, filter = {}) => {
    for (const [k, cond] of Object.entries(filter)) {
      const actual = doc[k];
      if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
        if ('$ne' in cond && actual === cond.$ne) return false;
        if ('$in' in cond && !cond.$in.includes(actual)) return false;
      } else if (actual !== cond) {
        return false;
      }
    }
    return true;
  };

  return {
    db,
    _docs: docs,
    _readLog: readLog,
    find (filter = {}) {
      return makeMockQuery(
        () => docs.filter((d) => matches(d, filter)).map((d) => ({ ...d })),
        readLog
      );
    },
    async findOneAndUpdate (filter, update, options = {}) {
      const session = options && options.session ? options.session : null;
      const idx = docs.findIndex((d) => matches(d, filter));
      if (idx === -1) {
        if (!options.upsert) return null;
        const created = {
          _id: new mongoose.Types.ObjectId(),
          ...filter,
          ...(update.$setOnInsert || {}),
          ...(update.$set || {})
        };
        if (session && session.inTransaction()) {
          session._staged.push({
            op: 'insert',
            uniqueKey: 'workerId',
            scope: created.scope,
            targetDocs: docs,
            doc: created
          });
        } else {
          docs.push(created);
        }
        return { ...created };
      }
      if (session && session.inTransaction()) {
        const after = { ...docs[idx], ...(update.$set || {}) };
        session._staged.push({
          op: 'update',
          scope: after.scope,
          docId: docs[idx]._id,
          targetDocs: docs,
          afterDoc: after
        });
        return { ...after };
      }
      Object.assign(docs[idx], update.$set || {});
      return { ...docs[idx] };
    }
  };
}

function makeLegacyJob ({
  id = 'legacy-job-1',
  machineId = 'dev-a-machine',
  org = '507f1f77bcf86cd799439011',
  method = 'tunnelEndpointReprovision',
  tasks = [
    { entity: 'agent', message: 'remove-tunnel' },
    { entity: 'agent', message: 'add-tunnel' }
  ],
  sendAttempts = 0,
  remainingAttempts = 1,
  maxAttempts = 1,
  responseData = null
} = {}) {
  const stateCalls = [];
  const saveCalls = [];
  const progressCalls = [];
  const errorCalls = [];
  const failedCalls = [];
  const job = {
    id,
    data: {
      message: {
        title: 'Reprovision tunnel #1 endpoints',
        tasks
      },
      response: {
        method,
        data: responseData || {
          tunnelId: '507f1f77bcf86cd799439022',
          org,
          num: 1,
          operationId: 'op-legacy-1',
          tunnelGeneration: 1,
          action: 'reprovision',
          side: 'deviceA',
          deviceId: '507f1f77bcf86cd799439033',
          machineId
        }
      },
      metadata: {
        target: machineId,
        username: 'admin',
        org,
        init: false,
        jobUpdated: false,
        sendAttempts
      }
    },
    toJSON: () => ({
      attempts: {
        max: maxAttempts,
        made: maxAttempts - remainingAttempts,
        remaining: remainingAttempts
      }
    }),
    attempts: jest.fn((n) => {
      maxAttempts = n;
      remainingAttempts = Math.min(remainingAttempts, n);
      return job;
    }),
    progress: jest.fn((cur, total) => progressCalls.push({ cur, total })),
    state: jest.fn((st) => stateCalls.push(st)),
    save: jest.fn(() => saveCalls.push(true)),
    error: jest.fn((e) => errorCalls.push(e)),
    failed: jest.fn(() => failedCalls.push(true)),
    _calls: { stateCalls, saveCalls, progressCalls, errorCalls, failedCalls }
  };
  return job;
}

function makeTunnelFixture () {
  const orgId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439011');
  const tunnelId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439022');
  const devAId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439031');
  const devBId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439032');
  const ifcAId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439041');
  const ifcBId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439042');

  const tunnel = {
    _id: tunnelId,
    org: { _id: orgId, name: 'TestOrg' },
    num: 1,
    isActive: true,
    isPending: false,
    peer: null,
    lifecycleGeneration: 1,
    dispatchRevision: 0,
    pendingTunnelModification: false,
    encryptionMethod: 'psk',
    tunnelKeys: {
      key1: '11111111111111111111111111111111',
      key2: '22222222222222222222222222222222',
      key3: '33333333333333333333333333333333',
      key4: '44444444444444444444444444444444'
    },
    advancedOptions: { usePrivateEndpoints: false },
    endpointReprovision: null,
    interfaceA: ifcAId,
    interfaceB: ifcBId,
    deviceA: {
      _id: devAId,
      machineId: 'dev-a-machine',
      hostname: 'edge-a',
      interfaces: [{
        _id: ifcAId,
        name: 'eth0',
        type: 'WAN',
        IPv4: '10.10.0.1',
        IPv4Mask: '24',
        gateway: '10.10.0.254',
        PublicIP: '198.51.100.1'
      }]
    },
    deviceB: {
      _id: devBId,
      machineId: 'dev-b-machine',
      hostname: 'edge-b',
      interfaces: [{
        _id: ifcBId,
        name: 'eth0',
        type: 'WAN',
        IPv4: '10.10.0.2',
        IPv4Mask: '24',
        gateway: '10.10.0.254',
        PublicIP: '198.51.100.2'
      }]
    }
  };

  const target = {
    num: 1,
    deviceA: devAId.toString(),
    deviceB: devBId.toString(),
    interfaceA: ifcAId.toString(),
    interfaceB: ifcBId.toString()
  };

  return { orgId: orgId.toString(), tunnelId: tunnelId.toString(), tunnel, target };
}

function makeQueryChain (doc) {
  const chain = {
    populate: jest.fn(() => chain),
    then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject)
  };
  return chain;
}

describe('Cutover Protocol Step 1: Durable monotonic cutover guard & fail-closed admission', () => {
  let txDb;
  let cutoverStore;
  let markerStore;
  let workerStore;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockConfigState.brokerPreDispatchFenceEnabled = false;
    mockConfigState.brokerOutboxRelayEnabled = false;
    mockConfigState.brokerCutoverGuardEnabled = false;

    txDb = createInMemoryTransactionDb();
    cutoverStore = createInMemoryCutoverStore({ db: txDb });
    markerStore = createInMemoryMarkerStore({ db: txDb });
    workerStore = createInMemoryWorkerStore({ db: txDb });

    preDispatchFence.resetRuntime();
    tunnelEndpointReprovision.resetOutboxRuntime();
    cutoverGuard.resetRuntime();

    cutoverGuard.configureRuntime({
      cutoverStore,
      markerStore,
      workerStore,
      configs: mockConfigs
    });

    mockIsConnected.mockReturnValue(true);
    const buildValidAddTuple = () => ([
      [{
        entity: 'agent',
        message: 'add-tunnel',
        params: {
          num: 1,
          ipsec: {
            'local-sa': {
              'crypto-key': '11111111111111111111111111111111',
              'integr-key': '22222222222222222222222222222222'
            },
            'remote-sa': {
              'crypto-key': '33333333333333333333333333333333',
              'integr-key': '44444444444444444444444444444444'
            }
          }
        }
      }],
      [{
        entity: 'agent',
        message: 'add-tunnel',
        params: {
          num: 1,
          ipsec: {
            'local-sa': {
              'crypto-key': '33333333333333333333333333333333',
              'integr-key': '44444444444444444444444444444444'
            },
            'remote-sa': {
              'crypto-key': '11111111111111111111111111111111',
              'integr-key': '22222222222222222222222222222222'
            }
          }
        }
      }]
    ]);

    mockPrepareTunnelRemoveJob.mockResolvedValue([
      [{ entity: 'agent', message: 'remove-tunnel', params: { num: 1 } }],
      [{ entity: 'agent', message: 'remove-tunnel', params: { num: 1 } }]
    ]);
    mockPrepareTunnelAddJob.mockImplementation(async () => buildValidAddTuple());
    mockDeviceSendMessage.mockResolvedValue({ ok: 1, message: 'done', 'router-cfg-hash': 'abc' });
  });

  afterEach(() => {
    preDispatchFence.resetRuntime();
    tunnelEndpointReprovision.resetOutboxRuntime();
    cutoverGuard.resetRuntime();
  });

  describe('Default-OFF legacy preservation', () => {
    test(
      'flag OFF with explicitly initialized legacy baseline (epoch 0 + durable marker) loads ' +
      'durable cutover state and preserves existing legacy reprovision behavior',
      async () => {
        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops',
          reason: 'Explicit pre-cutover legacy baseline'
        });

        const findSpy = jest.spyOn(cutoverStore, 'findOne');
        const markerFindSpy = jest.spyOn(markerStore, 'findOne');
        await broker.deviceConnectionOpened('dev-a-machine');
        const processor = queueProcessors['dev-a-machine'];

        const job = makeLegacyJob();
        const result = await processor(job);

        expect(result).toBe(true);
        // Must always check durable cutover state & monotonic marker even when local flag is OFF
        expect(findSpy).toHaveBeenCalled();
        expect(markerFindSpy).toHaveBeenCalled();
        expect(mockDeviceSendMessage).toHaveBeenCalledTimes(2);
        expect(mockDispatcherComplete).toHaveBeenCalledTimes(1);
      });
  });

  describe('Durable monotonic cutover state/epoch & explicit quiescence gate', () => {
    test(
      'enforces monotonic legacy -> draining -> fenced_only and refuses unsafe shortcuts',
      async () => {
        const initDoc = await cutoverGuard.initializeCutoverState({
          cutoverStore,
          updatedBy: 'ops-admin',
          reason: 'Stage 0 baseline'
        });
        expect(initDoc.mode).toBe('legacy');
        expect(initDoc.epoch).toBe(0);

        // Cannot skip draining directly to fenced_only
        await expect(cutoverGuard.transitionToFencedOnly({
          cutoverStore,
          workerStore,
          expectedEpoch: 0,
          updatedBy: 'ops-admin',
          reason: 'skip attempt',
          attestation: {
            oldWorkersTerminatedConfirmed: true,
            kueDrainVerifiedConfirmed: true,
            attestedBy: 'ops-admin',
            attestationTicket: 'CHG-100',
            drainingEpoch: 0
          }
        })).rejects.toThrow(/draining/i);

        // Transition legacy (0) -> draining (1)
        const drainingDoc = await cutoverGuard.transitionToDraining({
          cutoverStore,
          expectedEpoch: 0,
          updatedBy: 'ops-admin',
          reason: 'Begin drain barrier'
        });
        expect(drainingDoc.mode).toBe('draining');
        expect(drainingDoc.epoch).toBe(1);

        // Register compatible active worker
        await cutoverGuard.registerWorkerCapability({
          workerStore,
          workerId: 'worker-new-1',
          configs: {
            get: (k) => ({
              brokerCutoverGuardEnabled: true,
              brokerPreDispatchFenceEnabled: true,
              brokerOutboxRelayEnabled: true
            }[k])
          },
          supportsCutoverGuard: true,
          guardVersion: 1
        });

        // Refuse transition when oldWorkersTerminatedConfirmed is false despite Kue drain check
        await expect(cutoverGuard.transitionToFencedOnly({
          cutoverStore,
          workerStore,
          expectedEpoch: 1,
          updatedBy: 'ops-admin',
          reason: 'Kue list looks empty',
          attestation: {
            kueDrainVerifiedConfirmed: true,
            oldWorkersTerminatedConfirmed: false,
            attestedBy: 'ops-admin',
            attestationTicket: 'CHG-101',
            drainingEpoch: 1
          }
        })).rejects.toThrow(/oldWorkersTerminatedConfirmed|quiescence/i);

        // Refuse even if oldWorkersTerminatedConfirmed=true when unsafe inference flags are true
        await expect(cutoverGuard.transitionToFencedOnly({
          cutoverStore,
          workerStore,
          expectedEpoch: 1,
          updatedBy: 'ops-admin',
          reason: 'Expired permit shortcut',
          attestation: {
            oldWorkersTerminatedConfirmed: true,
            kueDrainVerifiedConfirmed: true,
            inferredFromEmptyKue: true,
            inferredFromExpiredPermit: true,
            attestedBy: 'ops-admin',
            attestationTicket: 'CHG-102',
            drainingEpoch: 1
          }
        })).rejects.toThrow(/infer|expired|empty/i);

        // Explicit quiescence attestation + complete old+new inventory + evidence -> fenced_only
        const fencedDoc = await cutoverGuard.transitionToFencedOnly({
          cutoverStore,
          workerStore,
          expectedEpoch: 1,
          updatedBy: 'ops-admin',
          reason: 'All pre-guard processes confirmed stopped and drained',
          expectedWorkerIds: ['worker-new-1'],
          expectedOldWorkerIds: ['worker-old-1'],
          attestation: {
            oldWorkersTerminatedConfirmed: true,
            kueDrainVerifiedConfirmed: true,
            attestedBy: 'ops-admin',
            attestationTicket: 'CHG-103',
            drainingEpoch: 1,
            oldWorkerEvidence: [{
              workerId: 'worker-old-1',
              verifiedRetired: true,
              verificationMethod: 'systemd-stop-and-host-ps-audit',
              evidenceRef: 'CHG-103:host-1:ps-empty',
              verifiedAt: new Date()
            }]
          }
        });
        expect(fencedDoc.mode).toBe('fenced_only');
        expect(fencedDoc.epoch).toBe(2);
        expect(fencedDoc.quiescenceGate.attested).toBe(true);

        // Reverse transitions are permanently forbidden
        await expect(cutoverGuard.transitionToDraining({
          cutoverStore,
          expectedEpoch: 2,
          updatedBy: 'ops-admin',
          reason: 'Attempt revert to draining'
        })).rejects.toThrow(/monotonic|legacy|draining/i);
      });
  });

  describe('Startup compatibility checks', () => {
    test(
      'refuses fenced_only unless all non-stopped workers support guard (even expired)',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;
        mockConfigState.brokerPreDispatchFenceEnabled = true;
        mockConfigState.brokerOutboxRelayEnabled = true;

        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          updatedBy: 'ops',
          reason: 'init'
        });
        await cutoverGuard.transitionToDraining({
          cutoverStore,
          expectedEpoch: 0,
          updatedBy: 'ops',
          reason: 'drain'
        });

        const pausedOldEvidence = [{
          workerId: 'worker-old-paused',
          verifiedRetired: true,
          verificationMethod: 'systemd-stop-and-host-ps-audit',
          evidenceRef: 'CHG-201:host-paused:audit',
          verifiedAt: new Date()
        }];

        // Empty worker fleet -> MUST refuse (no vacuous truth)
        await expect(cutoverGuard.transitionToFencedOnly({
          cutoverStore,
          workerStore,
          expectedEpoch: 1,
          updatedBy: 'ops',
          reason: 'no workers registered',
          expectedWorkerIds: ['worker-new-1'],
          expectedOldWorkerIds: ['worker-old-paused'],
          attestation: {
            oldWorkersTerminatedConfirmed: true,
            kueDrainVerifiedConfirmed: true,
            attestedBy: 'ops',
            attestationTicket: 'CHG-200',
            drainingEpoch: 1,
            oldWorkerEvidence: pausedOldEvidence
          }
        })).rejects.toThrow(/worker/i);

        // Register 1 compatible worker and 1 old worker with a stale/expired heartbeat (24h old)
        await cutoverGuard.registerWorkerCapability({
          workerStore,
          workerId: 'worker-new-1',
          configs: mockConfigs,
          supportsCutoverGuard: true,
          guardVersion: 1
        });
        await cutoverGuard.registerWorkerCapability({
          workerStore,
          workerId: 'worker-old-paused',
          configs: { get: () => false },
          supportsCutoverGuard: false,
          guardVersion: 0,
          now: new Date(Date.now() - 24 * 60 * 60 * 1000)
        });

        // Must refuse transitioning to fenced_only because paused old worker is not stopped
        await expect(cutoverGuard.transitionToFencedOnly({
          cutoverStore,
          workerStore,
          expectedEpoch: 1,
          updatedBy: 'ops',
          reason: 'stale worker present',
          expectedWorkerIds: ['worker-new-1'],
          expectedOldWorkerIds: ['worker-old-paused'],
          attestation: {
            oldWorkersTerminatedConfirmed: true,
            kueDrainVerifiedConfirmed: true,
            attestedBy: 'ops',
            attestationTicket: 'CHG-201',
            drainingEpoch: 1,
            oldWorkerEvidence: pausedOldEvidence
          }
        })).rejects.toThrow(/worker-old-paused|incompatible|non-stopped/i);

        // Force durable fenced_only state and verify startup refuses with non-stopped old worker
        cutoverStore._docs[0].mode = 'fenced_only';
        cutoverStore._docs[0].epoch = 2;
        cutoverStore._docs[0].quiescenceGate = {
          attested: true,
          attestedBy: 'ops',
          attestedAt: new Date(),
          drainingEpoch: 1,
          oldWorkersTerminatedConfirmed: true,
          kueDrainVerifiedConfirmed: true,
          attestationTicket: 'CHG-201',
          notes: '',
          expectedNewWorkerIds: ['worker-new-1'],
          expectedOldWorkerIds: ['worker-old-paused'],
          oldWorkerEvidence: pausedOldEvidence,
          operatorEvidenceUnverifiableByDb: true
        };

        await expect(cutoverGuard.validateStartupCompatibility({
          cutoverStore,
          workerStore,
          configs: mockConfigs
        })).rejects.toThrow(/worker-old-paused|incompatible|non-stopped/i);

        // Once old worker is explicitly marked stopped, startup compatibility succeeds
        workerStore._docs.find((w) => w.workerId === 'worker-old-paused').status = 'stopped';
        const check = await cutoverGuard.validateStartupCompatibility({
          cutoverStore,
          workerStore,
          configs: mockConfigs
        });
        expect(check.compatible).toBe(true);
        expect(check.mode).toBe('fenced_only');
        expect(check.epoch).toBe(2);
      });
  });

  describe('Scenario 1: Paused producer before queue save', () => {
    test(
      'aborts fail-closed BEFORE addJob when cutover advances while producer is paused',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;
        mockConfigState.brokerPreDispatchFenceEnabled = false;
        mockConfigState.brokerOutboxRelayEnabled = false;

        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          updatedBy: 'ops',
          reason: 'init'
        });

        const { orgId, tunnelId, tunnel, target } = makeTunnelFixture();
        let lockDoc = null;
        mockTunnelFindOne.mockImplementation(() => makeQueryChain(lockDoc || tunnel));
        mockTunnelFindOneAndUpdate.mockImplementation((filter, update) => {
          if (update.$set && update.$set.endpointReprovision) {
            lockDoc = {
              ...tunnel,
              ...update.$set
            };
            return makeQueryChain(lockDoc);
          }
          return makeQueryChain(lockDoc);
        });
        mockTunnelUpdateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });

        // Simulate producer pausing after lock + task prep, right before queue save:
        // during prepareTunnelAddJob (before enqueueSideJob), cutover enters draining!
        let transitioned = false;
        mockPrepareTunnelAddJob.mockImplementation(async () => {
          if (!transitioned) {
            transitioned = true;
            await cutoverGuard.transitionToDraining({
              cutoverStore,
              expectedEpoch: 0,
              updatedBy: 'ops',
              reason: 'Cutover started while legacy producer paused before queue save'
            });
          }
          return [
            [{
              entity: 'agent',
              message: 'add-tunnel',
              params: {
                num: 1,
                ipsec: {
                  'local-sa': {
                    'crypto-key': '11111111111111111111111111111111',
                    'integr-key': '22222222222222222222222222222222'
                  },
                  'remote-sa': {
                    'crypto-key': '33333333333333333333333333333333',
                    'integr-key': '44444444444444444444444444444444'
                  }
                }
              }
            }],
            [{
              entity: 'agent',
              message: 'add-tunnel',
              params: {
                num: 1,
                ipsec: {
                  'local-sa': {
                    'crypto-key': '33333333333333333333333333333333',
                    'integr-key': '44444444444444444444444444444444'
                  },
                  'remote-sa': {
                    'crypto-key': '11111111111111111111111111111111',
                    'integr-key': '22222222222222222222222222222222'
                  }
                }
              }
            }]
          ];
        });

        await expect(tunnelEndpointReprovision.startReprovision({
          tunnelId,
          orgList: [orgId],
          usePrivateEndpoints: true,
          target,
          user: { username: 'admin' }
        })).rejects.toThrow(/cutover|draining|blocked/i);

        // CRITICAL: zero legacy jobs saved to Redis/Kue!
        expect(mockQueueAddJob).not.toHaveBeenCalled();
        // Prior lock restored cleanly because zero jobs were saved
        expect(mockTunnelUpdateOne).toHaveBeenCalled();
      });

    test(
      'aborts fail-closed BEFORE deviceB queue save when producer pauses between sides',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;
        mockConfigState.brokerPreDispatchFenceEnabled = false;
        mockConfigState.brokerOutboxRelayEnabled = false;

        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          updatedBy: 'ops',
          reason: 'init'
        });

        const { orgId, tunnelId, tunnel, target } = makeTunnelFixture();
        let lockDoc = null;
        mockTunnelFindOne.mockImplementation(() => makeQueryChain(lockDoc || tunnel));
        mockTunnelFindOneAndUpdate.mockImplementation((filter, update) => {
          if (update.$set && update.$set.endpointReprovision) {
            lockDoc = { ...tunnel, ...update.$set };
          } else if (lockDoc && update.$set) {
            for (const [k, v] of Object.entries(update.$set)) {
              if (k === 'endpointReprovision.state') lockDoc.endpointReprovision.state = v;
              if (k === 'endpointReprovision.deviceA.jobId') {
                lockDoc.endpointReprovision.deviceA.jobId = v;
              }
              if (k === 'endpointReprovision.deviceA.status') {
                lockDoc.endpointReprovision.deviceA.status = v;
              }
              if (k === 'endpointReprovision.deviceB.status') {
                lockDoc.endpointReprovision.deviceB.status = v;
              }
            }
          }
          return makeQueryChain(lockDoc);
        });
        mockTunnelUpdateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });

        // Device A saves while legacy, then cutover transitions legacy -> draining before Device B
        mockQueueAddJob.mockImplementationOnce(async () => {
          await cutoverGuard.transitionToDraining({
            cutoverStore,
            expectedEpoch: 0,
            updatedBy: 'ops',
            reason: 'Drain barrier activated between deviceA and deviceB enqueue'
          });
          return { id: 'job-a-before-cutover' };
        });

        const res = await tunnelEndpointReprovision.startReprovision({
          tunnelId,
          orgList: [orgId],
          usePrivateEndpoints: true,
          target,
          user: { username: 'admin' }
        });

        // Device A was saved before cutover; Device B MUST NEVER be saved!
        expect(mockQueueAddJob).toHaveBeenCalledTimes(1);
        expect(res.code).toBe(502);
        expect(res.body.status).toBe('partial_queue_failed');
        expect(res.body.rollbackRequired).toBe(true);
        expect(res.body.ids).toEqual(['job-a-before-cutover']);
      });

    test(
      'startRollback aborts fail-closed BEFORE queue save when cutover advances while paused',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;
        mockConfigState.brokerPreDispatchFenceEnabled = false;
        mockConfigState.brokerOutboxRelayEnabled = false;

        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          updatedBy: 'ops',
          reason: 'init'
        });

        const { orgId, tunnelId, tunnel, target } = makeTunnelFixture();
        tunnel.advancedOptions = { usePrivateEndpoints: true };
        let lockDoc = null;
        mockTunnelFindOne.mockImplementation(() => makeQueryChain(lockDoc || tunnel));
        mockTunnelFindOneAndUpdate.mockImplementation((filter, update) => {
          if (update.$set && update.$set.endpointReprovision) {
            lockDoc = { ...tunnel, ...update.$set };
          }
          return makeQueryChain(lockDoc);
        });
        mockTunnelUpdateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });

        mockPrepareTunnelRemoveJob.mockImplementationOnce(async () => {
          await cutoverGuard.transitionToDraining({
            cutoverStore,
            expectedEpoch: 0,
            updatedBy: 'ops',
            reason: 'Drain barrier activated while rollback producer paused before queue save'
          });
          return [
            [{ entity: 'agent', message: 'remove-tunnel', params: { num: 1 } }],
            [{ entity: 'agent', message: 'remove-tunnel', params: { num: 1 } }]
          ];
        });

        await expect(tunnelEndpointReprovision.startRollback({
          tunnelId,
          orgList: [orgId],
          target,
          user: { username: 'admin' }
        })).rejects.toThrow(/cutover|draining|blocked/i);

        expect(mockQueueAddJob).not.toHaveBeenCalled();
        expect(mockTunnelUpdateOne).toHaveBeenCalled();
      });
  });

  describe('Scenario 2: Delayed or retried old job', () => {
    test(
      'broker rejects delayed/retried legacy reprovision job before first send without requeue',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;
        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          updatedBy: 'ops',
          reason: 'init'
        });
        await cutoverGuard.transitionToDraining({
          cutoverStore,
          expectedEpoch: 0,
          updatedBy: 'ops',
          reason: 'drain'
        });

        await broker.deviceConnectionOpened('dev-a-machine');
        const processor = queueProcessors['dev-a-machine'];

        // Old job that previously hit Socket Connection Error and was re-queued (sendAttempts=1)
        const retriedOldJob = makeLegacyJob({
          id: 'old-retried-job-99',
          sendAttempts: 1,
          remainingAttempts: 2,
          maxAttempts: 3
        });

        await expect(processor(retriedOldJob)).rejects.toThrow(/cutover|draining|blocked/i);

        // ZERO socket sends
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();
        // NEVER bounced back to inactive
        expect(retriedOldJob.state).not.toHaveBeenCalledWith('inactive');
        expect(retriedOldJob.save).not.toHaveBeenCalled();
        // Error callback notified so tunnel state / secrets can clean up
        expect(mockDispatcherError).toHaveBeenCalledTimes(1);
      });

    test(
      'out-of-scope legacy jobs (e.g. modify) are NOT blocked by reprovision cutover',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;
        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          updatedBy: 'ops',
          reason: 'init'
        });
        await cutoverGuard.transitionToDraining({
          cutoverStore,
          expectedEpoch: 0,
          updatedBy: 'ops',
          reason: 'drain'
        });

        await broker.deviceConnectionOpened('dev-a-machine');
        const processor = queueProcessors['dev-a-machine'];

        const nonScopedJob = makeLegacyJob({
          id: 'modify-job-1',
          method: 'modify',
          tasks: [{ entity: 'agent', message: 'modify-device' }]
        });

        const res = await processor(nonScopedJob);
        expect(res).toBe(true);
        expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
      });
  });

  describe('Scenario 3: Malformed fence', () => {
    const baseMeta = {
      target: 'dev-a-machine',
      org: '507f1f77bcf86cd799439011',
      username: 'u',
      init: false,
      jobUpdated: false
    };
    const malformedCases = [
      {
        name: 'fence: null with smuggled legacy tasks',
        job: {
          id: 'malformed-1',
          data: {
            message: { fence: null, tasks: [{ entity: 'agent', message: 'add-tunnel' }] },
            response: { method: 'tunnelEndpointReprovision', data: {} },
            metadata: { ...baseMeta }
          }
        }
      },
      {
        name: 'fence: undefined own property with smuggled legacy tasks',
        job: {
          id: 'malformed-2',
          data: {
            message: { fence: undefined, tasks: [{ entity: 'agent', message: 'add-tunnel' }] },
            response: { method: 'tunnelEndpointReprovision', data: {} },
            metadata: { ...baseMeta }
          }
        }
      },
      {
        name: 'response.method=fencedOutbox without message.fence and with smuggled tasks',
        job: {
          id: 'malformed-3',
          data: {
            message: { tasks: [{ entity: 'agent', message: 'add-tunnel' }] },
            response: { method: 'fencedOutbox', data: {} },
            metadata: { ...baseMeta }
          }
        }
      },
      {
        name: 'hybrid fence object + legacy tasks array',
        job: {
          id: 'malformed-4',
          data: {
            message: {
              fence: {
                version: 1,
                opId: 'op-1',
                revision: 1,
                entityType: 'tunnel',
                entityId: '507f1f77bcf86cd799439022',
                machineId: 'dev-a-machine',
                side: 'deviceA',
                action: 'reprovision'
              },
              tasks: [{ entity: 'agent', message: 'add-tunnel' }]
            },
            response: { method: 'fencedOutbox', data: {} },
            metadata: { ...baseMeta }
          }
        }
      },
      {
        name: 'primitive fence value',
        job: {
          id: 'malformed-5',
          data: {
            message: { fence: 'corrupt-string' },
            response: { method: 'fencedOutbox', data: {} },
            metadata: { ...baseMeta }
          }
        }
      }
    ];

    test.each(malformedCases)(
      'fails closed with zero socket sends for $name (both fence ON and OFF)',
      async ({ job }) => {
        for (const fenceEnabled of [false, true]) {
          mockDeviceSendMessage.mockClear();
          mockConfigState.brokerPreDispatchFenceEnabled = fenceEnabled;
          mockConfigState.brokerCutoverGuardEnabled = false;

          await broker.deviceConnectionOpened('dev-a-machine');
          const processor = queueProcessors['dev-a-machine'];

          expect(preDispatchFence.isFencedJob(job)).toBe(true);
          await expect(processor(job)).rejects.toThrow();
          expect(mockDeviceSendMessage).not.toHaveBeenCalled();
        }
      }
    );
  });

  describe('Scenario 4: Flag reversal after monotonic cutover', () => {
    test(
      'blocks legacy producer, consumer, and startup when flags flip OFF post-cutover',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;
        mockConfigState.brokerPreDispatchFenceEnabled = true;
        mockConfigState.brokerOutboxRelayEnabled = true;

        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          updatedBy: 'ops',
          reason: 'init'
        });
        await cutoverGuard.transitionToDraining({
          cutoverStore,
          expectedEpoch: 0,
          updatedBy: 'ops',
          reason: 'drain'
        });
        await cutoverGuard.registerWorkerCapability({
          workerStore,
          workerId: 'worker-1',
          configs: mockConfigs,
          supportsCutoverGuard: true,
          guardVersion: 1
        });
        await cutoverGuard.transitionToFencedOnly({
          cutoverStore,
          workerStore,
          expectedEpoch: 1,
          updatedBy: 'ops',
          reason: 'cutover complete',
          expectedWorkerIds: ['worker-1'],
          expectedOldWorkerIds: ['worker-old-1'],
          attestation: {
            oldWorkersTerminatedConfirmed: true,
            kueDrainVerifiedConfirmed: true,
            attestedBy: 'ops',
            attestationTicket: 'CHG-400',
            drainingEpoch: 1,
            oldWorkerEvidence: [{
              workerId: 'worker-old-1',
              verifiedRetired: true,
              verificationMethod: 'systemd-stop-and-host-ps-audit',
              evidenceRef: 'CHG-400:host-1:ps-empty',
              verifiedAt: new Date()
            }]
          }
        });

        // Open device connection while still valid in fenced_only so processor is registered
        await broker.deviceConnectionOpened('dev-a-machine');
        const processor = queueProcessors['dev-a-machine'];
        expect(typeof processor).toBe('function');

        // Step A: Operator reverses brokerPreDispatchFenceEnabled + brokerOutboxRelayEnabled OFF
        mockConfigState.brokerPreDispatchFenceEnabled = false;
        mockConfigState.brokerOutboxRelayEnabled = false;

        // Startup compatibility MUST refuse
        await expect(cutoverGuard.validateStartupCompatibility({
          cutoverStore,
          workerStore,
          configs: mockConfigs
        })).rejects.toThrow(/fence|relay|flag|fenced_only/i);

        // New connection after flag reversal MUST disconnect fail-closed without starting queue
        mockStartQueue.mockClear();
        mockDeviceDisconnect.mockClear();
        await broker.deviceConnectionOpened('dev-b-machine');
        expect(mockStartQueue).not.toHaveBeenCalled();
        expect(mockDeviceDisconnect).toHaveBeenCalledWith('dev-b-machine');

        // Producer MUST fail closed (refuse fallback to legacy Kue)
        const { orgId, tunnelId, tunnel, target } = makeTunnelFixture();
        mockTunnelFindOne.mockImplementation(() => makeQueryChain(tunnel));
        await expect(tunnelEndpointReprovision.startReprovision({
          tunnelId,
          orgList: [orgId],
          usePrivateEndpoints: true,
          target,
          user: { username: 'admin' }
        })).rejects.toThrow(/cutover|fenced_only|blocked/i);
        expect(mockQueueAddJob).not.toHaveBeenCalled();

        // Broker consumer MUST fail closed before first socket send
        const legacyJob = makeLegacyJob({ id: 'legacy-after-reversal-1' });
        await expect(processor(legacyJob)).rejects.toThrow(/cutover|fenced_only|blocked/i);
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();

        // Step B: Operator also flips brokerCutoverGuardEnabled OFF after observing epoch >= 1
        mockConfigState.brokerCutoverGuardEnabled = false;

        // In-process monotonic high-water mark STILL refuses legacy producer & consumer
        await expect(tunnelEndpointReprovision.startReprovision({
          tunnelId,
          orgList: [orgId],
          usePrivateEndpoints: true,
          target,
          user: { username: 'admin' }
        })).rejects.toThrow(/cutover|fenced_only|blocked/i);
        expect(mockQueueAddJob).not.toHaveBeenCalled();

        await expect(processor(makeLegacyJob({ id: 'legacy-after-guard-off-2' })))
          .rejects.toThrow(/cutover|fenced_only|blocked/i);
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();

        // Fresh process starting with guard OFF against durable fenced_only MUST refuse startup!
        cutoverGuard.resetRuntime();
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });
        await expect(cutoverGuard.validateStartupCompatibility({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        })).rejects.toThrow(/disabled|cutover|fenced_only/i);
      });
  });

  describe('Scenario 5: Paused worker between tasks', () => {
    test(
      'aborts fail-closed BEFORE Task 2 when worker pauses after Task 1 during draining',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;
        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          updatedBy: 'ops',
          reason: 'init'
        });

        await broker.deviceConnectionOpened('dev-a-machine');
        const processor = queueProcessors['dev-a-machine'];

        const twoTaskJob = makeLegacyJob({
          id: 'two-task-paused-worker-job',
          tasks: [
            { entity: 'agent', message: 'remove-tunnel', params: { num: 1 } },
            { entity: 'agent', message: 'add-tunnel', params: { num: 1 } }
          ]
        });

        let resolveTask1;
        mockDeviceSendMessage.mockImplementationOnce(() => new Promise((resolve) => {
          resolveTask1 = resolve;
        }));

        const processingPromise = processor(twoTaskJob);

        // Wait until Task 1 has been sent over WebSocket
        await new Promise((resolve) => setImmediate(resolve));
        expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
        expect(mockDeviceSendMessage.mock.calls[0][2].message).toBe('remove-tunnel');

        // While worker pauses on Task 1 before Task 2, cutover advances legacy -> draining
        await cutoverGuard.transitionToDraining({
          cutoverStore,
          expectedEpoch: 0,
          updatedBy: 'ops',
          reason: 'Drain barrier activated while worker paused between tasks'
        });

        // Now Task 1 returns ok=1 and worker attempts to advance to Task 2
        resolveTask1({ ok: 1, message: 'removed', 'router-cfg-hash': 'h1' });

        await expect(processingPromise).rejects.toThrow(/cutover|draining|blocked/i);

        // Task 2 MUST NEVER be sent!
        expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
        expect(twoTaskJob.state).not.toHaveBeenCalledWith('inactive');
        expect(mockDispatcherError).toHaveBeenCalledTimes(1);
        expect(mockDispatcherComplete).not.toHaveBeenCalled();
      });
  });

  describe('Barrier staging & fail-closed missing/corrupt cutover state', () => {
    test(
      'blocks fenced reprovision producer and consumer while in legacy or draining',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;
        mockConfigState.brokerPreDispatchFenceEnabled = true;
        mockConfigState.brokerOutboxRelayEnabled = true;

        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          updatedBy: 'ops',
          reason: 'init'
        });

        const { orgId, tunnelId, tunnel, target } = makeTunnelFixture();
        mockTunnelFindOne.mockImplementation(() => makeQueryChain(tunnel));

        // In legacy mode, fenced producer is blocked (prevents mixed legacy+fenced queues)
        await expect(tunnelEndpointReprovision.startReprovision({
          tunnelId,
          orgList: [orgId],
          usePrivateEndpoints: true,
          target,
          user: { username: 'admin' }
        })).rejects.toThrow(/draining|quiescence|blocked/i);
        expect(mockQueueAddJob).not.toHaveBeenCalled();

        // In draining mode, fenced producer AND fenced broker consumer are still blocked
        await cutoverGuard.transitionToDraining({
          cutoverStore,
          expectedEpoch: 0,
          updatedBy: 'ops',
          reason: 'drain'
        });

        await expect(tunnelEndpointReprovision.startReprovision({
          tunnelId,
          orgList: [orgId],
          usePrivateEndpoints: true,
          target,
          user: { username: 'admin' }
        })).rejects.toThrow(/draining|quiescence|blocked/i);

        await broker.deviceConnectionOpened('dev-a-machine');
        const processor = queueProcessors['dev-a-machine'];
        const fencedJob = {
          id: 'fenced-during-draining',
          data: {
            message: {
              fence: {
                version: 1,
                opId: 'op-fenced-1',
                revision: 1,
                entityType: 'tunnel',
                entityId: tunnelId,
                machineId: 'dev-a-machine',
                side: 'deviceA',
                action: 'reprovision'
              }
            },
            response: { method: 'fencedOutbox', data: {} },
            metadata: {
              target: 'dev-a-machine',
              username: 'admin',
              org: orgId,
              init: false,
              jobUpdated: false
            }
          }
        };

        await expect(processor(fencedJob)).rejects.toThrow(/fenced_only|draining|blocked/i);
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();
      });

    test(
      'fails closed when durable cutover state is missing or deleted while guard is enabled',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;

        // Uninitialized cutover store fails closed for producer & startup
        await expect(cutoverGuard.validateStartupCompatibility({
          cutoverStore,
          workerStore,
          configs: mockConfigs
        })).rejects.toThrow(/not initialized/i);

        await expect(cutoverGuard.assertLegacyConsumerAdmission({
          configs: mockConfigs,
          job: makeLegacyJob()
        })).rejects.toThrow(/not initialized/i);
      });
  });

  describe('Finding 1: Complete old+new worker inventory & independent evidence', () => {
    async function setupDrainingWithActiveNewWorker (newIds = ['worker-new-1']) {
      await cutoverGuard.initializeCutoverState({
        cutoverStore,
        updatedBy: 'ops-admin',
        reason: 'init'
      });
      await cutoverGuard.transitionToDraining({
        cutoverStore,
        expectedEpoch: 0,
        updatedBy: 'ops-admin',
        reason: 'drain'
      });
      for (const workerId of newIds) {
        await cutoverGuard.registerWorkerCapability({
          workerStore,
          workerId,
          configs: {
            get: (k) => ({
              brokerCutoverGuardEnabled: true,
              brokerPreDispatchFenceEnabled: true,
              brokerOutboxRelayEnabled: true
            }[k])
          },
          supportsCutoverGuard: true,
          guardVersion: 1
        });
      }
    }

    test(
      'refuses draining -> fenced_only when expectedWorkerIds or expectedOldWorkerIds is omitted',
      async () => {
        await setupDrainingWithActiveNewWorker(['worker-new-1']);

        // Omitting expectedWorkerIds (previously optional) MUST fail closed
        await expect(cutoverGuard.transitionToFencedOnly({
          cutoverStore,
          workerStore,
          expectedEpoch: 1,
          updatedBy: 'ops-admin',
          reason: 'missing expected new workers',
          expectedOldWorkerIds: ['worker-old-1'],
          attestation: {
            oldWorkersTerminatedConfirmed: true,
            kueDrainVerifiedConfirmed: true,
            attestedBy: 'ops-admin',
            attestationTicket: 'CHG-601',
            drainingEpoch: 1,
            oldWorkerEvidence: [{
              workerId: 'worker-old-1',
              verifiedRetired: true,
              verificationMethod: 'systemd-stop-and-host-ps-check',
              evidenceRef: 'CHG-601:host-1:ps-empty',
              verifiedAt: new Date()
            }]
          }
        })).rejects.toThrow(/expected.*worker|inventory/i);

        // Omitting expectedOldWorkerIds MUST fail closed
        await expect(cutoverGuard.transitionToFencedOnly({
          cutoverStore,
          workerStore,
          expectedEpoch: 1,
          updatedBy: 'ops-admin',
          reason: 'missing expected old workers',
          expectedWorkerIds: ['worker-new-1'],
          attestation: {
            oldWorkersTerminatedConfirmed: true,
            kueDrainVerifiedConfirmed: true,
            attestedBy: 'ops-admin',
            attestationTicket: 'CHG-602',
            drainingEpoch: 1
          }
        })).rejects.toThrow(/expected.*old.*worker|inventory/i);

        // assertAllWorkersSupportGuard itself MUST require explicit expectedWorkerIds
        await expect(cutoverGuard.assertAllWorkersSupportGuard({
          workerStore,
          minGuardVersion: 1,
          requireFencedFlags: true
        })).rejects.toThrow(/expected.*worker|inventory/i);
      }
    );

    test(
      'registry absence of an old worker NEVER implies termination without independent evidence',
      async () => {
        await setupDrainingWithActiveNewWorker(['worker-new-1']);
        // worker-old-1 is NOT in DispatchWorkerCapability at all (e.g. pre-guard process)

        // Missing oldWorkerEvidence -> MUST refuse
        await expect(cutoverGuard.transitionToFencedOnly({
          cutoverStore,
          workerStore,
          expectedEpoch: 1,
          updatedBy: 'ops-admin',
          reason: 'old worker not in registry',
          expectedWorkerIds: ['worker-new-1'],
          expectedOldWorkerIds: ['worker-old-1'],
          attestation: {
            oldWorkersTerminatedConfirmed: true,
            kueDrainVerifiedConfirmed: true,
            attestedBy: 'ops-admin',
            attestationTicket: 'CHG-603',
            drainingEpoch: 1
          }
        })).rejects.toThrow(/evidence|retired|quiescence/i);

        // Claiming verificationMethod=registry_absence or inferredFromRegistryAbsence -> refuse
        await expect(cutoverGuard.transitionToFencedOnly({
          cutoverStore,
          workerStore,
          expectedEpoch: 1,
          updatedBy: 'ops-admin',
          reason: 'inferred from registry absence',
          expectedWorkerIds: ['worker-new-1'],
          expectedOldWorkerIds: ['worker-old-1'],
          attestation: {
            oldWorkersTerminatedConfirmed: true,
            kueDrainVerifiedConfirmed: true,
            inferredFromRegistryAbsence: true,
            attestedBy: 'ops-admin',
            attestationTicket: 'CHG-604',
            drainingEpoch: 1,
            oldWorkerEvidence: [{
              workerId: 'worker-old-1',
              verifiedRetired: true,
              verificationMethod: 'registry_absence',
              evidenceRef: 'CHG-604:not-found-in-mongo',
              verifiedAt: new Date()
            }]
          }
        })).rejects.toThrow(/registry|infer|unsafe/i);

        // Partial evidence covering only 1 of 2 expected old workers -> MUST refuse
        await expect(cutoverGuard.transitionToFencedOnly({
          cutoverStore,
          workerStore,
          expectedEpoch: 1,
          updatedBy: 'ops-admin',
          reason: 'incomplete old worker evidence',
          expectedWorkerIds: ['worker-new-1'],
          expectedOldWorkerIds: ['worker-old-1', 'worker-old-2'],
          attestation: {
            oldWorkersTerminatedConfirmed: true,
            kueDrainVerifiedConfirmed: true,
            attestedBy: 'ops-admin',
            attestationTicket: 'CHG-605',
            drainingEpoch: 1,
            oldWorkerEvidence: [{
              workerId: 'worker-old-1',
              verifiedRetired: true,
              verificationMethod: 'systemd-stop-and-host-ps-check',
              evidenceRef: 'CHG-605:host-1:ps-empty',
              verifiedAt: new Date()
            }]
          }
        })).rejects.toThrow(/worker-old-2|incomplete|evidence/i);
      }
    );

    test(
      'refuses missing expected new worker, unexpected active worker, and overlapping inventory',
      async () => {
        await setupDrainingWithActiveNewWorker(['worker-new-1', 'worker-rogue-9']);

        const validOldEvidence = [{
          workerId: 'worker-old-1',
          verifiedRetired: true,
          verificationMethod: 'k8s-pod-terminated-and-node-ps-check',
          evidenceRef: 'CHG-606:node-a:terminated',
          verifiedAt: new Date()
        }];

        // Missing expected new worker (worker-new-2 not registered) -> MUST refuse
        await expect(cutoverGuard.transitionToFencedOnly({
          cutoverStore,
          workerStore,
          expectedEpoch: 1,
          updatedBy: 'ops-admin',
          reason: 'missing expected new worker',
          expectedWorkerIds: ['worker-new-1', 'worker-new-2'],
          expectedOldWorkerIds: ['worker-old-1'],
          attestation: {
            oldWorkersTerminatedConfirmed: true,
            kueDrainVerifiedConfirmed: true,
            attestedBy: 'ops-admin',
            attestationTicket: 'CHG-606',
            drainingEpoch: 1,
            oldWorkerEvidence: validOldEvidence
          }
        })).rejects.toThrow(/worker-new-2|missing/i);

        // Unexpected active worker (worker-rogue-9 not in expectedWorkerIds) -> MUST refuse
        await expect(cutoverGuard.transitionToFencedOnly({
          cutoverStore,
          workerStore,
          expectedEpoch: 1,
          updatedBy: 'ops-admin',
          reason: 'unexpected active worker in registry',
          expectedWorkerIds: ['worker-new-1'],
          expectedOldWorkerIds: ['worker-old-1'],
          attestation: {
            oldWorkersTerminatedConfirmed: true,
            kueDrainVerifiedConfirmed: true,
            attestedBy: 'ops-admin',
            attestationTicket: 'CHG-607',
            drainingEpoch: 1,
            oldWorkerEvidence: validOldEvidence
          }
        })).rejects.toThrow(/worker-rogue-9|unexpected|inventory/i);

        // Overlapping old & new worker IDs -> MUST refuse
        await expect(cutoverGuard.transitionToFencedOnly({
          cutoverStore,
          workerStore,
          expectedEpoch: 1,
          updatedBy: 'ops-admin',
          reason: 'overlap',
          expectedWorkerIds: ['worker-new-1', 'worker-rogue-9'],
          expectedOldWorkerIds: ['worker-new-1'],
          attestation: {
            oldWorkersTerminatedConfirmed: true,
            kueDrainVerifiedConfirmed: true,
            attestedBy: 'ops-admin',
            attestationTicket: 'CHG-608',
            drainingEpoch: 1,
            oldWorkerEvidence: [{
              workerId: 'worker-new-1',
              verifiedRetired: true,
              verificationMethod: 'systemd-stop-and-host-ps-check',
              evidenceRef: 'CHG-608:overlap',
              verifiedAt: new Date()
            }]
          }
        })).rejects.toThrow(/overlap|disjoint/i);
      }
    );

    test(
      'succeeds with complete old+new inventory + independent operator evidence and records ' +
      'that MongoDB cannot prove operator evidence',
      async () => {
        await setupDrainingWithActiveNewWorker(['worker-new-1', 'worker-new-2']);

        const fencedDoc = await cutoverGuard.transitionToFencedOnly({
          cutoverStore,
          workerStore,
          expectedEpoch: 1,
          updatedBy: 'ops-admin',
          reason: 'Complete inventory verified and old processes confirmed retired out-of-band',
          expectedWorkerIds: ['worker-new-1', 'worker-new-2'],
          expectedOldWorkerIds: ['worker-old-1', 'worker-old-2'],
          attestation: {
            oldWorkersTerminatedConfirmed: true,
            kueDrainVerifiedConfirmed: true,
            attestedBy: 'ops-admin',
            attestationTicket: 'CHG-610',
            drainingEpoch: 1,
            oldWorkerEvidence: [
              {
                workerId: 'worker-old-1',
                verifiedRetired: true,
                verificationMethod: 'systemd-stop-and-host-ps-audit',
                evidenceRef: 'CHG-610:host-1:ps-empty',
                verifiedAt: new Date()
              },
              {
                workerId: 'worker-old-2',
                verifiedRetired: true,
                verificationMethod: 'systemd-stop-and-host-ps-audit',
                evidenceRef: 'CHG-610:host-2:ps-empty',
                verifiedAt: new Date()
              }
            ]
          }
        });

        expect(fencedDoc.mode).toBe('fenced_only');
        expect(fencedDoc.epoch).toBe(2);
        expect(fencedDoc.quiescenceGate.expectedNewWorkerIds)
          .toEqual(['worker-new-1', 'worker-new-2']);
        expect(fencedDoc.quiescenceGate.expectedOldWorkerIds)
          .toEqual(['worker-old-1', 'worker-old-2']);
        expect(fencedDoc.quiescenceGate.oldWorkerEvidence).toHaveLength(2);
        expect(fencedDoc.quiescenceGate.operatorEvidenceUnverifiableByDb).toBe(true);
      }
    );
  });

  describe('Finding 2 P0: Fresh-process OFF restart & DB failure after durable cutover', () => {
    async function advanceDurableStateToFencedOnly () {
      await cutoverGuard.initializeCutoverState({
        cutoverStore,
        updatedBy: 'ops-admin',
        reason: 'init'
      });
      await cutoverGuard.transitionToDraining({
        cutoverStore,
        expectedEpoch: 0,
        updatedBy: 'ops-admin',
        reason: 'drain'
      });
      await cutoverGuard.registerWorkerCapability({
        workerStore,
        workerId: 'worker-new-1',
        configs: {
          get: (k) => ({
            brokerCutoverGuardEnabled: true,
            brokerPreDispatchFenceEnabled: true,
            brokerOutboxRelayEnabled: true
          }[k])
        },
        supportsCutoverGuard: true,
        guardVersion: 1
      });
      await cutoverGuard.transitionToFencedOnly({
        cutoverStore,
        workerStore,
        expectedEpoch: 1,
        updatedBy: 'ops-admin',
        reason: 'complete cutover',
        expectedWorkerIds: ['worker-new-1'],
        expectedOldWorkerIds: ['worker-old-1'],
        attestation: {
          oldWorkersTerminatedConfirmed: true,
          kueDrainVerifiedConfirmed: true,
          attestedBy: 'ops-admin',
          attestationTicket: 'CHG-700',
          drainingEpoch: 1,
          oldWorkerEvidence: [{
            workerId: 'worker-old-1',
            verifiedRetired: true,
            verificationMethod: 'systemd-stop-and-host-ps-audit',
            evidenceRef: 'CHG-700:host-1:ps-empty',
            verifiedAt: new Date()
          }]
        }
      });
    }

    test(
      'simulated fresh-process OFF restart after fenced_only starts the queue without a cutover ' +
      'baseline while direct job dispatch and legacy producer still fail closed',
      async () => {
        // First initialize explicit legacy baseline and capture a processor reference
        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'init'
        });
        await broker.deviceConnectionOpened('dev-a-machine');
        const capturedProcessor = queueProcessors['dev-a-machine'];
        expect(typeof capturedProcessor).toBe('function');

        await advanceDurableStateToFencedOnly();

        // Simulate a brand-new fresh process restarting with ALL cutover/fence flags OFF
        // (empty in-process high-water mark, empty startup state)
        cutoverGuard.resetRuntime();
        mockConfigState.brokerCutoverGuardEnabled = false;
        mockConfigState.brokerPreDispatchFenceEnabled = false;
        mockConfigState.brokerOutboxRelayEnabled = false;
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });

        expect(cutoverGuard.getObservedHighWater()).toBeNull();

        // 1. With all flags OFF, deviceConnectionOpened starts the queue WITHOUT requiring a
        // cutover baseline (flags-OFF deploy stays bootable); per-job dispatch still fails closed.
        mockStartQueue.mockClear();
        mockDeviceDisconnect.mockClear();
        await broker.deviceConnectionOpened('dev-fresh-off');
        expect(mockStartQueue).toHaveBeenCalledWith('dev-fresh-off', expect.any(Function));
        expect(mockDeviceDisconnect).not.toHaveBeenCalledWith('dev-fresh-off');

        // Reset again so high-water mark is completely empty before direct processor check
        cutoverGuard.resetRuntime();
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });
        expect(cutoverGuard.getObservedHighWater()).toBeNull();

        // 2. Direct broker deviceProcessor invocation MUST fail closed with zero socket sends
        mockDeviceSendMessage.mockClear();
        await expect(capturedProcessor(makeLegacyJob({ id: 'fresh-off-legacy-job' })))
          .rejects.toThrow(/cutover|fenced_only|disabled|blocked/i);
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();

        // Reset again so high-water mark is completely empty before producer check
        cutoverGuard.resetRuntime();
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });
        expect(cutoverGuard.getObservedHighWater()).toBeNull();

        // 3. Producer startReprovision MUST fail closed with zero Kue enqueues
        const { orgId, tunnelId, tunnel, target } = makeTunnelFixture();
        mockTunnelFindOne.mockImplementation(() => makeQueryChain(tunnel));
        mockQueueAddJob.mockClear();
        await expect(tunnelEndpointReprovision.startReprovision({
          tunnelId,
          orgList: [orgId],
          usePrivateEndpoints: true,
          target,
          user: { username: 'admin' }
        })).rejects.toThrow(/cutover|fenced_only|disabled|blocked/i);
        expect(mockQueueAddJob).not.toHaveBeenCalled();
      }
    );

    test(
      'simulated fresh-process OFF restart does not read cutover DB at startup/connection but ' +
      'direct job dispatch and legacy producer still fail closed when the DB is unavailable',
      async () => {
        // Capture processor from an initialized legacy baseline before simulating DB outage
        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'init'
        });
        await broker.deviceConnectionOpened('dev-a-machine');
        const capturedProcessor = queueProcessors['dev-a-machine'];

        const failingStore = {
          findOne: jest.fn(async () => {
            throw new Error('MongoServerSelectionError: connection refused');
          })
        };

        cutoverGuard.resetRuntime();
        mockConfigState.brokerCutoverGuardEnabled = false;
        mockConfigState.brokerPreDispatchFenceEnabled = false;
        mockConfigState.brokerOutboxRelayEnabled = false;
        cutoverGuard.configureRuntime({
          cutoverStore: failingStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });

        // 1. With all flags OFF, startup compatibility returns the fast all-off result without
        // reading the (unavailable) cutover DB.
        await expect(broker.validateStartupCompatibility()).resolves.toEqual({
          skipped: true,
          guardEnabled: false,
          reason: 'all_broker_flags_off'
        });
        expect(failingStore.findOne).not.toHaveBeenCalled();

        // 2. deviceConnectionOpened starts the queue without touching the cutover DB
        mockStartQueue.mockClear();
        mockDeviceDisconnect.mockClear();
        await broker.deviceConnectionOpened('dev-db-down');
        expect(mockStartQueue).toHaveBeenCalledWith('dev-db-down', expect.any(Function));
        expect(mockDeviceDisconnect).not.toHaveBeenCalledWith('dev-db-down');

        // 3. Direct deviceProcessor fails closed with zero socket sends
        mockDeviceSendMessage.mockClear();
        await expect(capturedProcessor(makeLegacyJob({ id: 'db-down-legacy-job' })))
          .rejects.toThrow(/Failed to read durable cutover state|Mongo/i);
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();

        // 4. Producer fails closed with zero queue enqueues
        const { orgId, tunnelId, tunnel, target } = makeTunnelFixture();
        mockTunnelFindOne.mockImplementation(() => makeQueryChain(tunnel));
        mockQueueAddJob.mockClear();
        await expect(tunnelEndpointReprovision.startReprovision({
          tunnelId,
          orgList: [orgId],
          usePrivateEndpoints: true,
          target,
          user: { username: 'admin' }
        })).rejects.toThrow(/Failed to read durable cutover state|Mongo/i);
        expect(mockQueueAddJob).not.toHaveBeenCalled();
      }
    );
  });

  describe('Safe Pre-Cutover Baseline Protocol & Durable Monotonic Marker', () => {
    test(
      'fresh flag-OFF process fails closed on the direct cutover check when DispatchCutoverState ' +
      'is missing/uninitialized, while deviceConnectionOpened still starts the queue',
      async () => {
        // Brand-new empty stores (cannot distinguish pristine legacy from dropped collections)
        expect(cutoverStore._docs).toHaveLength(0);
        expect(markerStore._docs).toHaveLength(0);

        await expect(cutoverGuard.validateStartupCompatibility({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        })).rejects.toThrow(/uninitialized|baseline|initializeCutoverState/i);
        expect(cutoverGuard.isStartupCompatibilityValidated()).toBe(false);

        // With all broker flags OFF, deviceConnectionOpened does not require a baseline and
        // starts the queue; per-job dispatch below still fails closed.
        mockStartQueue.mockClear();
        mockDeviceDisconnect.mockClear();
        await broker.deviceConnectionOpened('dev-uninit');
        expect(mockStartQueue).toHaveBeenCalledWith('dev-uninit', expect.any(Function));
        expect(mockDeviceDisconnect).not.toHaveBeenCalledWith('dev-uninit');

        const { orgId, tunnelId, tunnel, target } = makeTunnelFixture();
        mockTunnelFindOne.mockImplementation(() => makeQueryChain(tunnel));
        mockQueueAddJob.mockClear();
        await expect(tunnelEndpointReprovision.startReprovision({
          tunnelId,
          orgList: [orgId],
          usePrivateEndpoints: true,
          target,
          user: { username: 'admin' }
        })).rejects.toThrow(/uninitialized|baseline|initializeCutoverState/i);
        expect(mockQueueAddJob).not.toHaveBeenCalled();
      }
    );

    test(
      'broker.deviceConnectionOpened starts the queue with all flags OFF and no ' +
      'cutover baseline, but still fails closed when a broker flag is ON',
      async () => {
        // No baseline seeded in any store.
        expect(cutoverStore._docs).toHaveLength(0);
        expect(markerStore._docs).toHaveLength(0);

        // All flags OFF -> connection succeeds without requiring a cutover baseline.
        mockStartQueue.mockClear();
        mockDeviceDisconnect.mockClear();
        await broker.deviceConnectionOpened('dev-all-off');
        expect(mockStartQueue).toHaveBeenCalledWith('dev-all-off', expect.any(Function));
        expect(mockDeviceDisconnect).not.toHaveBeenCalledWith('dev-all-off');

        // A single broker flag ON restores fail-closed startup validation on an uninitialized DB.
        mockConfigState.brokerCutoverGuardEnabled = true;
        cutoverGuard.resetRuntime();
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });

        mockStartQueue.mockClear();
        mockDeviceDisconnect.mockClear();
        await broker.deviceConnectionOpened('dev-guard-on');
        expect(mockStartQueue).not.toHaveBeenCalled();
        expect(mockDeviceDisconnect).toHaveBeenCalledWith('dev-guard-on');
      }
    );

    test(
      'missing DispatchCutoverState after durable monotonic marker init or advance fails closed ' +
      'on a fresh flag-OFF process',
      async () => {
        // 1. Initialize baseline, then delete DispatchCutoverState leaving marker at epoch 0
        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'baseline'
        });
        cutoverStore._docs.length = 0;

        cutoverGuard.resetRuntime();
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });

        await expect(cutoverGuard.validateStartupCompatibility({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        })).rejects.toMatchObject({ code: 'CUTOVER_STATE_MISSING_AFTER_INIT' });

        // 2. Advance marker to draining (epoch 1) with state missing -> fails closed as advanced
        markerStore._docs[0].highestMode = 'draining';
        markerStore._docs[0].highestEpoch = 1;
        markerStore._docs[0].highestRank = 1;
        markerStore._docs[0].lastAdvancedAt = new Date();

        cutoverGuard.resetRuntime();
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });

        await expect(cutoverGuard.validateStartupCompatibility({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        })).rejects.toMatchObject({ code: 'CUTOVER_STATE_MISSING_AFTER_ADVANCE' });

        // initializeCutoverState MUST refuse to reset legacy when durable marker already advanced
        await expect(cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'attempt reset after delete'
        })).rejects.toMatchObject({ code: 'CUTOVER_MONOTONICITY_MARKER_VIOLATION' });
      }
    );

    test(
      'missing DispatchCutoverState with existing DispatchWorkerCapability records fails closed',
      async () => {
        // Seed a legitimate baseline + registered worker, then simulate out-of-band deletion of
        // DispatchCutoverState & DispatchCutoverMarker leaving only the worker capability record
        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'seed baseline before worker registration'
        });
        await cutoverGuard.registerWorkerCapability({
          cutoverStore,
          markerStore,
          workerStore,
          workerId: 'worker-existing-1',
          configs: mockConfigs,
          supportsCutoverGuard: true,
          guardVersion: 1
        });
        cutoverStore._docs.length = 0;
        markerStore._docs.length = 0;

        cutoverGuard.resetRuntime();
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });

        await expect(cutoverGuard.validateStartupCompatibility({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        })).rejects.toMatchObject({ code: 'CUTOVER_STATE_MISSING_WITH_WORKER_RECORDS' });
      }
    );

    test(
      'restoring DispatchCutoverState to legacy (epoch 0) below advanced durable marker fails ' +
      'closed, and deleting durable marker alone fails closed',
      async () => {
        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'init'
        });
        await cutoverGuard.transitionToDraining({
          cutoverStore,
          markerStore,
          expectedEpoch: 0,
          updatedBy: 'ops-admin',
          reason: 'drain'
        });

        // Simulate partial backup restore reverting DispatchCutoverState back to legacy (epoch 0)
        // while durable monotonic marker stays at draining (epoch 1)
        cutoverStore._docs[0].mode = 'legacy';
        cutoverStore._docs[0].epoch = 0;

        cutoverGuard.resetRuntime();
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });

        await expect(cutoverGuard.validateStartupCompatibility({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        })).rejects.toMatchObject({ code: 'CUTOVER_MONOTONICITY_MARKER_VIOLATION' });

        // Deleting marker alone while state is present MUST also fail closed
        markerStore._docs.length = 0;
        cutoverGuard.resetRuntime();
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });

        await expect(cutoverGuard.validateStartupCompatibility({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        })).rejects.toMatchObject({ code: 'CUTOVER_MARKER_MISSING' });
      }
    );

    test(
      'flag-OFF process does NOT silently cache legacy compatibility indefinitely: post-startup ' +
      'deletion or advance immediately fails closed on the next broker job',
      async () => {
        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'init'
        });

        // Start cleanly on initialized legacy baseline with local flag OFF. The all-off
        // connection path does not validate a baseline up front.
        await broker.deviceConnectionOpened('dev-a-machine');
        const processor = queueProcessors['dev-a-machine'];
        expect(cutoverGuard.isStartupCompatibilityValidated()).toBe(false);

        // First non-scoped job passes while baseline is intact and validates compatibility.
        const nonScopedJob = makeLegacyJob({ id: 'non-scoped-1', method: 'modify' });
        await expect(processor(nonScopedJob)).resolves.toBe(true);
        expect(cutoverGuard.isStartupCompatibilityValidated()).toBe(true);
        expect(mockDeviceSendMessage).toHaveBeenCalledTimes(2);

        // Now DispatchCutoverState is deleted out-of-band (e.g. accidental drop/restore)
        cutoverStore._docs.length = 0;
        mockDeviceSendMessage.mockClear();

        // Next job MUST NOT trust cached legacy startup verdict — must re-read DB & fail closed!
        await expect(processor(makeLegacyJob({ id: 'non-scoped-after-delete', method: 'modify' })))
          .rejects.toMatchObject({ code: 'CUTOVER_STATE_MISSING_AFTER_INIT' });
        expect(mockDeviceSendMessage).not.toHaveBeenCalled();
        expect(cutoverGuard.isStartupCompatibilityValidated()).toBe(false);
      }
    );

    test(
      'initializeCutoverState fails closed when marker is missing after advanced draining or ' +
      'fenced_only state (never recreates marker or erases partial-restore evidence) and startup ' +
      'still blocks',
      async () => {
        // --- Case 1: advanced draining (epoch 1) with missing marker ---
        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'baseline'
        });
        await cutoverGuard.transitionToDraining({
          cutoverStore,
          markerStore,
          expectedEpoch: 0,
          updatedBy: 'ops-admin',
          reason: 'advance to draining'
        });

        // Simulate missing marker (deletion or partial backup restore)
        markerStore._docs.length = 0;

        cutoverGuard.resetRuntime();
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });

        await expect(cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'attempt init while marker missing after draining'
        })).rejects.toMatchObject({ code: 'CUTOVER_MARKER_MISSING_AFTER_ADVANCE', status: 409 });

        // Partial-restore / missing-marker evidence MUST NOT be erased
        expect(markerStore._docs).toHaveLength(0);
        expect(cutoverStore._docs).toHaveLength(1);
        expect(cutoverStore._docs[0].mode).toBe('draining');

        // Startup MUST still block
        await expect(cutoverGuard.validateStartupCompatibility({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        })).rejects.toMatchObject({ code: 'CUTOVER_MARKER_MISSING' });
        expect(cutoverGuard.isStartupCompatibilityValidated()).toBe(false);

        mockStartQueue.mockClear();
        mockDeviceDisconnect.mockClear();
        await broker.deviceConnectionOpened('dev-missing-marker-draining');
        // All broker flags OFF: connection skips the cutover read and starts the queue.
        expect(mockStartQueue).toHaveBeenCalledWith(
          'dev-missing-marker-draining',
          expect.any(Function)
        );
        expect(mockDeviceDisconnect).not.toHaveBeenCalledWith('dev-missing-marker-draining');

        // --- Case 2: advanced fenced_only (epoch 2) with missing marker ---
        // Restore marker cleanly in test fixture so we can legitimately transition to fenced_only
        markerStore._docs.push({
          scope: cutoverGuard.SCOPED_REPROVISION_SCOPE,
          highestMode: 'draining',
          highestEpoch: 1,
          highestRank: 1,
          baselineInitialized: true,
          baselineInitializedAt: new Date(),
          lastAdvancedAt: new Date(),
          updatedBy: 'ops-admin',
          lastTransitionReason: 'fixture restore before fenced_only'
        });
        await cutoverGuard.registerWorkerCapability({
          workerStore,
          workerId: 'worker-new-1',
          configs: {
            get: (k) => ({
              brokerCutoverGuardEnabled: true,
              brokerPreDispatchFenceEnabled: true,
              brokerOutboxRelayEnabled: true
            }[k])
          },
          supportsCutoverGuard: true,
          guardVersion: 1
        });
        await cutoverGuard.transitionToFencedOnly({
          cutoverStore,
          markerStore,
          workerStore,
          expectedEpoch: 1,
          updatedBy: 'ops-admin',
          reason: 'advance to fenced_only',
          expectedWorkerIds: ['worker-new-1'],
          expectedOldWorkerIds: ['worker-old-1'],
          attestation: {
            oldWorkersTerminatedConfirmed: true,
            kueDrainVerifiedConfirmed: true,
            attestedBy: 'ops-admin',
            attestationTicket: 'CHG-201',
            drainingEpoch: 1,
            oldWorkerEvidence: [{
              workerId: 'worker-old-1',
              verifiedRetired: true,
              verificationMethod: 'systemd-stop-and-host-ps-audit',
              evidenceRef: 'CHG-201:host-1:ps-empty',
              verifiedAt: new Date()
            }]
          }
        });

        // Delete marker after fenced_only
        markerStore._docs.length = 0;

        cutoverGuard.resetRuntime();
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });

        await expect(cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'attempt init while marker missing after fenced_only'
        })).rejects.toMatchObject({ code: 'CUTOVER_MARKER_MISSING_AFTER_ADVANCE', status: 409 });

        expect(markerStore._docs).toHaveLength(0);
        expect(cutoverStore._docs[0].mode).toBe('fenced_only');

        // Startup MUST still block even with guard flag ON
        const guardOnConfigs = {
          get: (k) => ({
            brokerCutoverGuardEnabled: true,
            brokerPreDispatchFenceEnabled: true,
            brokerOutboxRelayEnabled: true
          }[k])
        };
        await expect(cutoverGuard.validateStartupCompatibility({
          cutoverStore,
          markerStore,
          workerStore,
          configs: guardOnConfigs
        })).rejects.toMatchObject({ code: 'CUTOVER_MARKER_MISSING' });
        expect(cutoverGuard.isStartupCompatibilityValidated()).toBe(false);

        // --- Case 3: advanced state with stale epoch-0 marker also fails closed ---
        markerStore._docs.push({
          scope: cutoverGuard.SCOPED_REPROVISION_SCOPE,
          highestMode: 'legacy',
          highestEpoch: 0,
          highestRank: 0,
          baselineInitialized: true,
          baselineInitializedAt: new Date(),
          lastAdvancedAt: null,
          updatedBy: 'ops-admin',
          lastTransitionReason: 'stale epoch-0 marker'
        });
        cutoverGuard.resetRuntime();
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });
        await expect(cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'attempt init with advanced state and epoch-0 marker'
        })).rejects.toMatchObject({ code: 'CUTOVER_STATE_ALREADY_ADVANCED', status: 409 });
        expect(markerStore._docs[0].highestEpoch).toBe(0);
      }
    );

    test(
      'initializeCutoverState aborts the replica-set transaction on second write failure so ' +
      'NEITHER DispatchCutoverState nor DispatchCutoverMarker is committed',
      async () => {
        expect(cutoverStore._docs).toHaveLength(0);
        expect(markerStore._docs).toHaveLength(0);

        const stateCreateSpy = jest.spyOn(cutoverStore, 'create');
        const markerCreateSpy = jest.spyOn(markerStore, 'create')
          .mockRejectedValueOnce(new Error('Simulated process crash before marker write'));

        await expect(cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'initial baseline write'
        })).rejects.toMatchObject({ code: 'CUTOVER_BASELINE_TXN_ABORTED', status: 503 });

        // Single replica-set session with majority write concern was used & aborted cleanly
        expect(txDb.startSession).toHaveBeenCalledTimes(1);
        const session = txDb._sessions[0];
        expect(session.startTransaction).toHaveBeenCalledWith(expect.objectContaining({
          writeConcern: expect.objectContaining({ w: 'majority' })
        }));
        expect(stateCreateSpy).toHaveBeenCalledWith(
          [expect.objectContaining({
            scope: cutoverGuard.SCOPED_REPROVISION_SCOPE,
            mode: 'legacy',
            epoch: 0
          })],
          { session }
        );
        expect(markerCreateSpy).toHaveBeenCalledWith(
          [expect.objectContaining({
            scope: cutoverGuard.SCOPED_REPROVISION_SCOPE,
            highestMode: 'legacy',
            highestEpoch: 0,
            highestRank: 0,
            baselineInitialized: true
          })],
          { session }
        );
        expect(session.abortTransaction).toHaveBeenCalledTimes(1);
        expect(session.commitTransaction).not.toHaveBeenCalled();
        expect(session.endSession).toHaveBeenCalledTimes(1);

        markerCreateSpy.mockRestore();

        // NEITHER record may be stranded after abort
        expect(cutoverStore._docs).toHaveLength(0);
        expect(markerStore._docs).toHaveLength(0);

        // First-write failure also aborts cleanly and leaves neither record
        stateCreateSpy.mockRejectedValueOnce(new Error('Simulated primary write error'));
        await expect(cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'first write failure'
        })).rejects.toMatchObject({ code: 'CUTOVER_BASELINE_TXN_ABORTED', status: 503 });
        expect(txDb._sessions[1].abortTransaction).toHaveBeenCalledTimes(1);
        expect(txDb._sessions[1].commitTransaction).not.toHaveBeenCalled();
        expect(txDb._sessions[1].endSession).toHaveBeenCalledTimes(1);
        expect(cutoverStore._docs).toHaveLength(0);
        expect(markerStore._docs).toHaveLength(0);

        // Subsequent retry succeeds atomically in a new transaction
        const initialized = await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'clean retry after abort'
        });
        expect(initialized).toMatchObject({ mode: 'legacy', epoch: 0 });
        expect(cutoverStore._docs).toHaveLength(1);
        expect(markerStore._docs).toHaveLength(1);
        expect(txDb._sessions[2].commitTransaction).toHaveBeenCalledTimes(1);
        expect(txDb._sessions[2].endSession).toHaveBeenCalledTimes(1);
      }
    );

    test(
      'initializeCutoverState fails closed when replica-set transactions are unavailable or ' +
      'unsupported (NEVER falls back to two nontransactional writes)',
      async () => {
        // 1. Missing db / startSession
        const noSessionCutover = createInMemoryCutoverStore({ db: null });
        const noSessionMarker = createInMemoryMarkerStore({ db: null });
        const noSessStateSpy = jest.spyOn(noSessionCutover, 'create');
        const noSessMarkerSpy = jest.spyOn(noSessionMarker, 'create');

        await expect(cutoverGuard.initializeCutoverState({
          cutoverStore: noSessionCutover,
          markerStore: noSessionMarker,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'no session available'
        })).rejects.toMatchObject({ code: 'CUTOVER_TRANSACTION_UNAVAILABLE', status: 503 });
        expect(noSessStateSpy).not.toHaveBeenCalled();
        expect(noSessMarkerSpy).not.toHaveBeenCalled();
        expect(noSessionCutover._docs).toHaveLength(0);
        expect(noSessionMarker._docs).toHaveLength(0);

        // 2. Mismatched connections between DispatchCutoverState and DispatchCutoverMarker
        const dbA = createInMemoryTransactionDb();
        const dbB = createInMemoryTransactionDb();
        const mismatchedState = createInMemoryCutoverStore({ db: dbA });
        const mismatchedMarker = createInMemoryMarkerStore({ db: dbB });

        await expect(cutoverGuard.initializeCutoverState({
          cutoverStore: mismatchedState,
          markerStore: mismatchedMarker,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'mismatched connections'
        })).rejects.toMatchObject({
          code: 'CUTOVER_TRANSACTION_CONNECTION_MISMATCH',
          status: 503
        });
        expect(dbA.startSession).not.toHaveBeenCalled();
        expect(dbB.startSession).not.toHaveBeenCalled();
        expect(mismatchedState._docs).toHaveLength(0);
        expect(mismatchedMarker._docs).toHaveLength(0);

        // 3. Standalone MongoDB rejecting transactions (Mongo IllegalOperation code 20)
        const standaloneDb = createInMemoryTransactionDb();
        const standaloneState = createInMemoryCutoverStore({ db: standaloneDb });
        const standaloneMarker = createInMemoryMarkerStore({ db: standaloneDb });
        const standaloneErr = new Error(
          'Transaction numbers are only allowed on a replica set member or mongos'
        );
        standaloneErr.code = 20;
        standaloneErr.codeName = 'IllegalOperation';
        const standaloneStateCreateSpy = jest.spyOn(standaloneState, 'create')
          .mockRejectedValueOnce(standaloneErr);
        const standaloneMarkerCreateSpy = jest.spyOn(standaloneMarker, 'create');

        await expect(cutoverGuard.initializeCutoverState({
          cutoverStore: standaloneState,
          markerStore: standaloneMarker,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'standalone mongo unsupported'
        })).rejects.toMatchObject({ code: 'CUTOVER_TRANSACTION_UNSUPPORTED', status: 503 });

        expect(standaloneStateCreateSpy).toHaveBeenCalledTimes(1);
        expect(standaloneMarkerCreateSpy).not.toHaveBeenCalled();
        expect(standaloneState._docs).toHaveLength(0);
        expect(standaloneMarker._docs).toHaveLength(0);
        expect(standaloneDb._sessions[0].abortTransaction).toHaveBeenCalledTimes(1);
        expect(standaloneDb._sessions[0].endSession).toHaveBeenCalledTimes(1);
      }
    );

    test(
      'initializeCutoverState fails closed without self-heal on pre-existing partial pair ' +
      '(state-only without marker) and startup remains blocked',
      async () => {
        // Pre-existing legacy state doc without marker (e.g. legacy partial write / deleted marker)
        cutoverStore._docs.push({
          _id: new mongoose.Types.ObjectId(),
          scope: cutoverGuard.SCOPED_REPROVISION_SCOPE,
          mode: 'legacy',
          epoch: 0,
          minGuardVersion: 1
        });
        expect(markerStore._docs).toHaveLength(0);

        cutoverGuard.resetRuntime();
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });

        await expect(cutoverGuard.validateStartupCompatibility({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        })).rejects.toMatchObject({ code: 'CUTOVER_MARKER_MISSING' });
        expect(cutoverGuard.isStartupCompatibilityValidated()).toBe(false);

        const retryMarkerCreateSpy = jest.spyOn(markerStore, 'create');
        const retryMarkerUpdateSpy = jest.spyOn(markerStore, 'findOneAndUpdate');
        await expect(cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'retry with pre-existing partial state'
        })).rejects.toMatchObject({ code: 'CUTOVER_MARKER_MISSING', status: 409 });

        expect(retryMarkerCreateSpy).not.toHaveBeenCalled();
        expect(retryMarkerUpdateSpy).not.toHaveBeenCalled();
        expect(txDb.startSession).not.toHaveBeenCalled();
        expect(markerStore._docs).toHaveLength(0);

        // Startup STILL blocks until separate manually authorized recovery
        await expect(cutoverGuard.validateStartupCompatibility({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        })).rejects.toMatchObject({ code: 'CUTOVER_MARKER_MISSING' });
        expect(cutoverGuard.isStartupCompatibilityValidated()).toBe(false);

        mockStartQueue.mockClear();
        mockDeviceDisconnect.mockClear();
        await broker.deviceConnectionOpened('dev-partial-init-blocked');
        // All broker flags OFF: connection skips the cutover read and starts the queue.
        expect(mockStartQueue).toHaveBeenCalledWith(
          'dev-partial-init-blocked',
          expect.any(Function)
        );
        expect(mockDeviceDisconnect).not.toHaveBeenCalledWith('dev-partial-init-blocked');

        // Concurrent duplicate-key race (E11000) when another writer left state without marker
        // MUST abort txn and fail closed without self-healing the marker
        const findOneSpy = jest.spyOn(cutoverStore, 'findOne')
          .mockResolvedValueOnce(null);
        await expect(cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'concurrent E11000 race with missing marker'
        })).rejects.toMatchObject({ code: 'CUTOVER_MARKER_MISSING', status: 409 });
        findOneSpy.mockRestore();
        expect(retryMarkerCreateSpy).not.toHaveBeenCalled();
        expect(retryMarkerUpdateSpy).not.toHaveBeenCalled();
        expect(markerStore._docs).toHaveLength(0);
        expect(txDb._sessions[0].abortTransaction).toHaveBeenCalledTimes(1);
        expect(txDb._sessions[0].endSession).toHaveBeenCalledTimes(1);
      }
    );

    test(
      'initializeCutoverState handles concurrent initializers safely (WriteConflict & E11000) ' +
      'converging to an intact epoch-0 pair and rejecting concurrent partial/advanced states',
      async () => {
        // Case 1: Two concurrent initializers overlapping inside txns -> WriteConflict (112)
        let releaseFirstBeforeMarker;
        const firstEnteredMarker = new Promise((resolve) => {
          const origMarkerCreate = markerStore.create.bind(markerStore);
          let intercepted = false;
          jest.spyOn(markerStore, 'create').mockImplementation(async (docOrDocs, opts) => {
            if (!intercepted) {
              intercepted = true;
              resolve();
              await new Promise((_resolve) => { releaseFirstBeforeMarker = _resolve; });
            }
            return origMarkerCreate(docOrDocs, opts);
          });
        });

        const p1 = cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-1',
          reason: 'concurrent initializer 1'
        });

        // Wait until initializer 1 has staged DispatchCutoverState and paused before marker write
        await firstEnteredMarker;

        const p2 = cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-2',
          reason: 'concurrent initializer 2'
        });

        // Release initializer 1 so it commits while initializer 2 hits WriteConflict & retries
        releaseFirstBeforeMarker();

        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1).toMatchObject({ mode: 'legacy', epoch: 0 });
        expect(r2).toMatchObject({ mode: 'legacy', epoch: 0 });
        expect(cutoverStore._docs).toHaveLength(1);
        expect(markerStore._docs).toHaveLength(1);
        expect(markerStore._docs[0]).toMatchObject({
          highestMode: 'legacy',
          highestEpoch: 0,
          highestRank: 0,
          baselineInitialized: true
        });
        jest.restoreAllMocks();

        // Case 2: Concurrent E11000 after winner committed intact epoch-0 pair -> idempotent
        const findOneNullOnce = jest.spyOn(cutoverStore, 'findOne').mockResolvedValueOnce(null);
        const markerNullOnce = jest.spyOn(markerStore, 'findOne').mockResolvedValueOnce(null);
        const r3 = await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-3',
          reason: 'concurrent E11000 intact pair'
        });
        findOneNullOnce.mockRestore();
        markerNullOnce.mockRestore();
        expect(r3).toMatchObject({ mode: 'legacy', epoch: 0 });
        expect(cutoverStore._docs).toHaveLength(1);
        expect(markerStore._docs).toHaveLength(1);

        // Case 3: Concurrent E11000 on marker when marker-only partial pair exists -> abort state
        // insert & fail closed without stranding state
        cutoverStore._docs.length = 0;
        const markerNullForPartial = jest.spyOn(markerStore, 'findOne').mockResolvedValueOnce(null);
        await expect(cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-4',
          reason: 'concurrent E11000 on pre-existing marker-only partial pair'
        })).rejects.toMatchObject({ code: 'CUTOVER_STATE_MISSING_AFTER_INIT', status: 409 });
        markerNullForPartial.mockRestore();
        // Transaction aborted: our DispatchCutoverState insert MUST NOT be stranded!
        expect(cutoverStore._docs).toHaveLength(0);
        expect(markerStore._docs).toHaveLength(1);

        // Case 4: Concurrent E11000 when state has already advanced to draining -> fail closed
        cutoverStore._docs.push({
          _id: new mongoose.Types.ObjectId(),
          scope: cutoverGuard.SCOPED_REPROVISION_SCOPE,
          mode: 'draining',
          epoch: 1,
          minGuardVersion: 1
        });
        markerStore._docs[0].highestMode = 'draining';
        markerStore._docs[0].highestEpoch = 1;
        markerStore._docs[0].highestRank = 1;
        const stateNullForAdv = jest.spyOn(cutoverStore, 'findOne').mockResolvedValueOnce(null);
        const markerNullForAdv = jest.spyOn(markerStore, 'findOne').mockResolvedValueOnce(null);
        await expect(cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-5',
          reason: 'concurrent E11000 on advanced state'
        })).rejects.toMatchObject({ code: 'CUTOVER_MONOTONICITY_MARKER_VIOLATION', status: 409 });
        stateNullForAdv.mockRestore();
        markerNullForAdv.mockRestore();
      }
    );

    test(
      'initializeCutoverState fails closed when state is missing while marker exists (epoch-0 ' +
      'or advanced) and startup remains blocked',
      async () => {
        // Seed paired baseline then delete DispatchCutoverState leaving epoch-0 marker
        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'baseline'
        });
        cutoverStore._docs.length = 0;

        cutoverGuard.resetRuntime();
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });

        const stateCreateSpy = jest.spyOn(cutoverStore, 'create');
        await expect(cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'retry with missing state and epoch-0 marker'
        })).rejects.toMatchObject({ code: 'CUTOVER_STATE_MISSING_AFTER_INIT', status: 409 });

        expect(stateCreateSpy).not.toHaveBeenCalled();
        expect(cutoverStore._docs).toHaveLength(0);
        expect(markerStore._docs).toHaveLength(1);

        await expect(cutoverGuard.validateStartupCompatibility({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        })).rejects.toMatchObject({ code: 'CUTOVER_STATE_MISSING_AFTER_INIT' });
        expect(cutoverGuard.isStartupCompatibilityValidated()).toBe(false);

        // Now test with advanced marker (fenced_only epoch 2) and missing state
        markerStore._docs[0].highestMode = 'fenced_only';
        markerStore._docs[0].highestEpoch = 2;
        markerStore._docs[0].highestRank = 2;
        markerStore._docs[0].lastAdvancedAt = new Date();

        cutoverGuard.resetRuntime();
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });

        await expect(cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'retry with missing state and advanced marker'
        })).rejects.toMatchObject({ code: 'CUTOVER_MONOTONICITY_MARKER_VIOLATION', status: 409 });

        expect(stateCreateSpy).not.toHaveBeenCalled();
        expect(cutoverStore._docs).toHaveLength(0);

        await expect(cutoverGuard.validateStartupCompatibility({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        })).rejects.toMatchObject({ code: 'CUTOVER_STATE_MISSING_AFTER_ADVANCE' });
        expect(cutoverGuard.isStartupCompatibilityValidated()).toBe(false);
      }
    );

    test(
      'initializeCutoverState is idempotent on an intact paired epoch-0 legacy baseline without ' +
      'extra writes and allows startup',
      async () => {
        const first = await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'initial baseline'
        });
        expect(first.mode).toBe('legacy');
        expect(first.epoch).toBe(0);
        expect(cutoverStore._docs).toHaveLength(1);
        expect(markerStore._docs).toHaveLength(1);
        expect(markerStore._docs[0]).toMatchObject({
          highestMode: 'legacy',
          highestEpoch: 0,
          highestRank: 0,
          baselineInitialized: true
        });

        const stateCreateSpy = jest.spyOn(cutoverStore, 'create');
        const stateUpdateSpy = jest.spyOn(cutoverStore, 'findOneAndUpdate');
        const markerCreateSpy = jest.spyOn(markerStore, 'create');
        const markerUpdateSpy = jest.spyOn(markerStore, 'findOneAndUpdate');

        // Same-process idempotent call
        const second = await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'idempotent re-run'
        });
        expect(second.mode).toBe('legacy');
        expect(second.epoch).toBe(0);

        // Fresh-process idempotent call
        cutoverGuard.resetRuntime();
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });
        const third = await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'idempotent re-run fresh process'
        });
        expect(third.mode).toBe('legacy');
        expect(third.epoch).toBe(0);

        expect(txDb.startSession).toHaveBeenCalledTimes(1);
        expect(stateCreateSpy).not.toHaveBeenCalled();
        expect(stateUpdateSpy).not.toHaveBeenCalled();
        expect(markerCreateSpy).not.toHaveBeenCalled();
        expect(markerUpdateSpy).not.toHaveBeenCalled();
        expect(cutoverStore._docs).toHaveLength(1);
        expect(markerStore._docs).toHaveLength(1);

        // Startup succeeds cleanly on intact paired epoch-0 baseline
        await expect(cutoverGuard.validateStartupCompatibility({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        })).resolves.toMatchObject({ mode: 'legacy', epoch: 0 });
        expect(cutoverGuard.isStartupCompatibilityValidated()).toBe(true);
      }
    );

    test(
      'production Mongoose cutover models share the same mainDB connection with startSession()',
      () => {
        const isolatedConn = mongoose.createConnection();
        let models;
        jest.isolateModules(() => {
          jest.doMock('../mongoConns.js', () => () => ({
            getMainDB: () => isolatedConn
          }));
          models = require('../models/dispatchCutoverState');
        });
        expect(models.DispatchCutoverState.db).toBe(isolatedConn);
        expect(models.DispatchCutoverMarker.db).toBe(isolatedConn);
        expect(models.DispatchWorkerCapability.db).toBe(isolatedConn);
        expect(models.DispatchCutoverState.db).toBe(models.DispatchCutoverMarker.db);
        expect(typeof models.DispatchCutoverState.db.startSession).toBe('function');
        expect(typeof models.DispatchCutoverState.create).toBe('function');
        expect(typeof models.DispatchCutoverMarker.create).toBe('function');
      }
    );

    test(
      'commitTransaction UnknownTransactionCommitResult after real commit retries on SAME ' +
      'session without aborting and returns proven epoch-0 baseline',
      async () => {
        const makeUnknownCommitErr = (msg) => {
          const err = new Error(msg);
          err.errorLabels = ['UnknownTransactionCommitResult'];
          err.hasErrorLabel = (label) => err.errorLabels.includes(label);
          return err;
        };

        // Case 1: Attempt 1 actually commits BOTH docs, then loses ACK with
        // UnknownTransactionCommitResult; Attempt 2 on the SAME session acknowledges commit
        const origStartSession = txDb.startSession.getMockImplementation();
        txDb.startSession.mockImplementationOnce(async () => {
          const session = await origStartSession();
          const origCommit = session.commitTransaction.getMockImplementation();
          let callCount = 0;
          session.commitTransaction = jest.fn(async () => {
            callCount += 1;
            if (callCount === 1) {
              await origCommit();
              throw makeUnknownCommitErr('Socket closed after primary majority commit');
            }
            // Retryable commit ACK on same session/transaction
            return undefined;
          });
          return session;
        });

        const res1 = await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'lost ACK recovered on same-session retry'
        });

        expect(res1).toMatchObject({ mode: 'legacy', epoch: 0 });
        expect(txDb.startSession).toHaveBeenCalledTimes(1);
        const s1 = txDb._sessions[0];
        expect(s1.commitTransaction).toHaveBeenCalledTimes(2);
        expect(s1.abortTransaction).not.toHaveBeenCalled();
        expect(s1.endSession).toHaveBeenCalledTimes(1);
        expect(cutoverStore._docs).toHaveLength(1);
        expect(markerStore._docs).toHaveLength(1);
        expect(cutoverGuard.getObservedHighWater()).toMatchObject({ mode: 'legacy', epoch: 0 });

        // Case 2: Attempt 1 actually commits BOTH docs, then ALL bounded commit retries fail
        // with UnknownTransactionCommitResult -> primary majority read-back proves intact epoch-0
        cutoverStore._docs.length = 0;
        markerStore._docs.length = 0;
        cutoverStore._readLog.length = 0;
        markerStore._readLog.length = 0;
        cutoverGuard.resetRuntime();
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });

        txDb.startSession.mockImplementationOnce(async () => {
          const session = await origStartSession();
          const origCommit = session.commitTransaction.getMockImplementation();
          let committedOnce = false;
          session.commitTransaction = jest.fn(async () => {
            if (!committedOnce) {
              committedOnce = true;
              await origCommit();
            }
            throw makeUnknownCommitErr('Primary stepdown during commit ACK');
          });
          return session;
        });

        const res2 = await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'lost ACK exhausted retries then proven by primary majority read-back'
        });

        expect(res2).toMatchObject({ mode: 'legacy', epoch: 0 });
        expect(txDb.startSession).toHaveBeenCalledTimes(2);
        const s2 = txDb._sessions[1];
        expect(s2.commitTransaction).toHaveBeenCalledTimes(5);
        expect(s2.abortTransaction).not.toHaveBeenCalled();
        expect(s2.endSession).toHaveBeenCalledTimes(1);
        expect(cutoverStore._docs).toHaveLength(1);
        expect(markerStore._docs).toHaveLength(1);
        // Last read-back on BOTH stores MUST use primary + majority read concern
        expect(cutoverStore._readLog[cutoverStore._readLog.length - 1]).toMatchObject({
          readPreference: 'primary',
          readConcern: 'majority'
        });
        expect(markerStore._readLog[markerStore._readLog.length - 1]).toMatchObject({
          readPreference: 'primary',
          readConcern: 'majority'
        });

        // Case 3: Attempt 1 commits & throws UnknownTransactionCommitResult, retry #2 throws
        // NoSuchTransaction (251) -> still does NOT abort, primary majority read-back proves pair
        cutoverStore._docs.length = 0;
        markerStore._docs.length = 0;
        cutoverGuard.resetRuntime();
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });

        txDb.startSession.mockImplementationOnce(async () => {
          const session = await origStartSession();
          const origCommit = session.commitTransaction.getMockImplementation();
          let calls = 0;
          session.commitTransaction = jest.fn(async () => {
            calls += 1;
            if (calls === 1) {
              await origCommit();
              throw makeUnknownCommitErr('Network reset after commit');
            }
            const noSuchTxn = new Error('Transaction already committed and purged');
            noSuchTxn.code = 251;
            noSuchTxn.codeName = 'NoSuchTransaction';
            throw noSuchTxn;
          });
          return session;
        });

        const res3 = await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'lost ACK then NoSuchTransaction proven by read-back'
        });

        expect(res3).toMatchObject({ mode: 'legacy', epoch: 0 });
        const s3 = txDb._sessions[2];
        expect(s3.commitTransaction).toHaveBeenCalledTimes(2);
        expect(s3.abortTransaction).not.toHaveBeenCalled();
        expect(s3.endSession).toHaveBeenCalledTimes(1);
      }
    );

    test(
      'commitTransaction UnknownTransactionCommitResult without proven epoch-0 pair fails closed ' +
      'with distinct CUTOVER_BASELINE_COMMIT_UNKNOWN and NEVER aborts or claims rollback',
      async () => {
        const makeUnknownCommitErr = (msg) => {
          const err = new Error(msg);
          err.errorLabels = ['UnknownTransactionCommitResult'];
          err.hasErrorLabel = (label) => err.errorLabels.includes(label);
          return err;
        };

        // Case 1: Commit never became visible on primary majority read-back -> COMMIT_UNKNOWN
        const origStartSession = txDb.startSession.getMockImplementation();
        txDb.startSession.mockImplementationOnce(async () => {
          const session = await origStartSession();
          session.commitTransaction = jest.fn(async () => {
            throw makeUnknownCommitErr('Primary unreachable during commit');
          });
          return session;
        });

        let caughtErr = null;
        try {
          await cutoverGuard.initializeCutoverState({
            cutoverStore,
            markerStore,
            workerStore,
            updatedBy: 'ops-admin',
            reason: 'commit unknown without visible docs'
          });
        } catch (err) {
          caughtErr = err;
        }

        expect(caughtErr).toBeTruthy();
        expect(caughtErr.code).toBe('CUTOVER_BASELINE_COMMIT_UNKNOWN');
        expect(caughtErr.status).toBe(503);
        expect(caughtErr.message).not.toMatch(/Neither DispatchCutoverState nor/i);
        expect(caughtErr.message).toMatch(/unknown|Cannot claim rollback/i);
        const s1 = txDb._sessions[0];
        expect(s1.commitTransaction).toHaveBeenCalledTimes(5);
        expect(s1.abortTransaction).not.toHaveBeenCalled();
        expect(s1.endSession).toHaveBeenCalledTimes(1);

        // Case 2: Read-back itself throws a network error -> COMMIT_UNKNOWN, never rollback
        txDb.startSession.mockImplementationOnce(async () => {
          const session = await origStartSession();
          session.commitTransaction = jest.fn(async () => {
            throw makeUnknownCommitErr('Primary stepped down');
          });
          return session;
        });
        const origFindOne = cutoverStore.findOne.bind(cutoverStore);
        let findCount = 0;
        const findSpy = jest.spyOn(cutoverStore, 'findOne').mockImplementation((filter) => {
          findCount += 1;
          if (findCount === 1) return origFindOne(filter);
          return Promise.reject(new Error('Primary read-back timed out'));
        });

        await expect(cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'commit unknown when read-back fails'
        })).rejects.toMatchObject({ code: 'CUTOVER_BASELINE_COMMIT_UNKNOWN', status: 503 });

        findSpy.mockRestore();
        const s2 = txDb._sessions[1];
        expect(s2.commitTransaction).toHaveBeenCalledTimes(5);
        expect(s2.abortTransaction).not.toHaveBeenCalled();
        expect(s2.endSession).toHaveBeenCalledTimes(1);
      }
    );

    test(
      'registerWorkerCapability requires a committed intact state+marker baseline and fails ' +
      'closed with zero worker rows on missing, partial, regressed, or uncommitted baseline',
      async () => {
        // 1. Missing baseline -> fail closed with 0 worker rows
        await expect(cutoverGuard.registerWorkerCapability({
          cutoverStore,
          markerStore,
          workerStore,
          workerId: 'worker-uninit-1',
          configs: mockConfigs
        })).rejects.toMatchObject({ code: 'CUTOVER_BASELINE_UNINITIALIZED', status: 503 });
        expect(workerStore._docs).toHaveLength(0);

        // 2. Partial baseline (state-only, marker missing) -> fail closed, 0 worker rows,
        //    and registrationSeq increment on DispatchCutoverState is rolled back!
        cutoverStore._docs.push({
          _id: new mongoose.Types.ObjectId(),
          scope: cutoverGuard.SCOPED_REPROVISION_SCOPE,
          mode: 'legacy',
          epoch: 0,
          minGuardVersion: 1,
          registrationSeq: 0
        });
        await expect(cutoverGuard.registerWorkerCapability({
          cutoverStore,
          markerStore,
          workerStore,
          workerId: 'worker-partial-state-only',
          configs: mockConfigs
        })).rejects.toMatchObject({ code: 'CUTOVER_MARKER_MISSING', status: 503 });
        expect(workerStore._docs).toHaveLength(0);
        expect(cutoverStore._docs[0].registrationSeq).toBe(0);

        // 3. Partial baseline (marker-only, state missing) -> fail closed, 0 worker rows
        cutoverStore._docs.length = 0;
        markerStore._docs.push({
          _id: new mongoose.Types.ObjectId(),
          scope: cutoverGuard.SCOPED_REPROVISION_SCOPE,
          highestMode: 'legacy',
          highestEpoch: 0,
          highestRank: 0,
          baselineInitialized: true
        });
        await expect(cutoverGuard.registerWorkerCapability({
          cutoverStore,
          markerStore,
          workerStore,
          workerId: 'worker-partial-marker-only',
          configs: mockConfigs
        })).rejects.toMatchObject({ code: 'CUTOVER_STATE_MISSING_AFTER_INIT', status: 503 });
        expect(workerStore._docs).toHaveLength(0);

        // 4. Regressed state below marker -> fail closed, 0 worker rows
        cutoverStore._docs.push({
          _id: new mongoose.Types.ObjectId(),
          scope: cutoverGuard.SCOPED_REPROVISION_SCOPE,
          mode: 'legacy',
          epoch: 0,
          minGuardVersion: 1,
          registrationSeq: 0
        });
        markerStore._docs[0].highestMode = 'draining';
        markerStore._docs[0].highestEpoch = 1;
        markerStore._docs[0].highestRank = 1;
        await expect(cutoverGuard.registerWorkerCapability({
          cutoverStore,
          markerStore,
          workerStore,
          workerId: 'worker-regressed',
          configs: mockConfigs
        })).rejects.toMatchObject({ code: 'CUTOVER_MONOTONICITY_MARKER_VIOLATION', status: 503 });
        expect(workerStore._docs).toHaveLength(0);
        expect(cutoverStore._docs[0].registrationSeq).toBe(0);

        // 5. Missing transactional db -> fail closed, 0 worker rows
        const noTxnWorker = createInMemoryWorkerStore({ db: null });
        await expect(cutoverGuard.registerWorkerCapability({
          cutoverStore,
          markerStore,
          workerStore: noTxnWorker,
          workerId: 'worker-no-txn',
          configs: mockConfigs
        })).rejects.toMatchObject({ code: 'CUTOVER_TRANSACTION_UNAVAILABLE', status: 503 });
        expect(noTxnWorker._docs).toHaveLength(0);
      }
    );

    test(
      'serializes initializeCutoverState and registerWorkerCapability across both orderings ' +
      'and blocks both when a pre-existing stopped worker exists without baseline',
      async () => {
        // Ordering A: initializeCutoverState pauses inside txn BEFORE commit while
        // registerWorkerCapability races -> registration sees uncommitted baseline as absent,
        // fails closed with 0 worker rows, then init commits cleanly.
        let releaseInitCommit;
        let signalInitBeforeCommit;
        const initAtCommitBarrier = new Promise((resolve) => {
          signalInitBeforeCommit = resolve;
        });
        const origStartSession = txDb.startSession.getMockImplementation();
        txDb.startSession.mockImplementationOnce(async () => {
          const session = await origStartSession();
          const origCommit = session.commitTransaction.getMockImplementation();
          session.commitTransaction = jest.fn(async () => {
            signalInitBeforeCommit();
            await new Promise((resolve) => { releaseInitCommit = resolve; });
            return origCommit();
          });
          return session;
        });

        const initPromise = cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'concurrent init paused before commit'
        });

        await initAtCommitBarrier;

        await expect(cutoverGuard.registerWorkerCapability({
          cutoverStore,
          markerStore,
          workerStore,
          workerId: 'worker-racing-before-commit',
          configs: mockConfigs
        })).rejects.toMatchObject({ code: 'CUTOVER_BASELINE_UNINITIALIZED', status: 503 });
        expect(workerStore._docs).toHaveLength(0);

        releaseInitCommit();
        const initRes = await initPromise;
        expect(initRes).toMatchObject({ mode: 'legacy', epoch: 0 });
        expect(cutoverStore._docs).toHaveLength(1);
        expect(markerStore._docs).toHaveLength(1);
        expect(workerStore._docs).toHaveLength(0);

        // Ordering B: AFTER baseline commits, registerWorkerCapability succeeds atomically and
        // increments per-scope coordination counter on DispatchCutoverState
        const regRes = await cutoverGuard.registerWorkerCapability({
          cutoverStore,
          markerStore,
          workerStore,
          workerId: 'worker-after-commit',
          configs: mockConfigs
        });
        expect(regRes).toMatchObject({ workerId: 'worker-after-commit', status: 'active' });
        expect(workerStore._docs).toHaveLength(1);
        expect(cutoverStore._docs[0].registrationSeq).toBe(1);

        // Pre-existing stopped worker with missing baseline blocks BOTH init AND registration
        cutoverStore._docs.length = 0;
        markerStore._docs.length = 0;
        workerStore._docs.length = 0;
        workerStore._docs.push({
          _id: new mongoose.Types.ObjectId(),
          workerId: 'worker-old-stopped',
          scope: cutoverGuard.SCOPED_REPROVISION_SCOPE,
          role: 'all',
          supportsCutoverGuard: false,
          guardVersion: 0,
          cutoverGuardEnabled: false,
          preDispatchFenceEnabled: false,
          outboxRelayEnabled: false,
          status: 'stopped'
        });
        cutoverGuard.resetRuntime();
        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs
        });

        await expect(cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops-admin',
          reason: 'must reject pre-existing stopped worker'
        })).rejects.toMatchObject({
          code: 'CUTOVER_STATE_MISSING_WITH_WORKER_RECORDS',
          status: 409
        });
        await expect(cutoverGuard.registerWorkerCapability({
          cutoverStore,
          markerStore,
          workerStore,
          workerId: 'worker-new-while-stopped-exists',
          configs: mockConfigs
        })).rejects.toMatchObject({
          code: 'CUTOVER_STATE_MISSING_WITH_WORKER_RECORDS',
          status: 503
        });
        expect(cutoverStore._docs).toHaveLength(0);
        expect(markerStore._docs).toHaveLength(0);
        expect(workerStore._docs).toHaveLength(1);
        expect(workerStore._docs[0].workerId).toBe('worker-old-stopped');
      }
    );
  });

  describe('Cutover guard findings A & B: sendAttempted ambiguity & mid-job cutover barrier', () => {
    test(
      'Finding A: first-task Send Timeout marks ambiguous + requiresSyncBarrier, notifies ' +
      'dispatcher.error immediately, prevents replay without sync, and keeps Send Timeout label',
      async () => {
        // Default flags OFF with explicitly initialized legacy baseline
        expect(mockConfigState.brokerCutoverGuardEnabled).toBe(false);
        expect(mockConfigState.brokerPreDispatchFenceEnabled).toBe(false);
        expect(mockConfigState.brokerOutboxRelayEnabled).toBe(false);

        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops',
          reason: 'init'
        });

        await broker.deviceConnectionOpened('dev-a-machine');
        const processor = queueProcessors['dev-a-machine'];

        // Connections.js:1586 rejects with TypedError(ErrorTypes.TIMEOUT, 'Send Timeout')
        mockDeviceSendMessage.mockRejectedValueOnce(
          new TypedError(ErrorTypes.TIMEOUT, 'Send Timeout')
        );

        const job = makeLegacyJob({
          id: 'finding-a-timeout-1',
          method: 'modify',
          tasks: [
            { entity: 'agent', message: 'step-1' },
            { entity: 'agent', message: 'step-2' }
          ],
          remainingAttempts: 2,
          maxAttempts: 3
        });

        await expect(processor(job)).rejects.toMatchObject({
          message: 'Send Timeout',
          type: 'timeout',
          sendAttempted: true,
          sentTaskCount: 0,
          totalTaskCount: 2,
          taskIndex: 1,
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false
        });

        expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
        expect(mockDispatcherError).toHaveBeenCalledTimes(1);
        expect(mockDispatcherError).toHaveBeenCalledWith(
          'finding-a-timeout-1',
          expect.objectContaining({
            method: 'modify',
            data: expect.objectContaining({
              error: expect.stringMatching(/Send Timeout.*sync barrier/i),
              ambiguous: true,
              requiresSyncBarrier: true,
              sendAttempted: true,
              sentTaskCount: 0,
              totalTaskCount: 2
            })
          })
        );
        expect(job.state).not.toHaveBeenCalledWith('inactive');
        expect(job.save).not.toHaveBeenCalled();
        expect(job.attempts).toHaveBeenCalledWith(1);
        expect(job.error).toHaveBeenCalledWith('Send Timeout');
        expect(job.failed).toHaveBeenCalled();
        expect(job.data.metadata.ambiguous).toBe(true);
        expect(job.data.metadata.requiresSyncBarrier).toBe(true);
        expect(mockUpdateSyncStatusBasedOnJobResult).toHaveBeenCalledWith(
          '507f1f77bcf86cd799439011',
          expect.anything(),
          'dev-a-machine',
          false
        );

        // Replaying the ambiguous job without sync must fail closed with zero new socket sends
        await expect(processor(job)).rejects.toMatchObject({
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false,
          replayBlocked: true
        });
        expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
      }
    );

    test(
      'Finding A: first-task generic ACK error (non-OK device reply and validation error) ' +
      'marks ambiguous + requiresSyncBarrier even when retries remain',
      async () => {
        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops',
          reason: 'init'
        });

        await broker.deviceConnectionOpened('dev-a-machine');
        const processor = queueProcessors['dev-a-machine'];

        // 1) Non-OK ACK from device -> broker/utils.js:42 produces Error(JSON.stringify(message))
        mockDeviceSendMessage.mockResolvedValueOnce({
          ok: 0,
          message: { reason: 'vpp partial apply error' }
        });

        const nonOkJob = makeLegacyJob({
          id: 'finding-a-nonok-1',
          method: 'modify',
          tasks: [
            { entity: 'agent', message: 'apply-step-1' },
            { entity: 'agent', message: 'apply-step-2' }
          ],
          remainingAttempts: 2,
          maxAttempts: 3
        });

        await expect(processor(nonOkJob)).rejects.toMatchObject({
          sendAttempted: true,
          sentTaskCount: 0,
          totalTaskCount: 2,
          taskIndex: 1,
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false
        });

        expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
        expect(mockDispatcherError).toHaveBeenCalledTimes(1);
        expect(mockDispatcherError).toHaveBeenCalledWith(
          'finding-a-nonok-1',
          expect.objectContaining({
            method: 'modify',
            data: expect.objectContaining({
              error: expect.stringMatching(/vpp partial apply error.*sync barrier/i),
              ambiguous: true,
              requiresSyncBarrier: true,
              sendAttempted: true,
              sentTaskCount: 0,
              totalTaskCount: 2
            })
          })
        );
        expect(nonOkJob.state).not.toHaveBeenCalledWith('inactive');
        expect(nonOkJob.attempts).toHaveBeenCalledWith(1);
        expect(nonOkJob.failed).toHaveBeenCalled();
        expect(mockUpdateSyncStatusBasedOnJobResult).toHaveBeenCalledTimes(1);

        // Replay blocked without sync
        await expect(processor(nonOkJob)).rejects.toMatchObject({
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false,
          replayBlocked: true
        });
        expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

        // 2) Connections.js:365 response validation failure after socket.send
        mockDispatcherError.mockClear();
        mockUpdateSyncStatusBasedOnJobResult.mockClear();
        mockDeviceSendMessage.mockRejectedValueOnce(
          new Error('message validation failed: bad schema')
        );

        const validationErrJob = makeLegacyJob({
          id: 'finding-a-valerr-1',
          method: 'modify',
          tasks: [{ entity: 'agent', message: 'apply-step-1' }],
          remainingAttempts: 3,
          maxAttempts: 3
        });

        await expect(processor(validationErrJob)).rejects.toMatchObject({
          message: 'message validation failed: bad schema',
          sendAttempted: true,
          sentTaskCount: 0,
          totalTaskCount: 1,
          taskIndex: 1,
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false
        });
        expect(mockDispatcherError).toHaveBeenCalledTimes(1);
        expect(mockDispatcherError).toHaveBeenCalledWith(
          'finding-a-valerr-1',
          expect.objectContaining({
            data: expect.objectContaining({
              ambiguous: true,
              requiresSyncBarrier: true,
              sendAttempted: true,
              sentTaskCount: 0,
              totalTaskCount: 1
            })
          })
        );
        expect(validationErrJob.attempts).toHaveBeenCalledWith(1);
        expect(validationErrJob.failed).toHaveBeenCalled();
      }
    );

    test(
      'Finding A: proven pre-socket Socket Connection Error on Task 1 preserves retry safety, ' +
      'while Task-2 Socket Connection Error after Task 1 sent is marked ambiguous',
      async () => {
        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops',
          reason: 'init'
        });

        await broker.deviceConnectionOpened('dev-a-machine');
        const processor = queueProcessors['dev-a-machine'];

        // 1) Task 1 hits Connections.js:1616 Socket Connection Error before socket.send
        mockDeviceSendMessage
          .mockRejectedValueOnce(new Error('Socket Connection Error'))
          .mockResolvedValueOnce({ ok: 1, message: 'step-1-ok', 'router-cfg-hash': 'h1' })
          .mockResolvedValueOnce({ ok: 1, message: 'step-2-ok', 'router-cfg-hash': 'h2' });

        const preSocketJob = makeLegacyJob({
          id: 'finding-a-presocket-1',
          method: 'modify',
          tasks: [
            { entity: 'agent', message: 'step-1' },
            { entity: 'agent', message: 'step-2' }
          ],
          sendAttempts: 0,
          remainingAttempts: 2,
          maxAttempts: 3
        });

        const firstRes = await processor(preSocketJob);
        expect(firstRes).toBe(false);
        expect(preSocketJob.data.metadata.sendAttempts).toBe(1);
        expect(preSocketJob.data.metadata.ambiguous).not.toBe(true);
        expect(preSocketJob.data.metadata.requiresSyncBarrier).not.toBe(true);
        expect(preSocketJob.state).toHaveBeenCalledWith('inactive');
        expect(preSocketJob.save).toHaveBeenCalledTimes(1);
        expect(mockDispatcherError).not.toHaveBeenCalled();
        expect(preSocketJob.failed).not.toHaveBeenCalled();
        expect(mockUpdateSyncStatusBasedOnJobResult).not.toHaveBeenCalled();

        // Retry on reconnect succeeds cleanly
        const retryRes = await processor(preSocketJob);
        expect(retryRes).toBe(true);
        expect(mockDeviceSendMessage).toHaveBeenCalledTimes(3);
        expect(mockDispatcherComplete).toHaveBeenCalledTimes(1);

        // 2) Proven pre-socket Socket Connection Error with exhausted sendAttempts (=== 3)
        // fails without marking ambiguous / sync barrier
        mockDispatcherError.mockClear();
        mockDeviceSendMessage.mockRejectedValueOnce(new Error('Socket Connection Error'));
        const exhaustedPreSocketJob = makeLegacyJob({
          id: 'finding-a-presocket-exhausted',
          method: 'modify',
          tasks: [{ entity: 'agent', message: 'step-1' }],
          sendAttempts: 3,
          remainingAttempts: 1,
          maxAttempts: 1
        });

        await expect(processor(exhaustedPreSocketJob)).rejects.toMatchObject({
          message: 'Socket Connection Error',
          sendAttempted: true,
          sentTaskCount: 0,
          totalTaskCount: 1,
          ambiguous: false,
          requiresSyncBarrier: false,
          retrySafe: true
        });
        expect(exhaustedPreSocketJob.state).not.toHaveBeenCalledWith('inactive');
        expect(exhaustedPreSocketJob.data.metadata.ambiguous).not.toBe(true);
        expect(exhaustedPreSocketJob.data.metadata.requiresSyncBarrier).not.toBe(true);
        expect(mockDispatcherError).toHaveBeenCalledWith(
          'finding-a-presocket-exhausted',
          exhaustedPreSocketJob.data.response
        );

        // 3) Task 2 hits Socket Connection Error AFTER Task 1 already succeeded ->
        // NOT proven pre-socket! Must NOT bounce to inactive; must mark ambiguous + barrier.
        mockDispatcherError.mockClear();
        mockUpdateSyncStatusBasedOnJobResult.mockClear();
        mockDeviceSendMessage
          .mockResolvedValueOnce({ ok: 1, message: 'step-1-sent', 'router-cfg-hash': 'h3' })
          .mockRejectedValueOnce(new Error('Socket Connection Error'));

        const task2SocketErrJob = makeLegacyJob({
          id: 'finding-a-task2-socket-err',
          method: 'modify',
          tasks: [
            { entity: 'agent', message: 'step-1' },
            { entity: 'agent', message: 'step-2' }
          ],
          sendAttempts: 0,
          remainingAttempts: 2,
          maxAttempts: 3
        });

        await expect(processor(task2SocketErrJob)).rejects.toMatchObject({
          message: 'Socket Connection Error',
          sendAttempted: true,
          sentTaskCount: 1,
          totalTaskCount: 2,
          taskIndex: 2,
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false
        });
        expect(task2SocketErrJob.state).not.toHaveBeenCalledWith('inactive');
        expect(task2SocketErrJob.save).not.toHaveBeenCalled();
        expect(task2SocketErrJob.attempts).toHaveBeenCalledWith(1);
        expect(task2SocketErrJob.failed).toHaveBeenCalled();
        expect(mockDispatcherError).toHaveBeenCalledWith(
          'finding-a-task2-socket-err',
          expect.objectContaining({
            data: expect.objectContaining({
              ambiguous: true,
              requiresSyncBarrier: true,
              sendAttempted: true,
              sentTaskCount: 1,
              totalTaskCount: 2
            })
          })
        );
      }
    );

    test(
      'Finding B: task-2 scoped legacy cutover rejection after Task 1 sent marks ambiguous + ' +
      'requiresSyncBarrier, propagates barrier metadata to dispatcher.error, and blocks replay',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;
        await cutoverGuard.initializeCutoverState({
          cutoverStore,
          markerStore,
          workerStore,
          updatedBy: 'ops',
          reason: 'init'
        });

        await broker.deviceConnectionOpened('dev-a-machine');
        const processor = queueProcessors['dev-a-machine'];

        const twoTaskJob = makeLegacyJob({
          id: 'finding-b-task2-cutover',
          tasks: [
            { entity: 'agent', message: 'remove-tunnel', params: { num: 1 } },
            { entity: 'agent', message: 'add-tunnel', params: { num: 1 } }
          ],
          remainingAttempts: 2,
          maxAttempts: 3,
          responseData: {
            tunnelId: '507f1f77bcf86cd799439022',
            org: '507f1f77bcf86cd799439011',
            num: 1,
            operationId: 'op-cutover-task2-1',
            tunnelGeneration: 1,
            action: 'reprovision',
            side: 'deviceA',
            deviceId: '507f1f77bcf86cd799439033',
            machineId: 'dev-a-machine'
          }
        });

        let resolveTask1;
        mockDeviceSendMessage.mockImplementationOnce(() => new Promise((resolve) => {
          resolveTask1 = resolve;
        }));

        const processingPromise = processor(twoTaskJob);

        // Wait until Task 1 is sent over WebSocket
        await new Promise((resolve) => setImmediate(resolve));
        expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);

        // Transition legacy -> draining before Task 2 runs
        await cutoverGuard.transitionToDraining({
          cutoverStore,
          markerStore,
          workerStore,
          expectedEpoch: 0,
          updatedBy: 'ops',
          reason: 'Cutover draining started between task 1 and task 2'
        });

        resolveTask1({ ok: 1, message: 'removed', 'router-cfg-hash': 'h1' });

        await expect(processingPromise).rejects.toMatchObject({
          code: 'CUTOVER_LEGACY_CONSUMER_BLOCKED',
          cutoverBlocked: true,
          sendAttempted: true,
          sentTaskCount: 1,
          totalTaskCount: 2,
          taskIndex: 2,
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false,
          message: expect.stringMatching(/ambiguous|sync barrier/i)
        });

        // Task 2 MUST NEVER be sent
        expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
        expect(mockDispatcherComplete).not.toHaveBeenCalled();
        expect(mockDispatcherError).toHaveBeenCalledTimes(1);
        expect(mockDispatcherError).toHaveBeenCalledWith(
          'finding-b-task2-cutover',
          expect.objectContaining({
            method: 'tunnelEndpointReprovision',
            data: expect.objectContaining({
              operationId: 'op-cutover-task2-1',
              error: expect.stringMatching(/ambiguous|sync barrier/i),
              ambiguous: true,
              requiresSyncBarrier: true,
              sendAttempted: true,
              sentTaskCount: 1,
              totalTaskCount: 2
            })
          })
        );
        expect(twoTaskJob.state).not.toHaveBeenCalledWith('inactive');
        expect(twoTaskJob.save).not.toHaveBeenCalled();
        expect(twoTaskJob.attempts).toHaveBeenCalledWith(1);
        expect(twoTaskJob.error).toHaveBeenCalledWith(
          expect.stringMatching(/ambiguous|sync barrier/i)
        );
        expect(twoTaskJob.failed).toHaveBeenCalled();
        expect(twoTaskJob.data.metadata.ambiguous).toBe(true);
        expect(twoTaskJob.data.metadata.requiresSyncBarrier).toBe(true);
        expect(mockUpdateSyncStatusBasedOnJobResult).toHaveBeenCalledWith(
          '507f1f77bcf86cd799439011',
          expect.anything(),
          'dev-a-machine',
          false
        );

        // Later replay attempt of this job without sync MUST be refused with zero socket sends
        await expect(processor(twoTaskJob)).rejects.toMatchObject({
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false,
          replayBlocked: true
        });
        expect(mockDeviceSendMessage).toHaveBeenCalledTimes(1);
      }
    );
  });
});
