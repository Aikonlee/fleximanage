/** @jest-environment node */
'use strict';

const EventEmitter = require('events');
const fs = require('fs');
const http = require('http');
const https = require('https');
const mongoose = require('mongoose');
const os = require('os');
const path = require('path');

const ISOLATED_TEST_MONGO_URL = 'mongodb://127.0.0.1:27999/flexiwan_test_isolated';

const mockConfigState = {
  restServerUrl: ['https://localhost:3443'],
  mongoUrl: ISOLATED_TEST_MONGO_URL,
  redisUrl: 'redis://127.0.0.1:16379',
  kuePrefix: 'testq',
  environment: 'test',
  httpPort: 3000,
  httpsPort: 3443,
  shouldRedirectHttps: false,
  userIpReqRateLimit: 300,
  clientStaticDir: '',
  removeBranding: false,
  companyName: 'TestCo',
  validateOpenAPIRequest: false,
  validateOpenAPIResponse: false,
  ticketingSystemUsername: '',
  ticketingSystemToken: '',
  ticketingSystemUrl: '',
  ticketingSystemAccountId: '',
  logFilePath: path.join(os.tmpdir(), 'fleximanage-worker-capability-lifecycle-test.log'),
  httpsCertKey: 'cert.key',
  httpsCert: 'cert.pem',
  listenHost: '127.0.0.1',
  brokerPreDispatchFenceEnabled: false,
  brokerOutboxRelayEnabled: false,
  brokerCutoverGuardEnabled: false,
  brokerOutboxRelayIntervalMs: 500,
  brokerOutboxRelayLeaseMs: 30000,
  brokerOutboxRelayBatchSize: 50,
  brokerWorkerHeartbeatIntervalMs: 1000,
  brokerWorkerHeartbeatTimeoutMs: 3000
};

const mockConfigs = {
  get: jest.fn((key, type) => {
    const val = mockConfigState[key];
    if (type === 'boolean') return Boolean(val);
    return val;
  }),
  getClientConfig: () => ({})
};

const mockLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn()
};

const mockConnections = {
  verifyDevice: jest.fn(),
  registerConnectCallback: jest.fn(),
  registerCloseCallback: jest.fn(),
  createConnection: jest.fn(),
  deviceDisconnect: jest.fn(),
  deviceSendMessage: jest.fn(),
  isConnected: jest.fn(() => true),
  isSocketAlive: jest.fn(() => true),
  getDeviceInfo: jest.fn(() => ({ socket: { readyState: 1 }, deviceObj: { _id: 'dev-1' } }))
};

const queueProcessors = {};
const mockDeviceQueues = {
  startQueue: jest.fn(async (deviceId, processor) => {
    queueProcessors[deviceId] = processor;
  }),
  pauseQueue: jest.fn(async () => {}),
  drainAndShutdown: jest.fn(async () => ({ drained: true, timedOut: false, error: null })),
  addJob: jest.fn(async () => ({ id: 'job-1' })),
  getJobById: jest.fn(async () => null),
  registerJobRemoveCallback: jest.fn(),
  registerJobErrorCallback: jest.fn()
};

const mockWsServerCtor = jest.fn(() => ({
  on: jest.fn(),
  close: jest.fn()
}));

const mockPeriodicTasks = {
  deviceStatus: { start: jest.fn(), deviceConnectionClosed: jest.fn() },
  deviceQueue: { start: jest.fn() },
  deviceSwVersion: { start: jest.fn() },
  deviceperiodicUpgrade: { start: jest.fn() },
  notifyUsers: { start: jest.fn() },
  releasePendingTunnels: { start: jest.fn() },
  appRules: { start: jest.fn() },
  applications: { start: jest.fn() },
  statusesInDb: { start: jest.fn() },
  componentReleasePoller: { start: jest.fn() }
};

const mockRoleSelector = {
  initializeSelector: jest.fn(),
  selectorSetActive: jest.fn(),
  runIfActive: jest.fn(),
  shutDown: jest.fn()
};

const mockDevUtils = {
  sendMsg: jest.fn(() => (inp, cb) => cb(null, { message: 'ok', 'router-cfg-hash': 'hash-1' }))
};

jest.mock('../mongoConns', () => {
  throw new Error('Real mongoConns must never be loaded in offline worker capability tests');
});
jest.mock('../configs', () => () => mockConfigs);
jest.mock('../logging/logging', () => () => mockLogger);
jest.mock('../logging/request-logging', () => ({
  reqLogger: (req, res, next) => next(),
  errLogger: (err, req, res, next) => next(err)
}));
jest.mock('../routes/cors', () => ({
  corsWithOptions: (req, res, next) => next()
}));
jest.mock('../utils/openapiRouter', () => () => (req, res, next) => next());
jest.mock('express-openapi-validator', () => ({
  middleware: () => (req, res, next) => next()
}));
jest.mock('swagger-ui-express', () => ({
  serve: (req, res, next) => next(),
  setup: () => (req, res, next) => next()
}));
jest.mock('passport', () => ({
  initialize: () => (req, res, next) => next()
}));
jest.mock('ws', () => ({
  Server: mockWsServerCtor
}));
jest.mock('../websocket/Connections', () => () => mockConnections);
jest.mock('../utils/deviceQueue', () => () => mockDeviceQueues);
jest.mock('../broker/utils', () => mockDevUtils);
jest.mock('../deviceLogic/sync', () => ({
  updateSyncStatus: jest.fn(async () => {}),
  updateSyncStatusBasedOnJobResult: jest.fn(async () => {})
}));
jest.mock('../deviceLogic/dispatcher', () => ({
  complete: jest.fn(async () => {}),
  error: jest.fn(async () => {})
}));
jest.mock('../models/deviceDispatchOutbox', () => ({
  find: jest.fn(() => {
    throw new Error('Default outbox model must not be queried');
  }),
  findOne: jest.fn(() => {
    throw new Error('Default outbox model must not be queried');
  }),
  create: jest.fn(() => {
    throw new Error('Default outbox model must not be written');
  }),
  updateOne: jest.fn(() => {
    throw new Error('Default outbox model must not be written');
  }),
  updateMany: jest.fn(() => {
    throw new Error('Default outbox model must not be written');
  }),
  findOneAndUpdate: jest.fn(() => {
    throw new Error('Default outbox model must not be written');
  })
}));
jest.mock('../authenticate', () => ({
  verifyUserJWT: (req, res, next) => next(),
  verifyAdmin: (req, res, next) => next(),
  verifyPermission: () => (req, res, next) => next()
}));
jest.mock('../routes/connect', () => {
  const express = require('express');
  return { connectRouter: express.Router() };
});
jest.mock('../deviceLogic/DevSwVersionUpdateManager', () => ({
  getSwVerUpdaterInstance: () => ({
    getLatestSwVersions: jest.fn().mockResolvedValue(null)
  })
}));
jest.mock('../periodic/deviceStatus', () => () => mockPeriodicTasks.deviceStatus);
jest.mock('../periodic/deviceQueue', () => () => mockPeriodicTasks.deviceQueue);
jest.mock('../periodic/deviceSwVersion', () => () => mockPeriodicTasks.deviceSwVersion);
jest.mock('../periodic/deviceperiodicUpgrade', () => () => mockPeriodicTasks.deviceperiodicUpgrade);
jest.mock('../periodic/notifyUsers', () => () => mockPeriodicTasks.notifyUsers);
jest.mock('../periodic/releasePendingTunnels', () => () => mockPeriodicTasks.releasePendingTunnels);
jest.mock('../periodic/appRules', () => () => mockPeriodicTasks.appRules);
jest.mock('../periodic/applications', () => () => mockPeriodicTasks.applications);
jest.mock('../periodic/statusesInDb', () => () => mockPeriodicTasks.statusesInDb);
jest.mock(
  '../periodic/componentReleasePoller',
  () => () => mockPeriodicTasks.componentReleasePoller
);
jest.mock('../applicationLogic/initializeApps', () => ({}));
const mockNoopRouter = () => {
  const express = require('express');
  return express.Router();
};
jest.mock('../routes/admin', () => mockNoopRouter());
jest.mock('../routes/tickets', () => () => mockNoopRouter());
jest.mock('../routes/users', () => mockNoopRouter());
jest.mock('../routes/public', () => mockNoopRouter());
jest.mock('../routes/deviceStats', () => mockNoopRouter());
jest.mock('../routes/portals', () => mockNoopRouter());
jest.mock('../routes/interfaces-routing', () => mockNoopRouter());
jest.mock('../routes/componentCandidates', () => () => mockNoopRouter());
jest.mock('../utils/roleSelector', () => () => mockRoleSelector);

const cutoverGuard = require('../broker/cutoverGuard');
const preDispatchFence = require('../broker/preDispatchFence');
const broker = require('../broker/broker');
const syncModule = require('../deviceLogic/sync');
const dispatcherModule = require('../deviceLogic/dispatcher');
const ExpressServer = require('../expressserver');
const { createServerLifecycle } = require('../bin/www');

function makeMockQuery (executor) {
  let resultPromise = null;
  const run = () => {
    if (!resultPromise) {
      resultPromise = Promise.resolve().then(executor);
    }
    return resultPromise;
  };
  const q = {
    session () { return q; },
    read () { return q; },
    readConcern () { return q; },
    lean () { return q; },
    then (resolve, reject) { return run().then(resolve, reject); },
    catch (reject) { return run().catch(reject); },
    finally (fn) { return run().finally(fn); }
  };
  return q;
}

function matchesFilter (doc, filter = {}) {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === '$or' && Array.isArray(cond)) {
      if (!cond.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (key === '$and' && Array.isArray(cond)) {
      if (!cond.every((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    const actual = doc[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
      if ('$exists' in cond) {
        const exists = Object.prototype.hasOwnProperty.call(doc, key) && actual !== undefined;
        if (Boolean(cond.$exists) !== exists) return false;
      }
      if ('$ne' in cond && actual === cond.$ne) return false;
      if ('$lte' in cond && !(typeof actual === 'number' && actual <= cond.$lte)) return false;
      if ('$gte' in cond && !(typeof actual === 'number' && actual >= cond.$gte)) return false;
      if ('$in' in cond && !cond.$in.includes(actual)) return false;
    } else if (actual !== cond) {
      return false;
    }
  }
  return true;
}

function applyUpdate (target, update = {}) {
  if (update.$set) {
    Object.assign(target, update.$set);
  }
  if (update.$inc) {
    for (const [k, delta] of Object.entries(update.$inc)) {
      target[k] = (typeof target[k] === 'number' ? target[k] : 0) + delta;
    }
  }
  return target;
}

function createMockReplicaSetDb () {
  return {
    async startSession () {
      let active = false;
      let staged = [];
      return {
        _staged: staged,
        inTransaction () { return active; },
        startTransaction () {
          active = true;
          staged = [];
          this._staged = staged;
        },
        async commitTransaction () {
          if (!active) return;
          for (const op of staged) {
            if (op.type === 'insert') {
              op.docs.push(op.doc);
            } else if (op.type === 'update') {
              const idx = op.docs.findIndex((d) => d._id === op.docId);
              if (idx !== -1) {
                op.docs[idx] = op.after;
              }
            }
          }
          active = false;
          staged = [];
          this._staged = staged;
        },
        async abortTransaction () {
          active = false;
          staged = [];
          this._staged = staged;
        },
        async endSession () {
          active = false;
        }
      };
    }
  };
}

function createTransactionalStores ({
  cutoverDocs = [],
  markerDocs = [],
  workerDocs = []
} = {}) {
  const db = createMockReplicaSetDb();

  const makeStore = (initialDocs, uniqueKey) => {
    const docs = initialDocs.map((d) => ({
      _id: d._id || new mongoose.Types.ObjectId(),
      ...JSON.parse(JSON.stringify(d))
    }));
    return {
      db,
      _docs: docs,
      find: jest.fn((filter = {}) => makeMockQuery(() =>
        docs.filter((d) => matchesFilter(d, filter)).map((d) => ({ ...d }))
      )),
      findOne: jest.fn((filter = {}) => makeMockQuery(() => {
        const found = docs.find((d) => matchesFilter(d, filter));
        return found ? JSON.parse(JSON.stringify(found)) : null;
      })),
      create: jest.fn(async (input, options = {}) => {
        const session = options && options.session ? options.session : null;
        const arr = Array.isArray(input) ? input : [input];
        const createdList = [];
        for (const item of arr) {
          const doc = {
            _id: new mongoose.Types.ObjectId(),
            ...JSON.parse(JSON.stringify(item))
          };
          if (session && session.inTransaction()) {
            session._staged.push({ type: 'insert', docs, doc });
          } else {
            docs.push(doc);
          }
          createdList.push(JSON.parse(JSON.stringify(doc)));
        }
        return Array.isArray(input) ? createdList : createdList[0];
      }),
      updateOne: jest.fn(async (filter, update) => {
        const idx = docs.findIndex((d) => matchesFilter(d, filter));
        if (idx === -1) return { modifiedCount: 0 };
        applyUpdate(docs[idx], update);
        return { modifiedCount: 1 };
      }),
      findOneAndUpdate: jest.fn(async (filter, update, options = {}) => {
        const session = options && options.session ? options.session : null;
        const idx = docs.findIndex((d) => matchesFilter(d, filter));
        if (idx === -1) {
          if (!options.upsert) return null;
          const created = {
            _id: new mongoose.Types.ObjectId(),
            ...(uniqueKey && filter[uniqueKey] ? { [uniqueKey]: filter[uniqueKey] } : {}),
            ...(update.$setOnInsert || {})
          };
          applyUpdate(created, update);
          if (session && session.inTransaction()) {
            session._staged.push({ type: 'insert', docs, doc: created });
          } else {
            docs.push(created);
          }
          return JSON.parse(JSON.stringify(created));
        }
        const clone = JSON.parse(JSON.stringify(docs[idx]));
        applyUpdate(clone, update);
        if (session && session.inTransaction()) {
          session._staged.push({ type: 'update', docs, docId: docs[idx]._id, after: clone });
        } else {
          docs[idx] = clone;
        }
        return JSON.parse(JSON.stringify(clone));
      })
    };
  };

  return {
    db,
    cutoverStore: makeStore(cutoverDocs, 'scope'),
    markerStore: makeStore(markerDocs, 'scope'),
    workerStore: makeStore(workerDocs, 'workerId')
  };
}

function createInMemoryOutboxStore () {
  const chainableEmpty = () => {
    const res = Promise.resolve([]);
    res.sort = () => res;
    res.limit = () => res;
    res.lean = () => res;
    return res;
  };
  return {
    find: jest.fn(() => chainableEmpty()),
    findOne: jest.fn(async () => null),
    create: jest.fn(async (doc) => doc),
    updateOne: jest.fn(async () => ({ modifiedCount: 0 })),
    updateMany: jest.fn(async () => ({ modifiedCount: 0 })),
    findOneAndUpdate: jest.fn(async () => null)
  };
}

function makeLegacyBaselineDoc () {
  return {
    scope: 'tunnelEndpointReprovision',
    mode: 'legacy',
    epoch: 0,
    minGuardVersion: 1,
    registrationSeq: 0
  };
}

function makeMarkerDoc ({
  highestMode = 'legacy',
  highestEpoch = 0,
  highestRank = 0
} = {}) {
  return {
    scope: 'tunnelEndpointReprovision',
    highestMode,
    highestEpoch,
    highestRank,
    baselineInitialized: true,
    baselineInitializedAt: new Date().toISOString(),
    lastAdvancedAt: highestEpoch > 0 ? new Date().toISOString() : null
  };
}

function makeNonScopedJob (id = 'modify-job-1', tasks = null, { remaining = 1 } = {}) {
  return {
    id,
    data: {
      metadata: {
        target: 'dev-a-machine',
        org: '507f1f77bcf86cd799439011',
        username: 'ops',
        init: false,
        sendAttempts: 0
      },
      message: {
        tasks: tasks || [{ entity: 'agent', message: 'modify-device' }]
      },
      response: {
        method: 'modify',
        data: {}
      }
    },
    toJSON: () => ({ attempts: { remaining } }),
    error: jest.fn(),
    failed: jest.fn(),
    state: jest.fn(),
    save: jest.fn()
  };
}

function makeScopedLegacyJob (id = 'reprov-legacy-1', tasks = null, { remaining = 2 } = {}) {
  return {
    id,
    data: {
      metadata: {
        target: 'dev-a-machine',
        org: '507f1f77bcf86cd799439011',
        username: 'ops',
        init: false,
        sendAttempts: 0
      },
      message: {
        tasks: tasks || [
          { entity: 'tunnel', message: 'reprovision-step-1' },
          { entity: 'tunnel', message: 'reprovision-step-2' }
        ]
      },
      response: {
        method: 'tunnelEndpointReprovision',
        data: { tunnelId: '507f1f77bcf86cd799439022' }
      }
    },
    toJSON: () => ({ attempts: { remaining } }),
    error: jest.fn(),
    failed: jest.fn(),
    state: jest.fn(),
    save: jest.fn()
  };
}

function makeFencedJob ({
  id = 'fenced-job-1',
  opId = 'op-fenced-1',
  revision = 1,
  entityType = 'tunnel',
  entityId = '507f1f77bcf86cd799439022',
  machineId = 'dev-a-machine',
  side = 'deviceA',
  action = 'reprovision'
} = {}) {
  return {
    id,
    data: {
      metadata: {
        target: machineId,
        org: '507f1f77bcf86cd799439011',
        username: 'outbox-relay',
        init: false,
        jobUpdated: false
      },
      message: {
        fence: {
          version: 1,
          opId,
          revision,
          entityType,
          entityId,
          machineId,
          side,
          action
        }
      },
      response: {
        method: 'fencedOutbox',
        data: {}
      }
    },
    toJSON: () => ({ attempts: { remaining: 1 } }),
    error: jest.fn(),
    failed: jest.fn(),
    state: jest.fn(),
    save: jest.fn()
  };
}

function makeFencedOnlyBaselineDoc ({
  expectedNewWorkerIds = ['worker-fenced-1'],
  expectedOldWorkerIds = ['worker-old-1']
} = {}) {
  const now = new Date().toISOString();
  return {
    scope: 'tunnelEndpointReprovision',
    mode: 'fenced_only',
    epoch: 2,
    minGuardVersion: 1,
    quiescenceGate: {
      attested: true,
      attestedBy: 'ops-admin',
      attestedAt: now,
      drainingEpoch: 1,
      oldWorkersTerminatedConfirmed: true,
      kueDrainVerifiedConfirmed: true,
      attestationTicket: 'CHG-HEALTH-GATE-1',
      expectedNewWorkerIds,
      expectedOldWorkerIds,
      oldWorkerEvidence: expectedOldWorkerIds.map((workerId) => ({
        workerId,
        verifiedRetired: true,
        verificationMethod: 'systemd_unit_inactive_verified',
        evidenceRef: `audit://${workerId}`,
        verifiedAt: now
      }))
    }
  };
}

function makeActiveGuardWorkerDoc (workerId) {
  return {
    workerId,
    scope: 'tunnelEndpointReprovision',
    role: 'all',
    supportsCutoverGuard: true,
    guardVersion: 1,
    cutoverGuardEnabled: true,
    preDispatchFenceEnabled: true,
    outboxRelayEnabled: true,
    observedCutoverMode: 'fenced_only',
    observedCutoverEpoch: 2,
    heartbeatSeq: 1,
    status: 'active'
  };
}

function matchesOutboxFilter (doc, filter = {}) {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === '$or' && Array.isArray(cond)) {
      if (!cond.some((sub) => matchesOutboxFilter(doc, sub))) return false;
      continue;
    }
    if (key === '$and' && Array.isArray(cond)) {
      if (!cond.every((sub) => matchesOutboxFilter(doc, sub))) return false;
      continue;
    }
    const actual = doc[key];
    const toComparable = (v) => (v instanceof Date ? v.getTime() : v);
    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
      if ('$exists' in cond) {
        const exists = Object.prototype.hasOwnProperty.call(doc, key) && actual !== undefined;
        if (Boolean(cond.$exists) !== exists) return false;
      }
      if ('$ne' in cond && toComparable(actual) === toComparable(cond.$ne)) return false;
      if ('$gt' in cond) {
        const a = toComparable(actual);
        const b = toComparable(cond.$gt);
        if (typeof a !== 'number' || !(a > b)) return false;
      }
      if ('$lt' in cond) {
        const a = toComparable(actual);
        const b = toComparable(cond.$lt);
        if (typeof a !== 'number' || !(a < b)) return false;
      }
      if ('$lte' in cond) {
        const a = toComparable(actual);
        const b = toComparable(cond.$lte);
        if (typeof a !== 'number' || !(a <= b)) return false;
      }
      if ('$gte' in cond) {
        const a = toComparable(actual);
        const b = toComparable(cond.$gte);
        if (typeof a !== 'number' || !(a >= b)) return false;
      }
      if ('$in' in cond && !cond.$in.includes(actual)) return false;
    } else if (toComparable(actual) !== toComparable(cond)) {
      return false;
    }
  }
  return true;
}

function createStatefulOutboxStore (initialDocs = []) {
  const docs = initialDocs.map((d) => ({
    _id: d._id || new mongoose.Types.ObjectId(),
    ...d
  }));
  const cloneDoc = (d) => ({ ...d });
  return {
    _docs: docs,
    find: jest.fn((filter = {}) => {
      const matched = docs.filter((d) => matchesOutboxFilter(d, filter)).map(cloneDoc);
      const res = Promise.resolve(matched);
      res.sort = () => res;
      res.limit = () => res;
      res.lean = () => res;
      return res;
    }),
    findOne: jest.fn(async (filter = {}) => {
      const found = docs.find((d) => matchesOutboxFilter(d, filter));
      return found ? cloneDoc(found) : null;
    }),
    create: jest.fn(async (doc) => {
      const stored = { _id: new mongoose.Types.ObjectId(), ...doc };
      docs.push(stored);
      return cloneDoc(stored);
    }),
    updateOne: jest.fn(async (filter, update) => {
      const idx = docs.findIndex((d) => matchesOutboxFilter(d, filter));
      if (idx === -1) return { modifiedCount: 0, matchedCount: 0 };
      applyUpdate(docs[idx], update);
      return { modifiedCount: 1, matchedCount: 1 };
    }),
    updateMany: jest.fn(async (filter, update) => {
      let count = 0;
      for (const d of docs) {
        if (matchesOutboxFilter(d, filter)) {
          applyUpdate(d, update);
          count += 1;
        }
      }
      return { modifiedCount: count, matchedCount: count };
    }),
    findOneAndUpdate: jest.fn(async (filter, update) => {
      const idx = docs.findIndex((d) => matchesOutboxFilter(d, filter));
      if (idx === -1) return null;
      applyUpdate(docs[idx], update);
      return cloneDoc(docs[idx]);
    })
  };
}

function makeOutboxRecord ({
  opId = 'op-fenced-1',
  revision = 1,
  entityType = 'tunnel',
  entityId = '507f1f77bcf86cd799439022',
  machineId = 'dev-a-machine',
  org = '507f1f77bcf86cd799439011',
  side = 'deviceA',
  action = 'reprovision',
  status = 'queued'
} = {}) {
  const now = new Date();
  return {
    _id: new mongoose.Types.ObjectId(),
    opId,
    org,
    entityType,
    entityId,
    machineId,
    side,
    revision,
    action,
    status,
    intent: {},
    kueJobId: status === 'queued' ? 'fenced-job-1' : null,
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
    createdAt: now,
    updatedAt: now
  };
}

describe('Phase 4 DispatchWorkerCapability lifecycle in ExpressServer & broker', () => {
  let tmpDir;
  let openApiPath;
  let httpCreateSpy;
  let httpsCreateSpy;
  let readFileSyncSpy;
  let fakeHttpServer;
  let fakeHttpsServer;
  let outboxStore;
  let activeServers;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleximanage-worker-cap-lifecycle-'));
    openApiPath = path.join(tmpDir, 'openapi.yaml');
    fs.writeFileSync(
      openApiPath,
      'servers:\n  - url: https://localhost:3443/api\ncomponents:\n  schemas: {}\n',
      'utf8'
    );
  });

  afterAll(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    for (const key of Object.keys(queueProcessors)) {
      delete queueProcessors[key];
    }
    activeServers = [];

    mockConfigState.brokerCutoverGuardEnabled = false;
    mockConfigState.brokerPreDispatchFenceEnabled = false;
    mockConfigState.brokerOutboxRelayEnabled = false;
    mockConfigState.brokerWorkerHeartbeatIntervalMs = 1000;
    mockConfigState.brokerWorkerHeartbeatTimeoutMs = 3000;
    mockConfigState.brokerOutboxRelayIntervalMs = 500;

    cutoverGuard.resetRuntime();
    preDispatchFence.resetRuntime();
    if (typeof broker.resetDrainState === 'function') {
      broker.resetDrainState();
    }

    outboxStore = createInMemoryOutboxStore();
    preDispatchFence.configureRuntime({ outboxStore });

    mockDeviceQueues.drainAndShutdown.mockResolvedValue({
      drained: true,
      timedOut: false,
      error: null
    });
    mockDevUtils.sendMsg.mockImplementation(
      () => (inp, cb) => cb(null, { message: 'ok', 'router-cfg-hash': 'hash-1' })
    );

    fakeHttpServer = {
      listen: jest.fn(),
      on: jest.fn(),
      close: jest.fn()
    };
    fakeHttpsServer = {
      listen: jest.fn(),
      on: jest.fn(),
      close: jest.fn()
    };

    httpCreateSpy = jest.spyOn(http, 'createServer').mockReturnValue(fakeHttpServer);
    httpsCreateSpy = jest.spyOn(https, 'createServer').mockReturnValue(fakeHttpsServer);
    const realReadFileSync = fs.readFileSync.bind(fs);
    readFileSyncSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((p, opts) => {
      if (String(p).includes('cert.key') || String(p).includes('cert.pem')) {
        return Buffer.from('test-cert-placeholder');
      }
      return realReadFileSync(p, opts);
    });
  });

  afterEach(async () => {
    jest.useRealTimers();
    for (const srv of activeServers) {
      try {
        await srv.close({ drainTimeoutMs: 50 });
      } catch (_err) {}
    }
    activeServers = [];
    httpCreateSpy.mockRestore();
    httpsCreateSpy.mockRestore();
    readFileSyncSpy.mockRestore();
    if (typeof broker.resetDrainState === 'function') {
      broker.resetDrainState();
    }
    preDispatchFence.resetRuntime();
    cutoverGuard.resetRuntime();
  });

  async function startServer () {
    const server = new ExpressServer(3000, 3443, openApiPath);
    activeServers.push(server);
    await server.startupPromise;
    return server;
  }

  describe('1. Startup flag OFF performs zero capability writes and zero heartbeats', () => {
    test(
      'flag OFF with intact baseline writes zero capability/cutover/marker docs and 0 timers',
      async () => {
        const { cutoverStore, markerStore, workerStore } = createTransactionalStores({
          cutoverDocs: [makeLegacyBaselineDoc()],
          markerDocs: [makeMarkerDoc()],
          workerDocs: []
        });

        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs,
          workerId: 'worker-flag-off-1'
        });

        const server = await startServer();

        expect(server.workerCapabilityLifecycle).toBeNull();
        expect(jest.getTimerCount()).toBe(0);
        expect(workerStore._docs).toHaveLength(0);
        expect(workerStore.findOneAndUpdate).not.toHaveBeenCalled();
        expect(workerStore.create).not.toHaveBeenCalled();
        expect(cutoverStore.findOneAndUpdate).not.toHaveBeenCalled();
        expect(markerStore.findOneAndUpdate).not.toHaveBeenCalled();

        await jest.advanceTimersByTimeAsync(10000);
        expect(workerStore.findOneAndUpdate).not.toHaveBeenCalled();

        const closeRes = await server.close();
        expect(closeRes.capabilityStopResult).toMatchObject({
          active: false,
          transitionedToStopped: false,
          requiresOperatorReview: false
        });
        expect(workerStore.findOneAndUpdate).not.toHaveBeenCalled();
      });

    test(
      'never registers or heartbeats before durable baseline exists (even with flag ON)',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;

        const { cutoverStore, markerStore, workerStore } = createTransactionalStores({
          cutoverDocs: [],
          markerDocs: [],
          workerDocs: []
        });

        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs,
          workerId: 'worker-before-baseline'
        });

        const server = new ExpressServer(3000, 3443, openApiPath);
        activeServers.push(server);

        await expect(server.startupPromise).rejects.toThrow(/uninitialized|baseline/i);

        expect(workerStore._docs).toHaveLength(0);
        expect(workerStore.findOneAndUpdate).not.toHaveBeenCalled();
        expect(cutoverStore.findOneAndUpdate).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(0);
        expect(fakeHttpServer.listen).not.toHaveBeenCalled();
      });

    test(
      'direct heartbeatWorkerCapability refuses with zero DB writes when cutover guard is OFF',
      async () => {
        const { cutoverStore, markerStore, workerStore } = createTransactionalStores({
          cutoverDocs: [makeLegacyBaselineDoc()],
          markerDocs: [makeMarkerDoc()],
          workerDocs: []
        });

        await expect(cutoverGuard.heartbeatWorkerCapability({
          cutoverStore,
          markerStore,
          workerStore,
          workerId: 'worker-off-hb',
          configs: mockConfigs
        })).rejects.toMatchObject({ code: 'CUTOVER_GUARD_DISABLED' });

        expect(workerStore.findOneAndUpdate).not.toHaveBeenCalled();
      });

    test('DispatchWorkerCapability schema declares NO TTL index (expireAfterSeconds)', () => {
      const schemaSource = fs.readFileSync(
        path.join(__dirname, '..', 'models', 'dispatchCutoverState.js'),
        'utf8'
      );
      expect(schemaSource).not.toMatch(/expireAfterSeconds\s*:/);
    });

    test('production configs.js keeps all cutover/fence/relay flags OFF by default', () => {
      const savedGuard = process.env.BROKER_CUTOVER_GUARD_ENABLED;
      const savedFence = process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED;
      const savedRelay = process.env.BROKER_OUTBOX_RELAY_ENABLED;
      delete process.env.BROKER_CUTOVER_GUARD_ENABLED;
      delete process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED;
      delete process.env.BROKER_OUTBOX_RELAY_ENABLED;
      try {
        jest.isolateModules(() => {
          jest.unmock('../configs');
          const realConfigs = require('../configs')();
          expect(realConfigs.get('brokerCutoverGuardEnabled', 'boolean')).toBe(false);
          expect(realConfigs.get('brokerPreDispatchFenceEnabled', 'boolean')).toBe(false);
          expect(realConfigs.get('brokerOutboxRelayEnabled', 'boolean')).toBe(false);
          expect(realConfigs.get('brokerWorkerHeartbeatIntervalMs', 'number')).toBeGreaterThan(0);
          expect(realConfigs.get('brokerWorkerHeartbeatTimeoutMs', 'number')).toBeGreaterThan(0);
        });
      } finally {
        if (savedGuard !== undefined) process.env.BROKER_CUTOVER_GUARD_ENABLED = savedGuard;
        if (savedFence !== undefined) process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED = savedFence;
        if (savedRelay !== undefined) process.env.BROKER_OUTBOX_RELAY_ENABLED = savedRelay;
      }
    });
  });

  describe(
    '2. Flag ON registration, monotonic epoch heartbeat, and zero auto cutover transition',
    () => {
      test(
        'registers AFTER baseline compatibility and BEFORE broker admission, heartbeats ' +
        'monotonically across epoch advances, rejects epoch regression, and never ' +
        'auto-transitions cutover mode',
        async () => {
          mockConfigState.brokerCutoverGuardEnabled = true;

          const eventOrder = [];
          const { cutoverStore, markerStore, workerStore } = createTransactionalStores({
            cutoverDocs: [makeLegacyBaselineDoc()],
            markerDocs: [makeMarkerDoc()],
            workerDocs: []
          });

          const origCutoverFindOne = cutoverStore.findOne;
          cutoverStore.findOne = jest.fn((...args) => {
            eventOrder.push('cutoverStore.findOne');
            return origCutoverFindOne(...args);
          });
          const origWorkerFau = workerStore.findOneAndUpdate;
          workerStore.findOneAndUpdate = jest.fn(async (...args) => {
            eventOrder.push('workerStore.findOneAndUpdate');
            return origWorkerFau(...args);
          });
          mockConnections.registerConnectCallback.mockImplementation((name) => {
            if (name === 'broker') eventOrder.push('broker.registerConnectCallback');
          });
          fakeHttpServer.listen.mockImplementation(() => {
            eventOrder.push('http.listen');
          });

          cutoverGuard.configureRuntime({
            cutoverStore,
            markerStore,
            workerStore,
            configs: mockConfigs,
            workerId: 'worker-new-mono-1'
          });

          const server = await startServer();

          expect(server.workerCapabilityLifecycle).toBeTruthy();
          expect(workerStore._docs).toHaveLength(1);
          expect(workerStore._docs[0]).toMatchObject({
            workerId: 'worker-new-mono-1',
            scope: 'tunnelEndpointReprovision',
            status: 'active',
            cutoverGuardEnabled: true,
            observedCutoverMode: 'legacy',
            observedCutoverEpoch: 0,
            heartbeatSeq: 1
          });

          // Strict ordering: baseline check -> registration -> broker callback -> listen
          const baselineIdx = eventOrder.indexOf('cutoverStore.findOne');
          const registerIdx = eventOrder.indexOf('workerStore.findOneAndUpdate');
          const brokerIdx = eventOrder.indexOf('broker.registerConnectCallback');
          const listenIdx = eventOrder.indexOf('http.listen');
          expect(baselineIdx).toBeGreaterThanOrEqual(0);
          expect(registerIdx).toBeGreaterThan(baselineIdx);
          expect(brokerIdx).toBeGreaterThan(registerIdx);
          expect(listenIdx).toBeGreaterThan(brokerIdx);

          // Cutover mode MUST NOT auto-transition
          expect(cutoverStore._docs[0].mode).toBe('legacy');
          expect(cutoverStore._docs[0].epoch).toBe(0);

          // Periodic heartbeat increments heartbeatSeq monotonically at epoch 0
          await jest.advanceTimersByTimeAsync(1000);
          expect(workerStore._docs[0].heartbeatSeq).toBe(2);
          expect(workerStore._docs[0].observedCutoverEpoch).toBe(0);
          expect(cutoverStore._docs[0].mode).toBe('legacy');

          // Explicit operator transition to draining (epoch 1): next heartbeat observes epoch 1
          await cutoverGuard.transitionToDraining({
            cutoverStore,
            markerStore,
            expectedEpoch: 0,
            updatedBy: 'ops-admin',
            reason: 'manual operator drain'
          });

          await jest.advanceTimersByTimeAsync(1000);
          expect(workerStore._docs[0].heartbeatSeq).toBe(3);
          expect(workerStore._docs[0].observedCutoverMode).toBe('draining');
          expect(workerStore._docs[0].observedCutoverEpoch).toBe(1);
          // Heartbeat still NEVER auto-transitions draining -> fenced_only
          expect(cutoverStore._docs[0].mode).toBe('draining');
          expect(cutoverStore._docs[0].epoch).toBe(1);

          // Simulate durable state regression back to epoch 0 (below observed epoch 1)
          cutoverStore._docs[0].mode = 'legacy';
          cutoverStore._docs[0].epoch = 0;

          await jest.advanceTimersByTimeAsync(1000);
          // Must NOT regress worker's observedCutoverEpoch or increment heartbeatSeq
          expect(workerStore._docs[0].observedCutoverEpoch).toBe(1);
          expect(workerStore._docs[0].heartbeatSeq).toBe(3);

          // And worker must now fail closed permanently on monotonic violation
          expect(() => cutoverGuard.assertWorkerHeartbeatHealthy({ configs: mockConfigs }))
            .toThrow(/monotonic|heartbeat/i);
        }
      );
    });

  describe(
    '3. Old-worker inventory, stopped evidence, and never treating TTL expiry as stopped',
    () => {
      test(
        'stale/TTL-expired heartbeat on active old worker NEVER proves stopped; requires ' +
        'explicit stopped status AND independent out-of-band operator oldWorkerEvidence',
        async () => {
          mockConfigState.brokerCutoverGuardEnabled = true;
          mockConfigState.brokerPreDispatchFenceEnabled = true;
          mockConfigState.brokerOutboxRelayEnabled = true;

          const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
          const { cutoverStore, markerStore, workerStore } = createTransactionalStores({
            cutoverDocs: [makeLegacyBaselineDoc()],
            markerDocs: [makeMarkerDoc()],
            workerDocs: []
          });

          await cutoverGuard.transitionToDraining({
            cutoverStore,
            markerStore,
            expectedEpoch: 0,
            updatedBy: 'ops-admin',
            reason: 'begin cutover drain'
          });

          // Register new worker (guard + fenced flags ON) and old worker with 48h stale heartbeat
          await cutoverGuard.registerWorkerCapability({
            cutoverStore,
            markerStore,
            workerStore,
            workerId: 'worker-new-1',
            configs: mockConfigs,
            supportsCutoverGuard: true,
            guardVersion: 1
          });
          await cutoverGuard.registerWorkerCapability({
            cutoverStore,
            markerStore,
            workerStore,
            workerId: 'worker-old-1',
            configs: { get: () => false },
            supportsCutoverGuard: false,
            guardVersion: 0,
            now: twoDaysAgo
          });

          const validOldEvidence = [{
            workerId: 'worker-old-1',
            verifiedRetired: true,
            verificationMethod: 'systemd-stop-and-host-ps-audit',
            evidenceRef: 'CHG-901:host-1:ps-empty',
            verifiedAt: new Date()
          }];

          // 1. Even with 48h stale heartbeat AND operator evidence, active old worker blocks!
          await expect(cutoverGuard.transitionToFencedOnly({
            cutoverStore,
            markerStore,
            workerStore,
            expectedEpoch: 1,
            updatedBy: 'ops-admin',
            reason: 'attempt cutover while old worker active with stale heartbeat',
            expectedWorkerIds: ['worker-new-1'],
            expectedOldWorkerIds: ['worker-old-1'],
            attestation: {
              attestedBy: 'ops-admin',
              attestationTicket: 'CHG-901',
              drainingEpoch: 1,
              oldWorkersTerminatedConfirmed: true,
              kueDrainVerifiedConfirmed: true,
              oldWorkerEvidence: validOldEvidence
            }
          })).rejects.toMatchObject({ code: 'RETIRED_OLD_WORKER_STILL_ACTIVE' });

          // 2. Now explicitly mark old worker stopped AFTER confirmed full drain
          await cutoverGuard.markWorkerCapabilityStopped({
            workerStore,
            workerId: 'worker-old-1',
            configs: mockConfigs,
            relayDrained: true,
            queuesDrained: true,
            reason: 'graceful_shutdown'
          });
          const oldDoc = workerStore._docs.find((d) => d.workerId === 'worker-old-1');
          expect(oldDoc.status).toBe('stopped');
          expect(oldDoc.stoppedCleanly).toBe(true);

          // 3. TTL expiry inference MUST still be rejected even after status is 'stopped'
          await expect(cutoverGuard.transitionToFencedOnly({
            cutoverStore,
            markerStore,
            workerStore,
            expectedEpoch: 1,
            updatedBy: 'ops-admin',
            reason: 'attempt cutover with ttl expiry inference',
            expectedWorkerIds: ['worker-new-1'],
            expectedOldWorkerIds: ['worker-old-1'],
            attestation: {
              attestedBy: 'ops-admin',
              attestationTicket: 'CHG-901',
              drainingEpoch: 1,
              oldWorkersTerminatedConfirmed: true,
              kueDrainVerifiedConfirmed: true,
              inferredFromTtlExpiry: true,
              oldWorkerEvidence: validOldEvidence
            }
          })).rejects.toMatchObject({ code: 'UNSAFE_QUIESCENCE_INFERENCE_REJECTED' });

          // 4. Missing old-worker evidence MUST still be rejected even after status is 'stopped'
          await expect(cutoverGuard.transitionToFencedOnly({
            cutoverStore,
            markerStore,
            workerStore,
            expectedEpoch: 1,
            updatedBy: 'ops-admin',
            reason: 'attempt cutover without independent oldWorkerEvidence',
            expectedWorkerIds: ['worker-new-1'],
            expectedOldWorkerIds: ['worker-old-1'],
            attestation: {
              attestedBy: 'ops-admin',
              attestationTicket: 'CHG-901',
              drainingEpoch: 1,
              oldWorkersTerminatedConfirmed: true,
              kueDrainVerifiedConfirmed: true,
              oldWorkerEvidence: []
            }
          })).rejects.toMatchObject({ code: 'OLD_WORKER_EVIDENCE_INCOMPLETE' });

          // 5. With stopped old worker + disjoint inventory + independent evidence,
          //    operator-initiated transitionToFencedOnly succeeds!
          const fencedState = await cutoverGuard.transitionToFencedOnly({
            cutoverStore,
            markerStore,
            workerStore,
            expectedEpoch: 1,
            updatedBy: 'ops-admin',
            reason: 'verified old worker stopped and audited',
            expectedWorkerIds: ['worker-new-1'],
            expectedOldWorkerIds: ['worker-old-1'],
            attestation: {
              attestedBy: 'ops-admin',
              attestationTicket: 'CHG-901',
              drainingEpoch: 1,
              oldWorkersTerminatedConfirmed: true,
              kueDrainVerifiedConfirmed: true,
              oldWorkerEvidence: validOldEvidence
            }
          });
          expect(fencedState.mode).toBe('fenced_only');
          expect(fencedState.epoch).toBe(2);
        }
      );
    });

  describe(
    '4. Shutdown marks stopped ONLY after relay and queues fully drained; ' +
    'timeout leaves active/unknown',
    () => {
      test(
        'graceful shutdown waits for BOTH relay AND in-flight broker queue job before ' +
        'writing stopped',
        async () => {
          mockConfigState.brokerCutoverGuardEnabled = true;
          mockConfigState.brokerPreDispatchFenceEnabled = true;
          mockConfigState.brokerOutboxRelayEnabled = true;

          const { cutoverStore, markerStore, workerStore } = createTransactionalStores({
            cutoverDocs: [makeLegacyBaselineDoc()],
            markerDocs: [makeMarkerDoc()],
            workerDocs: []
          });

          let releaseRelay;
          let markRelayEntered;
          const relayEntered = new Promise((resolve) => { markRelayEntered = resolve; });
          outboxStore.find = jest.fn(() => {
            markRelayEntered();
            const p = new Promise((resolve) => {
              releaseRelay = () => resolve([]);
            });
            p.sort = () => p;
            p.limit = () => p;
            p.lean = () => p;
            return p;
          });

          let releaseJob;
          let markJobEntered;
          const jobEntered = new Promise((resolve) => { markJobEntered = resolve; });
          mockDevUtils.sendMsg.mockImplementation(() => (inp, cb) => {
            markJobEntered();
            releaseJob = () => cb(null, { message: 'ok', 'router-cfg-hash': 'hash-1' });
          });

          cutoverGuard.configureRuntime({
            cutoverStore,
            markerStore,
            workerStore,
            configs: mockConfigs,
            workerId: 'worker-clean-drain-1'
          });

          const server = await startServer();
          await broker.deviceConnectionOpened('dev-a-machine');
          const processor = queueProcessors['dev-a-machine'];

          // Start BOTH an in-flight relay cycle AND an in-flight broker job
          const relayPromise = server.outboxRelayWorker.runOnce();
          await relayEntered;

          const jobPromise = processor(makeNonScopedJob('in-flight-job-1'));
          await jobEntered;

          // Begin shutdown
          let closeDone = false;
          const closePromise = server.close({ drainTimeoutMs: 5000 }).then((res) => {
            closeDone = true;
            return res;
          });

          await Promise.resolve();
          await Promise.resolve();

          // Still active while BOTH relay and job are in flight
          expect(closeDone).toBe(false);
          expect(workerStore._docs[0].status).toBe('active');

          // Release relay ONLY — broker job is STILL in flight -> MUST remain active!
          releaseRelay();
          await relayPromise;
          await Promise.resolve();
          await Promise.resolve();

          expect(closeDone).toBe(false);
          expect(workerStore._docs[0].status).toBe('active');

          // Now release broker job -> BOTH relay and queues fully drained -> marks stopped!
          releaseJob();
          await jobPromise;
          const closeRes = await closePromise;

          expect(closeDone).toBe(true);
          expect(closeRes.relayStopResult).toMatchObject({ stopped: true, drained: true });
          expect(closeRes.queueDrainResult).toMatchObject({ drained: true, timedOut: false });
          expect(closeRes.capabilityStopResult).toMatchObject({
            active: true,
            transitionedToStopped: true,
            status: 'stopped',
            requiresOperatorReview: false
          });
          expect(workerStore._docs[0]).toMatchObject({
            workerId: 'worker-clean-drain-1',
            status: 'stopped',
            stoppedCleanly: true,
            stopReason: 'graceful_shutdown'
          });
          expect(workerStore._docs[0].stoppedAt).toBeTruthy();
          expect(cutoverStore._docs[0].mode).toBe('legacy');
          expect(jest.getTimerCount()).toBe(0);
        }
      );

      test(
        'relay drain timeout leaves capability active/unknown, requires operator review, ' +
      'and bin/www exits 1',
        async () => {
          mockConfigState.brokerCutoverGuardEnabled = true;
          mockConfigState.brokerPreDispatchFenceEnabled = true;
          mockConfigState.brokerOutboxRelayEnabled = true;

          const { cutoverStore, markerStore, workerStore } = createTransactionalStores({
            cutoverDocs: [makeLegacyBaselineDoc()],
            markerDocs: [makeMarkerDoc()],
            workerDocs: []
          });

          let releaseRelay;
          let markRelayEntered;
          const relayEntered = new Promise((resolve) => { markRelayEntered = resolve; });
          outboxStore.find = jest.fn(() => {
            markRelayEntered();
            const p = new Promise((resolve) => {
              releaseRelay = () => resolve([]);
            });
            p.sort = () => p;
            p.limit = () => p;
            p.lean = () => p;
            return p;
          });

          cutoverGuard.configureRuntime({
            cutoverStore,
            markerStore,
            workerStore,
            configs: mockConfigs,
            workerId: 'worker-relay-timeout-1'
          });

          const proc = new EventEmitter();
          proc.exit = jest.fn();

          const lifecycle = createServerLifecycle({
            ExpressServerClass: ExpressServer,
            configsObj: mockConfigs,
            loggerObj: mockLogger,
            processObj: proc,
            openapiYamlPath: openApiPath,
            shutdownTimeoutMs: 5000,
            relayDrainTimeoutMs: 250
          });

          const server = await lifecycle.start();
          activeServers.push(server);

          const relayPromise = server.outboxRelayWorker.runOnce();
          await relayEntered;

          proc.emit('SIGTERM');
          await jest.advanceTimersByTimeAsync(250);
          await lifecycle.getShutdownPromise();

          // Capability MUST NOT be marked stopped — remains active for operator review
          expect(workerStore._docs[0].status).toBe('active');
          expect(workerStore._docs[0].stoppedCleanly).toBeFalsy();
          expect(proc.exit).toHaveBeenCalledWith(1);

          // Even if the late relay cycle eventually finishes, it must NEVER silently mark stopped
          releaseRelay();
          await relayPromise;
          await Promise.resolve();
          expect(workerStore._docs[0].status).toBe('active');
        }
      );

      test(
        'broker queue drain timeout (even with relay drained) leaves capability active/unknown ' +
      'and requires operator review',
        async () => {
          mockConfigState.brokerCutoverGuardEnabled = true;

          const { cutoverStore, markerStore, workerStore } = createTransactionalStores({
            cutoverDocs: [makeLegacyBaselineDoc()],
            markerDocs: [makeMarkerDoc()],
            workerDocs: []
          });

          let releaseJob;
          let markJobEntered;
          const jobEntered = new Promise((resolve) => { markJobEntered = resolve; });
          mockDevUtils.sendMsg.mockImplementation(() => (inp, cb) => {
            markJobEntered();
            releaseJob = () => cb(null, { message: 'ok', 'router-cfg-hash': 'hash-1' });
          });

          cutoverGuard.configureRuntime({
            cutoverStore,
            markerStore,
            workerStore,
            configs: mockConfigs,
            workerId: 'worker-queue-timeout-1'
          });

          const server = await startServer();
          await broker.deviceConnectionOpened('dev-a-machine');
          const processor = queueProcessors['dev-a-machine'];

          const jobPromise = processor(makeNonScopedJob('hung-job-1'));
          await jobEntered;

          const closePromise = server.close({ drainTimeoutMs: 250 });
          await jest.advanceTimersByTimeAsync(250);
          const closeRes = await closePromise;

          expect(closeRes.queueDrainResult).toMatchObject({
            drained: false,
            timedOut: true,
            inFlightJobs: 1
          });
          expect(closeRes.capabilityStopResult).toMatchObject({
            active: true,
            transitionedToStopped: false,
            status: 'active_unknown',
            requiresOperatorReview: true,
            queuesDrained: false
          });
          expect(workerStore._docs[0].status).toBe('active');
          expect(workerStore._docs[0].stoppedCleanly).toBeFalsy();

          // Clean up hung job for afterEach
          releaseJob();
          await jobPromise;
        }
      );

      test(
        'markWorkerCapabilityStopped fails closed when relayDrained or queuesDrained is false',
        async () => {
          mockConfigState.brokerCutoverGuardEnabled = true;
          const { cutoverStore, markerStore, workerStore } = createTransactionalStores({
            cutoverDocs: [makeLegacyBaselineDoc()],
            markerDocs: [makeMarkerDoc()],
            workerDocs: []
          });

          await cutoverGuard.registerWorkerCapability({
            cutoverStore,
            markerStore,
            workerStore,
            workerId: 'worker-guard-stop-1',
            configs: mockConfigs
          });

          await expect(cutoverGuard.markWorkerCapabilityStopped({
            workerStore,
            workerId: 'worker-guard-stop-1',
            configs: mockConfigs,
            relayDrained: false,
            queuesDrained: true
          })).rejects.toMatchObject({ code: 'WORKER_STOP_REQUIRES_FULL_DRAIN' });

          await expect(cutoverGuard.markWorkerCapabilityStopped({
            workerStore,
            workerId: 'worker-guard-stop-1',
            configs: mockConfigs,
            relayDrained: true,
            queuesDrained: false
          })).rejects.toMatchObject({ code: 'WORKER_STOP_REQUIRES_FULL_DRAIN' });

          expect(workerStore._docs[0].status).toBe('active');
        });

      test(
        'DB failure writing stopped transition after full drain leaves status unknown, ' +
      'requires operator review, and exits 1',
        async () => {
          mockConfigState.brokerCutoverGuardEnabled = true;

          const { cutoverStore, markerStore, workerStore } = createTransactionalStores({
            cutoverDocs: [makeLegacyBaselineDoc()],
            markerDocs: [makeMarkerDoc()],
            workerDocs: []
          });

          cutoverGuard.configureRuntime({
            cutoverStore,
            markerStore,
            workerStore,
            configs: mockConfigs,
            workerId: 'worker-stop-db-err-1'
          });

          const proc = new EventEmitter();
          proc.exit = jest.fn();

          const lifecycle = createServerLifecycle({
            ExpressServerClass: ExpressServer,
            configsObj: mockConfigs,
            loggerObj: mockLogger,
            processObj: proc,
            openapiYamlPath: openApiPath,
            shutdownTimeoutMs: 5000,
            relayDrainTimeoutMs: 1000
          });

          const server = await lifecycle.start();
          activeServers.push(server);

          // Fail MongoDB write right when shutdown tries to write status='stopped'
          workerStore.findOneAndUpdate = jest.fn(async () => {
            throw new Error('MongoNetworkError: write stopped failed');
          });

          proc.emit('SIGTERM');
          await lifecycle.getShutdownPromise();

          expect(workerStore._docs[0].status).toBe('active');
          expect(proc.exit).toHaveBeenCalledWith(1);
          expect(mockLogger.error).toHaveBeenCalled();
        }
      );
    });

  describe('5. Lost DB heartbeat fails closed BEFORE accepting new broker jobs', () => {
    test(
      'DB error on heartbeat immediately fails closed on new jobs and new device connections, ' +
      'then recovers only after a fresh DB heartbeat succeeds',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;

        const { cutoverStore, markerStore, workerStore } = createTransactionalStores({
          cutoverDocs: [makeLegacyBaselineDoc()],
          markerDocs: [makeMarkerDoc()],
          workerDocs: []
        });

        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs,
          workerId: 'worker-hb-loss-1'
        });

        await startServer();
        await broker.deviceConnectionOpened('dev-a-machine');
        const processor = queueProcessors['dev-a-machine'];

        // Healthy: first job succeeds
        await expect(processor(makeNonScopedJob('job-before-loss'))).resolves.toBe(true);
        expect(mockDevUtils.sendMsg).toHaveBeenCalledTimes(1);

        // Simulate MongoDB outage during next periodic heartbeat
        const origWorkerFau = workerStore.findOneAndUpdate;
        workerStore.findOneAndUpdate = jest.fn(async () => {
          throw new Error('MongoNetworkError: primary unreachable');
        });

        await jest.advanceTimersByTimeAsync(1000);

        // New job MUST fail closed BEFORE calling devUtils.sendMsg
        mockDevUtils.sendMsg.mockClear();
        await expect(processor(makeNonScopedJob('job-during-loss')))
          .rejects.toMatchObject({ code: 'WORKER_HEARTBEAT_LOST' });
        expect(mockDevUtils.sendMsg).not.toHaveBeenCalled();

        // New device connection MUST also fail closed without starting queue
        mockDeviceQueues.startQueue.mockClear();
        mockConnections.deviceDisconnect.mockClear();
        await broker.deviceConnectionOpened('dev-b-machine');
        expect(mockDeviceQueues.startQueue).not.toHaveBeenCalled();
        expect(mockConnections.deviceDisconnect).toHaveBeenCalledWith('dev-b-machine');

        // Restore MongoDB; next heartbeat succeeds -> broker accepts new jobs again
        workerStore.findOneAndUpdate = origWorkerFau;
        await jest.advanceTimersByTimeAsync(1000);

        await expect(processor(makeNonScopedJob('job-after-recovery'))).resolves.toBe(true);
        expect(mockDevUtils.sendMsg).toHaveBeenCalledTimes(1);
      }
    );

    test(
      'hung DB heartbeat exceeding heartbeatTimeoutMs fails closed BEFORE accepting new jobs',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;
        mockConfigState.brokerWorkerHeartbeatIntervalMs = 1000;
        mockConfigState.brokerWorkerHeartbeatTimeoutMs = 2500;

        const { cutoverStore, markerStore, workerStore } = createTransactionalStores({
          cutoverDocs: [makeLegacyBaselineDoc()],
          markerDocs: [makeMarkerDoc()],
          workerDocs: []
        });

        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs,
          workerId: 'worker-hb-hung-1'
        });

        const server = await startServer();
        await broker.deviceConnectionOpened('dev-a-machine');
        const processor = queueProcessors['dev-a-machine'];

        // Hang DB heartbeat indefinitely
        let releaseHungHeartbeat;
        workerStore.findOneAndUpdate = jest.fn(() => new Promise((resolve) => {
          releaseHungHeartbeat = () => resolve(null);
        }));

        // Advance past heartbeatTimeoutMs (2500ms) while heartbeat is still hung
        await jest.advanceTimersByTimeAsync(2600);

        mockDevUtils.sendMsg.mockClear();
        await expect(processor(makeNonScopedJob('job-while-hb-hung')))
          .rejects.toMatchObject({ code: 'WORKER_HEARTBEAT_STALE' });
        expect(mockDevUtils.sendMsg).not.toHaveBeenCalled();

        if (releaseHungHeartbeat) {
          releaseHungHeartbeat();
          if (
            server.workerCapabilityLifecycle &&
            server.workerCapabilityLifecycle.inFlightHeartbeat
          ) {
            await server.workerCapabilityLifecycle.inFlightHeartbeat;
          }
        }
      }
    );
  });

  describe('6. Centralized pre-send & relay lifecycle health gate (review repair)', () => {
    test(
      'heartbeat fails AFTER job admitted and BEFORE first send (non-scoped & scoped legacy): ' +
      'blocks first send and keeps pre-send non-delivery retry-safe',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;

        const { cutoverStore, markerStore, workerStore } = createTransactionalStores({
          cutoverDocs: [makeLegacyBaselineDoc()],
          markerDocs: [makeMarkerDoc()],
          workerDocs: []
        });

        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs,
          workerId: 'worker-pre-send-first-1'
        });

        await startServer();
        await broker.deviceConnectionOpened('dev-a-machine');
        const processor = queueProcessors['dev-a-machine'];

        // 1) Non-scoped legacy job: pause ensureStartupCompatibilityValidated AFTER
        // deviceProcessor's entry health check passed, fail heartbeat while paused, then resume.
        const origCutoverFindOne = cutoverStore.findOne;
        const origWorkerFau = workerStore.findOneAndUpdate;
        let pauseOnce = true;
        let releaseValidation;
        let markValidationEntered;
        const validationEntered = new Promise((resolve) => { markValidationEntered = resolve; });

        cutoverStore.findOne = jest.fn((filter) => {
          if (pauseOnce) {
            pauseOnce = false;
            markValidationEntered();
            return makeMockQuery(() => new Promise((resolve) => {
              releaseValidation = () => resolve(JSON.parse(JSON.stringify(cutoverStore._docs[0])));
            }));
          }
          return origCutoverFindOne(filter);
        });

        mockDevUtils.sendMsg.mockClear();
        syncModule.updateSyncStatusBasedOnJobResult.mockClear();
        dispatcherModule.error.mockClear();

        const nonScopedJob = makeNonScopedJob('job-after-admit-before-first', [
          { entity: 'agent', message: 'step-1' }
        ], { remaining: 2 });
        const jobPromise = processor(nonScopedJob);
        await validationEntered;

        // Heartbeat fails while job is already admitted past broker.js:202!
        workerStore.findOneAndUpdate = jest.fn(async () => {
          throw new Error('MongoNetworkError: heartbeat lost after admit');
        });
        await jest.advanceTimersByTimeAsync(1000);

        releaseValidation();
        await expect(jobPromise).rejects.toMatchObject({
          code: 'WORKER_HEARTBEAT_LOST',
          retrySafe: true,
          ambiguous: false,
          requiresSyncBarrier: false,
          sentTaskCount: 0
        });
        expect(mockDevUtils.sendMsg).not.toHaveBeenCalled();
        expect(syncModule.updateSyncStatusBasedOnJobResult).not.toHaveBeenCalled();
        expect(dispatcherModule.error).not.toHaveBeenCalled();
        expect(nonScopedJob.failed).not.toHaveBeenCalled();

        // Recover heartbeat for scoped legacy sub-case
        cutoverStore.findOne = origCutoverFindOne;
        workerStore.findOneAndUpdate = origWorkerFau;
        await jest.advanceTimersByTimeAsync(1000);

        // 2) Scoped legacy job: let pre_dispatch admission pass, pause pre_first_task
        // admission (broker.js:277), fail heartbeat while paused, then resume.
        let cutoverReads = 0;
        let releasePreFirst;
        let markPreFirstEntered;
        const preFirstEntered = new Promise((resolve) => { markPreFirstEntered = resolve; });
        cutoverStore.findOne = jest.fn((filter) => {
          cutoverReads += 1;
          // 1: ensureStartupCompatibilityValidated, 2: pre_dispatch, 3: pre_first_task
          if (cutoverReads === 3) {
            markPreFirstEntered();
            return makeMockQuery(() => new Promise((resolve) => {
              releasePreFirst = () => resolve(JSON.parse(JSON.stringify(cutoverStore._docs[0])));
            }));
          }
          return origCutoverFindOne(filter);
        });

        mockDevUtils.sendMsg.mockClear();
        syncModule.updateSyncStatusBasedOnJobResult.mockClear();
        dispatcherModule.error.mockClear();

        const scopedJob = makeScopedLegacyJob('scoped-before-first-1', [
          { entity: 'tunnel', message: 'reprov-1' },
          { entity: 'tunnel', message: 'reprov-2' }
        ], { remaining: 2 });
        const scopedPromise = processor(scopedJob);
        await preFirstEntered;

        workerStore.findOneAndUpdate = jest.fn(async () => {
          throw new Error('MongoNetworkError: heartbeat lost before first scoped send');
        });
        await jest.advanceTimersByTimeAsync(1000);

        releasePreFirst();
        await expect(scopedPromise).rejects.toMatchObject({
          code: 'WORKER_HEARTBEAT_LOST',
          retrySafe: true,
          ambiguous: false,
          requiresSyncBarrier: false,
          sentTaskCount: 0
        });
        expect(mockDevUtils.sendMsg).not.toHaveBeenCalled();
        expect(syncModule.updateSyncStatusBasedOnJobResult).not.toHaveBeenCalled();
        expect(dispatcherModule.error).not.toHaveBeenCalled();
        expect(scopedJob.failed).not.toHaveBeenCalled();
      }
    );

    test(
      'heartbeat fails BETWEEN two sends (multi-task legacy non-scoped & scoped): ' +
      'blocks second send and marks uncertain multi-task result ambiguous with sync barrier',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;

        const { cutoverStore, markerStore, workerStore } = createTransactionalStores({
          cutoverDocs: [makeLegacyBaselineDoc()],
          markerDocs: [makeMarkerDoc()],
          workerDocs: []
        });

        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs,
          workerId: 'worker-between-sends-1'
        });

        await startServer();
        await broker.deviceConnectionOpened('dev-a-machine');
        const processor = queueProcessors['dev-a-machine'];
        const origWorkerFau = workerStore.findOneAndUpdate;

        // 1) Non-scoped 2-task legacy job: fail heartbeat while task 1 is in flight
        let releaseTask1;
        let markTask1Entered;
        const task1Entered = new Promise((resolve) => { markTask1Entered = resolve; });
        mockDevUtils.sendMsg.mockImplementationOnce(() => (inp, cb) => {
          markTask1Entered();
          releaseTask1 = () => cb(null, { message: 'task-1-ok', 'router-cfg-hash': 'h1' });
        });

        syncModule.updateSyncStatusBasedOnJobResult.mockClear();
        dispatcherModule.error.mockClear();

        const multiJob = makeNonScopedJob('multi-nonscoped-1', [
          { entity: 'agent', message: 'step-1' },
          { entity: 'agent', message: 'step-2' }
        ], { remaining: 2 });
        const multiPromise = processor(multiJob);
        await task1Entered;

        workerStore.findOneAndUpdate = jest.fn(async () => {
          throw new Error('MongoNetworkError: heartbeat lost between tasks');
        });
        await jest.advanceTimersByTimeAsync(1000);

        releaseTask1();
        await expect(multiPromise).rejects.toMatchObject({
          code: 'WORKER_HEARTBEAT_LOST',
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false,
          sentTaskCount: 1,
          totalTaskCount: 2
        });
        expect(mockDevUtils.sendMsg).toHaveBeenCalledTimes(1);
        expect(syncModule.updateSyncStatusBasedOnJobResult).toHaveBeenCalledWith(
          '507f1f77bcf86cd799439011',
          expect.anything(),
          'dev-a-machine',
          false
        );
        expect(dispatcherModule.error).toHaveBeenCalledWith(
          'multi-nonscoped-1',
          expect.objectContaining({
            data: expect.objectContaining({
              ambiguous: true,
              requiresSyncBarrier: true,
              sentTaskCount: 1,
              totalTaskCount: 2
            })
          })
        );
        expect(multiJob.failed).toHaveBeenCalled();

        // Recover heartbeat for scoped legacy 2-task test
        workerStore.findOneAndUpdate = origWorkerFau;
        await jest.advanceTimersByTimeAsync(1000);

        // 2) Scoped legacy 2-task job: stale heartbeat between task 1 and task 2
        mockDevUtils.sendMsg.mockClear();
        syncModule.updateSyncStatusBasedOnJobResult.mockClear();
        dispatcherModule.error.mockClear();

        let releaseScopedTask1;
        let markScopedTask1Entered;
        const scopedTask1Entered = new Promise((resolve) => {
          markScopedTask1Entered = resolve;
        });
        mockDevUtils.sendMsg.mockImplementationOnce(() => (inp, cb) => {
          markScopedTask1Entered();
          releaseScopedTask1 = () => cb(null, { message: 'scoped-1-ok', 'router-cfg-hash': 'h2' });
        });

        const scopedMultiJob = makeScopedLegacyJob('multi-scoped-1', [
          { entity: 'tunnel', message: 'step-1' },
          { entity: 'tunnel', message: 'step-2' }
        ], { remaining: 2 });
        const scopedMultiPromise = processor(scopedMultiJob);
        await scopedTask1Entered;

        let releaseHungHb;
        workerStore.findOneAndUpdate = jest.fn(() => new Promise((resolve) => {
          releaseHungHb = () => resolve(null);
        }));
        await jest.advanceTimersByTimeAsync(3100);

        releaseScopedTask1();
        await expect(scopedMultiPromise).rejects.toMatchObject({
          code: 'WORKER_HEARTBEAT_STALE',
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false,
          sentTaskCount: 1,
          totalTaskCount: 2
        });
        expect(mockDevUtils.sendMsg).toHaveBeenCalledTimes(1);
        expect(syncModule.updateSyncStatusBasedOnJobResult).toHaveBeenCalledWith(
          '507f1f77bcf86cd799439011',
          expect.anything(),
          'dev-a-machine',
          false
        );
        expect(scopedMultiJob.failed).toHaveBeenCalled();

        if (releaseHungHb) releaseHungHb();
      }
    );

    test(
      'fenced path (preDispatchFence): blocks before first send (releases claim to queued ' +
      'retry-safe) and blocks between two sends (marks outbox ambiguous with sync barrier)',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;
        mockConfigState.brokerPreDispatchFenceEnabled = true;
        mockConfigState.brokerOutboxRelayEnabled = true;

        const workerId = 'worker-fenced-health-1';
        const { cutoverStore, markerStore, workerStore } = createTransactionalStores({
          cutoverDocs: [makeFencedOnlyBaselineDoc({ expectedNewWorkerIds: [workerId] })],
          markerDocs: [makeMarkerDoc({
            highestMode: 'fenced_only',
            highestEpoch: 2,
            highestRank: 2
          })],
          workerDocs: [makeActiveGuardWorkerDoc(workerId)]
        });

        const recBeforeFirst = makeOutboxRecord({
          opId: 'op-fenced-before-first',
          revision: 1,
          status: 'queued'
        });
        const recBetweenSends = makeOutboxRecord({
          opId: 'op-fenced-between-sends',
          revision: 2,
          entityId: '507f1f77bcf86cd799439033',
          status: 'queued'
        });
        const statefulOutbox = createStatefulOutboxStore([recBeforeFirst, recBetweenSends]);
        const completionHandler = jest.fn(async () => ({ status: 'applied' }));

        let releaseHydrator;
        let markHydratorEntered;
        const hydratorEntered = new Promise((resolve) => { markHydratorEntered = resolve; });
        const hydrator = jest.fn(async (record) => {
          if (record.opId === 'op-fenced-before-first') {
            markHydratorEntered();
            await new Promise((resolve) => { releaseHydrator = resolve; });
          }
          return [
            { entity: 'tunnel', message: 'fenced-task-1' },
            { entity: 'tunnel', message: 'fenced-task-2' }
          ];
        });

        preDispatchFence.configureRuntime({
          outboxStore: statefulOutbox,
          hydrators: { tunnel: hydrator },
          preSendValidators: { tunnel: jest.fn(async () => ({ allowed: true })) },
          completionHandlers: { tunnel: completionHandler }
        });

        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs,
          workerId
        });

        await startServer();
        await broker.deviceConnectionOpened('dev-a-machine');
        const processor = queueProcessors['dev-a-machine'];
        const origWorkerFau = workerStore.findOneAndUpdate;

        // 1) Fenced pre-send BEFORE first task: heartbeat fails while hydrator is awaiting
        mockDevUtils.sendMsg.mockClear();
        const fencedJob1 = makeFencedJob({
          id: 'fenced-job-before-first',
          opId: 'op-fenced-before-first',
          revision: 1
        });
        const fencedPromise1 = processor(fencedJob1);
        await hydratorEntered;

        workerStore.findOneAndUpdate = jest.fn(async () => {
          throw new Error('MongoNetworkError: heartbeat lost during hydration');
        });
        await jest.advanceTimersByTimeAsync(1000);

        releaseHydrator();
        await expect(fencedPromise1).rejects.toMatchObject({
          code: 'WORKER_HEARTBEAT_LOST',
          retrySafe: true,
          ambiguous: false,
          requiresSyncBarrier: false,
          sentTaskCount: 0
        });
        expect(mockDevUtils.sendMsg).not.toHaveBeenCalled();
        expect(completionHandler).not.toHaveBeenCalled();
        expect(statefulOutbox._docs[0]).toMatchObject({
          opId: 'op-fenced-before-first',
          status: 'queued',
          dispatchToken: null,
          dispatchLeaseExpiresAt: null,
          requiresSyncBarrier: false
        });

        // Recover heartbeat for fenced between-sends test
        workerStore.findOneAndUpdate = origWorkerFau;
        await jest.advanceTimersByTimeAsync(1000);

        // 2) Fenced BETWEEN two sends: task 1 sends, heartbeat fails before task 2
        let releaseFencedTask1;
        let markFencedTask1Entered;
        const fencedTask1Entered = new Promise((resolve) => {
          markFencedTask1Entered = resolve;
        });
        mockDevUtils.sendMsg.mockImplementationOnce(() => (inp, cb) => {
          markFencedTask1Entered();
          releaseFencedTask1 = () => cb(null, { message: 'fenced-1-ok', 'router-cfg-hash': 'h3' });
        });

        const fencedJob2 = makeFencedJob({
          id: 'fenced-job-between-sends',
          opId: 'op-fenced-between-sends',
          revision: 2,
          entityId: '507f1f77bcf86cd799439033'
        });
        const fencedPromise2 = processor(fencedJob2);
        await fencedTask1Entered;

        workerStore.findOneAndUpdate = jest.fn(async () => {
          throw new Error('MongoNetworkError: heartbeat lost between fenced sends');
        });
        await jest.advanceTimersByTimeAsync(1000);

        releaseFencedTask1();
        await expect(fencedPromise2).rejects.toMatchObject({
          code: 'WORKER_HEARTBEAT_LOST',
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false,
          sentTaskCount: 1,
          totalTaskCount: 2
        });
        expect(mockDevUtils.sendMsg).toHaveBeenCalledTimes(1);
        expect(statefulOutbox._docs[1]).toMatchObject({
          opId: 'op-fenced-between-sends',
          status: 'ambiguous',
          requiresSyncBarrier: true,
          completedTaskCount: 1,
          totalTaskCount: 2,
          dispatchToken: null,
          dispatchLeaseExpiresAt: null
        });
        expect(completionHandler).toHaveBeenCalledWith(expect.objectContaining({
          outcome: 'ambiguous',
          requiresSyncBarrier: true
        }));
      }
    );

    test(
      'relay enqueue blocked on stale/lost heartbeat (before cycle AND mid-cycle before ' +
      'enqueueFromOutbox) and recovers cleanly after valid heartbeat',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;
        mockConfigState.brokerPreDispatchFenceEnabled = true;
        mockConfigState.brokerOutboxRelayEnabled = true;
        mockConfigState.brokerOutboxRelayIntervalMs = 60000;
        mockConfigState.brokerWorkerHeartbeatIntervalMs = 1000;
        mockConfigState.brokerWorkerHeartbeatTimeoutMs = 2500;

        const { cutoverStore, markerStore, workerStore } = createTransactionalStores({
          cutoverDocs: [makeLegacyBaselineDoc()],
          markerDocs: [makeMarkerDoc()],
          workerDocs: []
        });

        const pendingRec = makeOutboxRecord({
          opId: 'op-relay-health-1',
          revision: 1,
          status: 'pending_enqueue'
        });
        const statefulOutbox = createStatefulOutboxStore([pendingRec]);
        preDispatchFence.configureRuntime({ outboxStore: statefulOutbox });

        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs,
          workerId: 'worker-relay-health-1'
        });

        const server = await startServer();
        const origWorkerFau = workerStore.findOneAndUpdate;

        // 1) Stale heartbeat blocks relay cycle BEFORE any enqueue
        let releaseHungHb;
        workerStore.findOneAndUpdate = jest.fn(() => new Promise((resolve) => {
          releaseHungHb = () => resolve(null);
        }));
        await jest.advanceTimersByTimeAsync(2600);

        mockDeviceQueues.addJob.mockClear();
        await expect(server.outboxRelayWorker.runOnce())
          .rejects.toMatchObject({ code: 'WORKER_HEARTBEAT_STALE' });
        expect(mockDeviceQueues.addJob).not.toHaveBeenCalled();
        expect(statefulOutbox._docs[0]).toMatchObject({
          opId: 'op-relay-health-1',
          status: 'pending_enqueue',
          enqueueAttempts: 0,
          relayToken: null,
          nextEnqueueAt: null
        });

        // Recover with valid DB heartbeat
        if (releaseHungHb) releaseHungHb();
        if (server.workerCapabilityLifecycle.inFlightHeartbeat) {
          await server.workerCapabilityLifecycle.inFlightHeartbeat;
        }
        workerStore.findOneAndUpdate = origWorkerFau;
        await jest.advanceTimersByTimeAsync(1000);

        // 2) Mid-cycle heartbeat loss AFTER candidate claimed and right before enqueueFromOutbox
        const origOutboxFindOne = statefulOutbox.findOne;
        let pauseEnqueueLookup = true;
        let releaseEnqueueLookup;
        let markEnqueueLookupEntered;
        const enqueueLookupEntered = new Promise((resolve) => {
          markEnqueueLookupEntered = resolve;
        });
        statefulOutbox.findOne = jest.fn(async (filter) => {
          // enqueueFromOutbox looks up { opId, machineId } after relay claimed relayToken
          if (
            pauseEnqueueLookup &&
            filter &&
            filter.opId === 'op-relay-health-1' &&
            filter.machineId === 'dev-a-machine' &&
            !filter.revision
          ) {
            pauseEnqueueLookup = false;
            markEnqueueLookupEntered();
            await new Promise((resolve) => { releaseEnqueueLookup = resolve; });
          }
          return origOutboxFindOne(filter);
        });

        const midCyclePromise = server.outboxRelayWorker.runOnce();
        await enqueueLookupEntered;

        workerStore.findOneAndUpdate = jest.fn(async () => {
          throw new Error('MongoNetworkError: heartbeat lost mid-relay');
        });
        await jest.advanceTimersByTimeAsync(1000);

        releaseEnqueueLookup();
        await expect(midCyclePromise).rejects.toMatchObject({ code: 'WORKER_HEARTBEAT_LOST' });
        expect(mockDeviceQueues.addJob).not.toHaveBeenCalled();
        expect(statefulOutbox._docs[0]).toMatchObject({
          opId: 'op-relay-health-1',
          status: 'pending_enqueue',
          enqueueAttempts: 0,
          relayToken: null,
          relayLeaseExpiresAt: null,
          nextEnqueueAt: null
        });

        // 3) Recovery after valid heartbeat: relay resumes and enqueues the preserved intent!
        statefulOutbox.findOne = origOutboxFindOne;
        workerStore.findOneAndUpdate = origWorkerFau;
        await jest.advanceTimersByTimeAsync(1000);

        const recoveredCycle = await server.outboxRelayWorker.runOnce();
        expect(recoveredCycle.relay.enqueued).toBe(1);
        expect(mockDeviceQueues.addJob).toHaveBeenCalledTimes(1);
        expect(statefulOutbox._docs[0]).toMatchObject({
          opId: 'op-relay-health-1',
          status: 'queued',
          kueJobId: 'job-1',
          enqueueAttempts: 1
        });
      }
    );

    test(
      'recovery after valid heartbeat allows retry of previously pre-send-blocked fenced and ' +
      'legacy jobs',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;
        mockConfigState.brokerPreDispatchFenceEnabled = true;
        mockConfigState.brokerOutboxRelayEnabled = true;

        const workerId = 'worker-recovery-retry-1';
        const { cutoverStore, markerStore, workerStore } = createTransactionalStores({
          cutoverDocs: [makeFencedOnlyBaselineDoc({ expectedNewWorkerIds: [workerId] })],
          markerDocs: [makeMarkerDoc({
            highestMode: 'fenced_only',
            highestEpoch: 2,
            highestRank: 2
          })],
          workerDocs: [makeActiveGuardWorkerDoc(workerId)]
        });

        const fencedRec = makeOutboxRecord({
          opId: 'op-recover-retry-1',
          revision: 1,
          status: 'queued'
        });
        const statefulOutbox = createStatefulOutboxStore([fencedRec]);
        const completionHandler = jest.fn(async () => ({ status: 'applied' }));
        let shouldPauseHydrator = true;
        let releaseHydrator;
        let markHydratorEntered;
        const hydratorEntered = new Promise((resolve) => { markHydratorEntered = resolve; });

        preDispatchFence.configureRuntime({
          outboxStore: statefulOutbox,
          hydrators: {
            tunnel: jest.fn(async () => {
              if (shouldPauseHydrator) {
                shouldPauseHydrator = false;
                markHydratorEntered();
                await new Promise((resolve) => { releaseHydrator = resolve; });
              }
              return [{ entity: 'tunnel', message: 'recover-task-1' }];
            })
          },
          preSendValidators: { tunnel: jest.fn(async () => ({ allowed: true })) },
          completionHandlers: { tunnel: completionHandler }
        });

        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs,
          workerId
        });

        await startServer();
        await broker.deviceConnectionOpened('dev-a-machine');
        const processor = queueProcessors['dev-a-machine'];
        const origWorkerFau = workerStore.findOneAndUpdate;

        const fencedJob = makeFencedJob({
          id: 'fenced-recover-1',
          opId: 'op-recover-retry-1',
          revision: 1
        });
        const firstAttempt = processor(fencedJob);
        await hydratorEntered;

        workerStore.findOneAndUpdate = jest.fn(async () => {
          throw new Error('MongoNetworkError: temporary outage');
        });
        await jest.advanceTimersByTimeAsync(1000);

        releaseHydrator();
        await expect(firstAttempt).rejects.toMatchObject({
          code: 'WORKER_HEARTBEAT_LOST',
          retrySafe: true
        });
        expect(mockDevUtils.sendMsg).not.toHaveBeenCalled();
        expect(statefulOutbox._docs[0].status).toBe('queued');

        // Restore DB and let next heartbeat succeed
        workerStore.findOneAndUpdate = origWorkerFau;
        await jest.advanceTimersByTimeAsync(1000);

        // Retry same fenced job -> succeeds cleanly!
        await expect(processor(fencedJob)).resolves.toBe(true);
        expect(mockDevUtils.sendMsg).toHaveBeenCalledTimes(1);
        expect(statefulOutbox._docs[0].status).toBe('completed');
        expect(completionHandler).toHaveBeenCalledWith(expect.objectContaining({
          outcome: 'completed'
        }));

        // And non-scoped legacy job also succeeds cleanly after recovery
        await expect(processor(makeNonScopedJob('legacy-after-recover-1'))).resolves.toBe(true);
        expect(mockDevUtils.sendMsg).toHaveBeenCalledTimes(2);
      }
    );

    test(
      'shutdown timeout blocks any late pre-send (marking multi-task ambiguous with sync ' +
      'barrier) AND blocks any late relay enqueue without marking capability stopped',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = true;
        mockConfigState.brokerPreDispatchFenceEnabled = true;
        mockConfigState.brokerOutboxRelayEnabled = true;
        mockConfigState.brokerOutboxRelayIntervalMs = 5000;

        const { cutoverStore, markerStore, workerStore } = createTransactionalStores({
          cutoverDocs: [makeLegacyBaselineDoc()],
          markerDocs: [makeMarkerDoc()],
          workerDocs: []
        });

        const pendingRec = makeOutboxRecord({
          opId: 'op-shutdown-timeout-1',
          revision: 1,
          status: 'pending_enqueue'
        });
        const statefulOutbox = createStatefulOutboxStore([pendingRec]);
        preDispatchFence.configureRuntime({ outboxStore: statefulOutbox });

        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs,
          workerId: 'worker-shutdown-gate-1'
        });

        const server = await startServer();
        await broker.deviceConnectionOpened('dev-a-machine');
        const processor = queueProcessors['dev-a-machine'];

        // Start a 2-task job whose task 1 hangs past shutdown drain timeout
        let releaseTask1;
        let markTask1Entered;
        const task1Entered = new Promise((resolve) => { markTask1Entered = resolve; });
        mockDevUtils.sendMsg.mockImplementationOnce(() => (inp, cb) => {
          markTask1Entered();
          releaseTask1 = () => cb(null, { message: 'task-1-late-ok', 'router-cfg-hash': 'h4' });
        });

        const multiJob = makeNonScopedJob('hung-multi-shutdown-1', [
          { entity: 'agent', message: 'step-1' },
          { entity: 'agent', message: 'step-2' }
        ], { remaining: 2 });
        const multiPromise = processor(multiJob);
        await task1Entered;

        // Also start a relay cycle hung right before enqueueFromOutbox lookup
        const origOutboxFindOne = statefulOutbox.findOne;
        let releaseRelayLookup;
        let markRelayLookupEntered;
        const relayLookupEntered = new Promise((resolve) => { markRelayLookupEntered = resolve; });
        statefulOutbox.findOne = jest.fn(async (filter) => {
          if (
            filter &&
            filter.opId === 'op-shutdown-timeout-1' &&
            filter.machineId === 'dev-a-machine' &&
            !filter.revision
          ) {
            markRelayLookupEntered();
            await new Promise((resolve) => { releaseRelayLookup = resolve; });
          }
          return origOutboxFindOne(filter);
        });
        const relayCyclePromise = server.outboxRelayWorker.runOnce();
        await relayLookupEntered;

        // Trigger shutdown with short drain timeout -> BOTH relay and broker queue time out!
        const closePromise = server.close({ drainTimeoutMs: 250 });
        await jest.advanceTimersByTimeAsync(250);
        await jest.advanceTimersByTimeAsync(10);
        const closeRes = await closePromise;

        expect(closeRes.relayStopResult).toMatchObject({ drained: false, timedOut: true });
        expect(closeRes.capabilityStopResult).toMatchObject({
          transitionedToStopped: false,
          status: 'active_unknown',
          requiresOperatorReview: true
        });
        expect(workerStore._docs[0].status).toBe('active');

        // Now release late task 1 -> task 2 MUST be blocked (no new send) and marked ambiguous!
        syncModule.updateSyncStatusBasedOnJobResult.mockClear();
        dispatcherModule.error.mockClear();
        releaseTask1();
        await expect(multiPromise).rejects.toMatchObject({
          code: 'WORKER_STOP_REQUIRES_OPERATOR_REVIEW',
          ambiguous: true,
          requiresSyncBarrier: true,
          retrySafe: false,
          sentTaskCount: 1,
          totalTaskCount: 2
        });
        expect(mockDevUtils.sendMsg).toHaveBeenCalledTimes(1);
        expect(syncModule.updateSyncStatusBasedOnJobResult).toHaveBeenCalledWith(
          '507f1f77bcf86cd799439011',
          expect.anything(),
          'dev-a-machine',
          false
        );

        // Release late relay lookup -> enqueue MUST be blocked (zero addJob calls)!
        mockDeviceQueues.addJob.mockClear();
        releaseRelayLookup();
        await expect(relayCyclePromise).rejects.toMatchObject({
          code: 'WORKER_STOP_REQUIRES_OPERATOR_REVIEW'
        });
        expect(mockDeviceQueues.addJob).not.toHaveBeenCalled();
        expect(statefulOutbox._docs[0]).toMatchObject({
          opId: 'op-shutdown-timeout-1',
          status: 'pending_enqueue',
          enqueueAttempts: 0,
          relayToken: null
        });
      }
    );

    test(
      'preserves flag-OFF legacy multi-task behavior with zero capability or health-gate ' +
      'interference',
      async () => {
        mockConfigState.brokerCutoverGuardEnabled = false;
        mockConfigState.brokerPreDispatchFenceEnabled = false;
        mockConfigState.brokerOutboxRelayEnabled = false;

        const { cutoverStore, markerStore, workerStore } = createTransactionalStores({
          cutoverDocs: [makeLegacyBaselineDoc()],
          markerDocs: [makeMarkerDoc()],
          workerDocs: []
        });

        cutoverGuard.configureRuntime({
          cutoverStore,
          markerStore,
          workerStore,
          configs: mockConfigs,
          workerId: 'worker-flag-off-1'
        });

        await startServer();
        await broker.deviceConnectionOpened('dev-a-machine');
        const processor = queueProcessors['dev-a-machine'];

        mockDevUtils.sendMsg.mockClear();
        const multiJob = makeNonScopedJob('flag-off-multi-1', [
          { entity: 'agent', message: 'step-1' },
          { entity: 'agent', message: 'step-2' }
        ]);
        await expect(processor(multiJob)).resolves.toBe(true);
        expect(mockDevUtils.sendMsg).toHaveBeenCalledTimes(2);
        expect(workerStore._docs).toHaveLength(0);
      }
    );
  });
});
