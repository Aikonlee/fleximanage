/** @jest-environment node */
'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');

const ISOLATED_TEST_MONGO_URL = 'mongodb://127.0.0.1:27999/flexiwan_test_isolated';

const mockConfigState = {
  restServerUrl: ['https://localhost:3443'],
  mongoUrl: ISOLATED_TEST_MONGO_URL,
  redisUrl: 'redis://127.0.0.1:16379',
  kuePrefix: 'testq',
  environment: 'test',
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
  logFilePath: path.join(os.tmpdir(), 'fleximanage-outbox-relay-lifecycle-test.log'),
  httpsCertKey: 'cert.key',
  httpsCert: 'cert.pem',
  listenHost: '127.0.0.1',
  brokerPreDispatchFenceEnabled: false,
  brokerOutboxRelayEnabled: false,
  brokerCutoverGuardEnabled: false,
  brokerOutboxRelayIntervalMs: 500,
  brokerOutboxRelayLeaseMs: 30000,
  brokerOutboxRelayBatchSize: 50,
  brokerWorkerHeartbeatIntervalMs: 10000,
  brokerWorkerHeartbeatTimeoutMs: 30000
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
  getDeviceInfo: jest.fn()
};

const mockDeviceQueues = {
  startQueue: jest.fn(async () => {}),
  pauseQueue: jest.fn(async () => {}),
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

const mockDefaultOutboxModel = {
  find: jest.fn(() => {
    throw new Error('Default DeviceDispatchOutbox model must not be queried in offline tests');
  }),
  findOne: jest.fn(() => {
    throw new Error('Default DeviceDispatchOutbox model must not be queried in offline tests');
  }),
  create: jest.fn(() => {
    throw new Error('Default DeviceDispatchOutbox model must not be written in offline tests');
  }),
  updateOne: jest.fn(() => {
    throw new Error('Default DeviceDispatchOutbox model must not be written in offline tests');
  }),
  updateMany: jest.fn(() => {
    throw new Error('Default DeviceDispatchOutbox model must not be written in offline tests');
  }),
  findOneAndUpdate: jest.fn(() => {
    throw new Error('Default DeviceDispatchOutbox model must not be written in offline tests');
  })
};

jest.mock('../mongoConns', () => {
  throw new Error('Real mongoConns must never be loaded in offline ExpressServer lifecycle tests');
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
jest.mock('../deviceLogic/sync', () => ({
  updateSyncStatus: jest.fn(async () => {}),
  updateSyncStatusBasedOnJobResult: jest.fn(async () => {})
}));
jest.mock('../deviceLogic/dispatcher', () => ({
  complete: jest.fn(async () => {}),
  error: jest.fn(async () => {})
}));
jest.mock('../models/deviceDispatchOutbox', () => mockDefaultOutboxModel);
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
const { OutboxRelayWorker } = require('../broker/outboxRelay');
const realOutboxRelayWorkerStart = OutboxRelayWorker.prototype.start;
const ExpressServer = require('../expressserver');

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

function createMockSharedDb () {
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
              if (idx !== -1) op.docs[idx] = op.after;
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

let sharedTestDb = createMockSharedDb();

function makeMockStoreQuery (executor) {
  let promise = null;
  const run = () => {
    if (!promise) promise = Promise.resolve().then(executor);
    return promise;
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

function matchesMockFilter (doc, filter = {}) {
  for (const [k, cond] of Object.entries(filter)) {
    if (k === '$or' && Array.isArray(cond)) {
      if (!cond.some((sub) => matchesMockFilter(doc, sub))) return false;
      continue;
    }
    const actual = doc[k];
    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
      if ('$exists' in cond) {
        const exists = Object.prototype.hasOwnProperty.call(doc, k) && actual !== undefined;
        if (Boolean(cond.$exists) !== exists) return false;
      }
      if ('$ne' in cond && actual === cond.$ne) return false;
      if ('$lte' in cond && !(typeof actual === 'number' && actual <= cond.$lte)) return false;
    } else if (actual !== cond) {
      return false;
    }
  }
  return true;
}

function applyMockUpdate (target, update = {}) {
  if (update.$set) Object.assign(target, update.$set);
  if (update.$inc) {
    for (const [k, delta] of Object.entries(update.$inc)) {
      target[k] = (typeof target[k] === 'number' ? target[k] : 0) + delta;
    }
  }
  return target;
}

function createInMemoryCutoverStore (initialDocs = []) {
  const docs = initialDocs.map((d, idx) => ({ _id: d._id || `cutover-${idx}`, ...d }));
  return {
    db: sharedTestDb,
    _docs: docs,
    findOne: jest.fn((filter = {}) => makeMockStoreQuery(() => {
      const found = docs.find((d) => matchesMockFilter(d, filter));
      return found ? JSON.parse(JSON.stringify(found)) : null;
    })),
    create: jest.fn(async (doc) => {
      const stored = JSON.parse(JSON.stringify(doc));
      docs.push(stored);
      return JSON.parse(JSON.stringify(stored));
    }),
    updateOne: jest.fn(async () => ({ modifiedCount: 0 })),
    findOneAndUpdate: jest.fn(async (filter, update, options = {}) => {
      const session = options && options.session ? options.session : null;
      const idx = docs.findIndex((d) => matchesMockFilter(d, filter));
      if (idx === -1) return null;
      const clone = JSON.parse(JSON.stringify(docs[idx]));
      applyMockUpdate(clone, update);
      if (session && session.inTransaction()) {
        session._staged.push({ type: 'update', docs, docId: docs[idx]._id, after: clone });
      } else {
        docs[idx] = clone;
      }
      return JSON.parse(JSON.stringify(clone));
    })
  };
}

function createInMemoryMarkerStore (initialDocs = []) {
  const docs = initialDocs.map((d, idx) => ({ _id: d._id || `marker-${idx}`, ...d }));
  return {
    db: sharedTestDb,
    _docs: docs,
    findOne: jest.fn((filter = {}) => makeMockStoreQuery(() => {
      const found = docs.find((d) => matchesMockFilter(d, filter));
      return found ? JSON.parse(JSON.stringify(found)) : null;
    })),
    create: jest.fn(async (doc) => {
      const stored = JSON.parse(JSON.stringify(doc));
      docs.push(stored);
      return JSON.parse(JSON.stringify(stored));
    }),
    updateOne: jest.fn(async () => ({ modifiedCount: 0 })),
    findOneAndUpdate: jest.fn(async () => null)
  };
}

function createInMemoryWorkerStore (initialDocs = []) {
  const docs = initialDocs.map((d, idx) => ({ _id: d._id || `worker-${idx}`, ...d }));
  return {
    db: sharedTestDb,
    _docs: docs,
    find: jest.fn((filter = {}) => makeMockStoreQuery(() =>
      docs.filter((d) => matchesMockFilter(d, filter)).map((d) => ({ ...d }))
    )),
    create: jest.fn(async (doc) => doc),
    updateOne: jest.fn(async () => ({ modifiedCount: 0 })),
    findOneAndUpdate: jest.fn(async (filter, update, options = {}) => {
      const session = options && options.session ? options.session : null;
      const idx = docs.findIndex((d) => matchesMockFilter(d, filter));
      if (idx === -1) {
        if (!options.upsert) return null;
        const created = {
          _id: `worker-${docs.length + 1}`,
          ...(filter.workerId ? { workerId: filter.workerId } : {}),
          ...(update.$setOnInsert || {})
        };
        applyMockUpdate(created, update);
        if (session && session.inTransaction()) {
          session._staged.push({ type: 'insert', docs, doc: created });
        } else {
          docs.push(created);
        }
        return JSON.parse(JSON.stringify(created));
      }
      const clone = JSON.parse(JSON.stringify(docs[idx]));
      applyMockUpdate(clone, update);
      if (session && session.inTransaction()) {
        session._staged.push({ type: 'update', docs, docId: docs[idx]._id, after: clone });
      } else {
        docs[idx] = clone;
      }
      return JSON.parse(JSON.stringify(clone));
    })
  };
}

function makeLegacyBaselineDoc () {
  return {
    scope: 'tunnelEndpointReprovision',
    mode: 'legacy',
    epoch: 0,
    minGuardVersion: 1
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

function makeFencedOnlyDoc ({
  expectedNewWorkerIds = ['worker-new-1', 'worker-new-2'],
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
      attestationTicket: 'CHG-500',
      notes: 'verified',
      expectedNewWorkerIds,
      expectedOldWorkerIds,
      oldWorkerEvidence: expectedOldWorkerIds.map((workerId) => ({
        workerId,
        verifiedRetired: true,
        verificationMethod: 'systemd-stop-and-host-ps-audit',
        evidenceRef: `CHG-500:${workerId}:ps-empty`,
        verifiedAt: now
      })),
      operatorEvidenceUnverifiableByDb: true
    }
  };
}

function expectZeroMongoWrites ({ outboxStore, cutoverStore, markerStore, workerStore }) {
  expect(outboxStore.create).not.toHaveBeenCalled();
  expect(outboxStore.updateOne).not.toHaveBeenCalled();
  expect(outboxStore.updateMany).not.toHaveBeenCalled();
  expect(outboxStore.findOneAndUpdate).not.toHaveBeenCalled();
  if (cutoverStore) {
    if (cutoverStore.create) expect(cutoverStore.create).not.toHaveBeenCalled();
    if (cutoverStore.updateOne) expect(cutoverStore.updateOne).not.toHaveBeenCalled();
    if (cutoverStore.findOneAndUpdate) expect(cutoverStore.findOneAndUpdate).not.toHaveBeenCalled();
  }
  if (markerStore) {
    if (markerStore.create) expect(markerStore.create).not.toHaveBeenCalled();
    if (markerStore.updateOne) expect(markerStore.updateOne).not.toHaveBeenCalled();
    if (markerStore.findOneAndUpdate) expect(markerStore.findOneAndUpdate).not.toHaveBeenCalled();
  }
  if (workerStore) {
    if (workerStore.create) expect(workerStore.create).not.toHaveBeenCalled();
    if (workerStore.updateOne) expect(workerStore.updateOne).not.toHaveBeenCalled();
    if (workerStore.findOneAndUpdate) expect(workerStore.findOneAndUpdate).not.toHaveBeenCalled();
  }
}

describe('Phase 4 ExpressServer OutboxRelayWorker lifecycle wiring', () => {
  let tmpDir;
  let openApiPath;
  let httpCreateSpy;
  let httpsCreateSpy;
  let readFileSyncSpy;
  let setIntervalSpy;
  let clearIntervalSpy;
  let workerStartSpy;
  let workerStopSpy;
  let workerRunOnceSpy;
  let fakeHttpServer;
  let fakeHttpsServer;
  let outboxStore;
  let activeServers;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleximanage-outbox-relay-lifecycle-'));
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
    mockConnections.registerConnectCallback.mockReset();
    mockConnections.registerCloseCallback.mockReset();
    activeServers = [];

    mockConfigState.mongoUrl = ISOLATED_TEST_MONGO_URL;
    mockConfigState.brokerPreDispatchFenceEnabled = false;
    mockConfigState.brokerOutboxRelayEnabled = false;
    mockConfigState.brokerCutoverGuardEnabled = false;
    mockConfigState.brokerOutboxRelayIntervalMs = 500;
    mockConfigState.brokerOutboxRelayLeaseMs = 30000;
    mockConfigState.brokerOutboxRelayBatchSize = 50;
    mockConfigState.brokerWorkerHeartbeatIntervalMs = 10000;
    mockConfigState.brokerWorkerHeartbeatTimeoutMs = 30000;
    sharedTestDb = createMockSharedDb();

    cutoverGuard.resetRuntime();
    preDispatchFence.resetRuntime();
    outboxStore = createInMemoryOutboxStore();
    preDispatchFence.configureRuntime({ outboxStore });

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

    setIntervalSpy = jest.spyOn(global, 'setInterval');
    clearIntervalSpy = jest.spyOn(global, 'clearInterval');
    workerStartSpy = jest.spyOn(OutboxRelayWorker.prototype, 'start');
    workerStopSpy = jest.spyOn(OutboxRelayWorker.prototype, 'stop');
    workerRunOnceSpy = jest.spyOn(OutboxRelayWorker.prototype, 'runOnce');
  });

  afterEach(async () => {
    for (const srv of activeServers) {
      try {
        await srv.close();
      } catch (_err) {}
    }
    activeServers = [];
    workerRunOnceSpy.mockRestore();
    workerStopSpy.mockRestore();
    workerStartSpy.mockRestore();
    clearIntervalSpy.mockRestore();
    setIntervalSpy.mockRestore();
    httpCreateSpy.mockRestore();
    httpsCreateSpy.mockRestore();
    readFileSyncSpy.mockRestore();
    preDispatchFence.resetRuntime();
    cutoverGuard.resetRuntime();
    jest.useRealTimers();
  });

  async function startServer () {
    const server = new ExpressServer(3000, 3443, openApiPath);
    activeServers.push(server);
    await server.startupPromise;
    return server;
  }

  test(
    'default flags OFF: valid initialized baseline starts zero relay workers, zero timers, ' +
    'and zero Mongo writes',
    async () => {
      const cutoverStore = createInMemoryCutoverStore([makeLegacyBaselineDoc()]);
      const markerStore = createInMemoryMarkerStore([makeMarkerDoc()]);
      const workerStore = createInMemoryWorkerStore([]);

      cutoverGuard.configureRuntime({
        cutoverStore,
        markerStore,
        workerStore,
        configs: mockConfigs
      });

      const server = await startServer();

      expect(server.outboxRelayWorker).toBeNull();
      expect(workerStartSpy).not.toHaveBeenCalled();
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);

      await jest.advanceTimersByTimeAsync(5000);
      expect(workerRunOnceSpy).not.toHaveBeenCalled();
      expect(outboxStore.find).not.toHaveBeenCalled();
      expect(outboxStore.findOne).not.toHaveBeenCalled();
      expectZeroMongoWrites({ outboxStore, cutoverStore, markerStore, workerStore });
    });

  test.each([
    [
      'brokerCutoverGuardEnabled OFF with relay+fence ON',
      {
        brokerCutoverGuardEnabled: false,
        brokerOutboxRelayEnabled: true,
        brokerPreDispatchFenceEnabled: true
      }
    ],
    [
      'brokerOutboxRelayEnabled OFF with guard+fence ON',
      {
        brokerCutoverGuardEnabled: true,
        brokerOutboxRelayEnabled: false,
        brokerPreDispatchFenceEnabled: true
      }
    ],
    [
      'brokerPreDispatchFenceEnabled OFF with guard+relay ON',
      {
        brokerCutoverGuardEnabled: true,
        brokerOutboxRelayEnabled: true,
        brokerPreDispatchFenceEnabled: false
      }
    ]
  ])(
    'partial flag gating (%s): starts zero relay workers and performs zero outbox reads/writes',
    async (_label, flags) => {
      Object.assign(mockConfigState, flags);

      const cutoverStore = createInMemoryCutoverStore([makeLegacyBaselineDoc()]);
      const markerStore = createInMemoryMarkerStore([makeMarkerDoc()]);
      const workerStore = createInMemoryWorkerStore([]);

      cutoverGuard.configureRuntime({
        cutoverStore,
        markerStore,
        workerStore,
        configs: mockConfigs
      });

      const server = await startServer();

      expect(server.outboxRelayWorker).toBeNull();
      expect(workerStartSpy).not.toHaveBeenCalled();

      if (flags.brokerCutoverGuardEnabled) {
        // Cutover guard ON registers worker capability & starts heartbeat timer,
        // while OutboxRelayWorker remains strictly OFF with zero outbox reads/writes.
        expect(server.workerCapabilityLifecycle).toBeTruthy();
        expect(jest.getTimerCount()).toBe(1);
        await jest.advanceTimersByTimeAsync(5000);
        expect(outboxStore.find).not.toHaveBeenCalled();
        expect(outboxStore.create).not.toHaveBeenCalled();
        expect(outboxStore.updateOne).not.toHaveBeenCalled();
        expect(outboxStore.updateMany).not.toHaveBeenCalled();
        expect(outboxStore.findOneAndUpdate).not.toHaveBeenCalled();
      } else {
        expect(server.workerCapabilityLifecycle).toBeNull();
        expect(setIntervalSpy).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(0);
        await jest.advanceTimersByTimeAsync(5000);
        expect(outboxStore.find).not.toHaveBeenCalled();
        expectZeroMongoWrites({ outboxStore, cutoverStore, markerStore, workerStore });
      }
    });

  test(
    'flags ON with valid initialized baseline starts OutboxRelayWorker once strictly AFTER ' +
    'compatibility check and BEFORE broker device queue admission',
    async () => {
      mockConfigState.brokerCutoverGuardEnabled = true;
      mockConfigState.brokerOutboxRelayEnabled = true;
      mockConfigState.brokerPreDispatchFenceEnabled = true;

      const eventOrder = [];
      const cutoverStore = createInMemoryCutoverStore([makeLegacyBaselineDoc()]);
      const origCutoverFindOne = cutoverStore.findOne;
      cutoverStore.findOne = jest.fn(async (...args) => {
        eventOrder.push('cutoverStore.findOne');
        return origCutoverFindOne(...args);
      });

      const markerStore = createInMemoryMarkerStore([makeMarkerDoc()]);
      const origMarkerFindOne = markerStore.findOne;
      markerStore.findOne = jest.fn(async (...args) => {
        eventOrder.push('markerStore.findOne');
        return origMarkerFindOne(...args);
      });

      const workerStore = createInMemoryWorkerStore([]);

      workerStartSpy.mockImplementation(function (...args) {
        eventOrder.push('outboxRelayWorker.start');
        return realOutboxRelayWorkerStart.apply(this, args);
      });

      mockConnections.registerConnectCallback.mockImplementation((name) => {
        if (name === 'broker') {
          eventOrder.push('connections.registerConnectCallback:broker');
        }
      });
      fakeHttpServer.listen.mockImplementation(() => {
        eventOrder.push('http.listen');
      });

      cutoverGuard.configureRuntime({
        cutoverStore,
        markerStore,
        workerStore,
        configs: mockConfigs
      });

      const server = await startServer();

      expect(server.outboxRelayWorker).toBeInstanceOf(OutboxRelayWorker);
      expect(server.workerCapabilityLifecycle).toBeTruthy();
      expect(workerStartSpy).toHaveBeenCalledTimes(1);
      // 1 worker capability heartbeat interval + 1 outbox relay interval
      expect(setIntervalSpy).toHaveBeenCalledTimes(2);
      expect(jest.getTimerCount()).toBe(2);
      expect(mockConnections.registerConnectCallback).toHaveBeenCalledWith(
        'broker',
        expect.any(Function)
      );

      const cutoverIdx = eventOrder.indexOf('cutoverStore.findOne');
      const markerIdx = eventOrder.indexOf('markerStore.findOne');
      const relayIdx = eventOrder.indexOf('outboxRelayWorker.start');
      const brokerAdmissionIdx = eventOrder.indexOf('connections.registerConnectCallback:broker');
      const listenIdx = eventOrder.indexOf('http.listen');

      expect(cutoverIdx).toBeGreaterThanOrEqual(0);
      expect(markerIdx).toBeGreaterThanOrEqual(0);
      expect(relayIdx).toBeGreaterThan(cutoverIdx);
      expect(relayIdx).toBeGreaterThan(markerIdx);
      expect(brokerAdmissionIdx).toBeGreaterThan(relayIdx);
      expect(listenIdx).toBeGreaterThan(brokerAdmissionIdx);

      // One timer tick runs exactly one relay cycle using the configured offline outboxStore
      await jest.advanceTimersByTimeAsync(500);
      expect(workerRunOnceSpy).toHaveBeenCalledTimes(1);
    });

  test(
    'startup incompatibility (missing expected worker in fenced_only) starts NO relay, ' +
    'NO broker admission, and NO timer',
    async () => {
      mockConfigState.brokerCutoverGuardEnabled = true;
      mockConfigState.brokerOutboxRelayEnabled = true;
      mockConfigState.brokerPreDispatchFenceEnabled = true;

      const cutoverStore = createInMemoryCutoverStore([makeFencedOnlyDoc()]);
      const markerStore = createInMemoryMarkerStore([
        makeMarkerDoc({ highestMode: 'fenced_only', highestEpoch: 2, highestRank: 2 })
      ]);
      const workerStore = createInMemoryWorkerStore([]);

      cutoverGuard.configureRuntime({
        cutoverStore,
        markerStore,
        workerStore,
        configs: mockConfigs
      });

      const server = new ExpressServer(3000, 3443, openApiPath);
      activeServers.push(server);

      await expect(server.startupPromise).rejects.toThrow(/worker|missing/i);

      expect(server.outboxRelayWorker).toBeNull();
      expect(workerStartSpy).not.toHaveBeenCalled();
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
      expect(mockConnections.registerConnectCallback).not.toHaveBeenCalled();
      expect(mockRoleSelector.initializeSelector).not.toHaveBeenCalled();
      expect(fakeHttpServer.listen).not.toHaveBeenCalled();
      expect(fakeHttpsServer.listen).not.toHaveBeenCalled();
      for (const [, task] of Object.entries(mockPeriodicTasks)) {
        expect(task.start).not.toHaveBeenCalled();
      }
      expectZeroMongoWrites({ outboxStore, cutoverStore, markerStore, workerStore });
    });

  test('startup DB failure starts NO relay, NO broker admission, and NO timer', async () => {
    mockConfigState.brokerCutoverGuardEnabled = true;
    mockConfigState.brokerOutboxRelayEnabled = true;
    mockConfigState.brokerPreDispatchFenceEnabled = true;

    const failingCutoverStore = {
      findOne: jest.fn(async () => {
        throw new Error('MongoNetworkError: primary unreachable');
      })
    };
    const markerStore = createInMemoryMarkerStore([]);
    const workerStore = createInMemoryWorkerStore([]);

    cutoverGuard.configureRuntime({
      cutoverStore: failingCutoverStore,
      markerStore,
      workerStore,
      configs: mockConfigs
    });

    const server = new ExpressServer(3000, 3443, openApiPath);
    activeServers.push(server);

    await expect(server.startupPromise)
      .rejects.toThrow(/Failed to read durable cutover state|Mongo/i);

    expect(server.outboxRelayWorker).toBeNull();
    expect(workerStartSpy).not.toHaveBeenCalled();
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
    expect(mockConnections.registerConnectCallback).not.toHaveBeenCalled();
    expect(mockRoleSelector.initializeSelector).not.toHaveBeenCalled();
    expect(fakeHttpServer.listen).not.toHaveBeenCalled();
    expect(fakeHttpsServer.listen).not.toHaveBeenCalled();
    expectZeroMongoWrites({ outboxStore, markerStore, workerStore });
  });

  test(
    'startup failure during relay target validation fails closed before broker admission ' +
    'and leaves zero timers',
    async () => {
      mockConfigState.brokerCutoverGuardEnabled = true;
      mockConfigState.brokerOutboxRelayEnabled = true;
      mockConfigState.brokerPreDispatchFenceEnabled = true;
      mockConfigState.mongoUrl = 'mongodb://127.0.0.1:27999'; // missing explicit DB name

      const cutoverStore = createInMemoryCutoverStore([makeLegacyBaselineDoc()]);
      const markerStore = createInMemoryMarkerStore([makeMarkerDoc()]);
      const workerStore = createInMemoryWorkerStore([]);

      cutoverGuard.configureRuntime({
        cutoverStore,
        markerStore,
        workerStore,
        configs: mockConfigs
      });

      const server = new ExpressServer(3000, 3443, openApiPath);
      activeServers.push(server);

      await expect(server.startupPromise).rejects.toThrow(/explicit database name/i);

      expect(server.outboxRelayWorker).toBeNull();
      expect(server.workerCapabilityLifecycle).toBeNull();
      expect(jest.getTimerCount()).toBe(0);
      expect(mockConnections.registerConnectCallback).not.toHaveBeenCalled();
      expect(mockRoleSelector.initializeSelector).not.toHaveBeenCalled();
      expect(fakeHttpServer.listen).not.toHaveBeenCalled();
      expect(fakeHttpsServer.listen).not.toHaveBeenCalled();
    });

  test(
    'startup failure AFTER relay start cleans up relay worker and timer exactly once',
    async () => {
      mockConfigState.brokerCutoverGuardEnabled = true;
      mockConfigState.brokerOutboxRelayEnabled = true;
      mockConfigState.brokerPreDispatchFenceEnabled = true;

      const cutoverStore = createInMemoryCutoverStore([makeLegacyBaselineDoc()]);
      const markerStore = createInMemoryMarkerStore([makeMarkerDoc()]);
      const workerStore = createInMemoryWorkerStore([]);

      cutoverGuard.configureRuntime({
        cutoverStore,
        markerStore,
        workerStore,
        configs: mockConfigs
      });

      mockConnections.registerConnectCallback.mockImplementation(() => {
        throw new Error('broker callback registration failed');
      });

      const server = new ExpressServer(3000, 3443, openApiPath);
      activeServers.push(server);

      await expect(server.startupPromise).rejects.toThrow(/broker callback registration failed/i);

      expect(workerStartSpy).toHaveBeenCalledTimes(1);
      expect(workerStopSpy).toHaveBeenCalledTimes(1);
      expect(server.outboxRelayWorker).toBeNull();
      expect(jest.getTimerCount()).toBe(0);

      // Calling close() during crash cleanup (as bin/www does) must NOT stop the worker twice
      await server.close();
      expect(workerStopSpy).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(5000);
      expect(workerRunOnceSpy).not.toHaveBeenCalled();
    });

  test(
    'graceful shutdown stops OutboxRelayWorker exactly once even on repeated close()',
    async () => {
      mockConfigState.brokerCutoverGuardEnabled = true;
      mockConfigState.brokerOutboxRelayEnabled = true;
      mockConfigState.brokerPreDispatchFenceEnabled = true;

      const cutoverStore = createInMemoryCutoverStore([makeLegacyBaselineDoc()]);
      const markerStore = createInMemoryMarkerStore([makeMarkerDoc()]);
      const workerStore = createInMemoryWorkerStore([]);

      cutoverGuard.configureRuntime({
        cutoverStore,
        markerStore,
        workerStore,
        configs: mockConfigs
      });

      const server = await startServer();
      expect(workerStartSpy).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(2);

      await server.close();
      expect(workerStopSpy).toHaveBeenCalledTimes(1);
      expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
      expect(server.outboxRelayWorker).toBeNull();
      expect(jest.getTimerCount()).toBe(0);

      // Repeated / concurrent close() calls must remain idempotent: stop called exactly once
      await Promise.all([server.close(), server.close()]);
      expect(workerStopSpy).toHaveBeenCalledTimes(1);
      expect(clearIntervalSpy).toHaveBeenCalledTimes(2);

      await jest.advanceTimersByTimeAsync(5000);
      expect(workerRunOnceSpy).not.toHaveBeenCalled();
    });

  test(
    'restart creates NO duplicate worker (graceful restart, repeated start, ' +
    'and overlapping restart)',
    async () => {
      mockConfigState.brokerCutoverGuardEnabled = true;
      mockConfigState.brokerOutboxRelayEnabled = true;
      mockConfigState.brokerPreDispatchFenceEnabled = true;

      const cutoverStore = createInMemoryCutoverStore([makeLegacyBaselineDoc()]);
      const markerStore = createInMemoryMarkerStore([makeMarkerDoc()]);
      const workerStore = createInMemoryWorkerStore([]);

      cutoverGuard.configureRuntime({
        cutoverStore,
        markerStore,
        workerStore,
        configs: mockConfigs
      });

      // 1. Initial start
      const server1 = await startServer();
      const worker1 = server1.outboxRelayWorker;
      expect(worker1).toBeInstanceOf(OutboxRelayWorker);
      expect(workerStartSpy).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(2);

      // 2. Repeated startOutboxRelayWorker() on same running instance is a no-op
      const sameWorker = server1.startOutboxRelayWorker();
      expect(sameWorker).toBe(worker1);
      expect(workerStartSpy).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(2);

      // 3. Graceful restart: close server1 -> construct server2 -> 1 relay + 1 heartbeat timer
      await server1.close();
      expect(workerStopSpy).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);

      const server2 = await startServer();
      const worker2 = server2.outboxRelayWorker;
      expect(worker2).toBeInstanceOf(OutboxRelayWorker);
      expect(worker2).not.toBe(worker1);
      expect(workerStartSpy).toHaveBeenCalledTimes(2);
      expect(jest.getTimerCount()).toBe(2);

      // Advance one interval: exactly 1 cycle runs (no duplicate worker ticking)
      await jest.advanceTimersByTimeAsync(500);
      expect(workerRunOnceSpy).toHaveBeenCalledTimes(1);

      // 4. Overlapping in-process restart without closing server2 first: server2's workers stop
      // cleanly before server3's workers start so never >1 relay + 1 heartbeat timer exists
      const server3 = await startServer();
      const worker3 = server3.outboxRelayWorker;
      expect(worker3).toBeInstanceOf(OutboxRelayWorker);
      expect(worker3).not.toBe(worker2);
      expect(workerStopSpy).toHaveBeenCalledTimes(2); // worker1 + worker2
      expect(jest.getTimerCount()).toBe(2);

      // Closing superseded server2 must NOT stop worker3 or double-stop worker2
      await server2.close();
      expect(workerStopSpy).toHaveBeenCalledTimes(2);
      expect(jest.getTimerCount()).toBe(2);

      // Advance one interval: still only 1 cycle runs for worker3
      await jest.advanceTimersByTimeAsync(500);
      expect(workerRunOnceSpy).toHaveBeenCalledTimes(2);

      // Closing server3 stops worker3 exactly once, leaving 0 timers
      await server3.close();
      expect(workerStopSpy).toHaveBeenCalledTimes(3);
      expect(jest.getTimerCount()).toBe(0);
    });

  test(
    'close() called while startup compatibility check is in flight aborts cleanly with ' +
    'zero relay, broker admission, or timers',
    async () => {
      mockConfigState.brokerCutoverGuardEnabled = true;
      mockConfigState.brokerOutboxRelayEnabled = true;
      mockConfigState.brokerPreDispatchFenceEnabled = true;

      let resolveCutoverRead;
      const deferredCutoverStore = {
        findOne: jest.fn(() => new Promise((resolve) => {
          resolveCutoverRead = () => resolve(makeLegacyBaselineDoc());
        }))
      };
      const markerStore = createInMemoryMarkerStore([makeMarkerDoc()]);
      const workerStore = createInMemoryWorkerStore([]);

      cutoverGuard.configureRuntime({
        cutoverStore: deferredCutoverStore,
        markerStore,
        workerStore,
        configs: mockConfigs
      });

      const server = new ExpressServer(3000, 3443, openApiPath);
      activeServers.push(server);

      // Shutdown arrives before durable compatibility check finishes
      await server.close();
      resolveCutoverRead();
      await server.startupPromise;

      expect(server.outboxRelayWorker).toBeNull();
      expect(workerStartSpy).not.toHaveBeenCalled();
      expect(workerStopSpy).not.toHaveBeenCalled();
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
      expect(mockConnections.registerConnectCallback).not.toHaveBeenCalled();
      expect(fakeHttpServer.listen).not.toHaveBeenCalled();
    });

  test(
    'ExpressServer.close awaits in-flight OutboxRelayWorker cycle and does not log stopped ' +
    'until DB write completes',
    async () => {
      mockConfigState.brokerCutoverGuardEnabled = true;
      mockConfigState.brokerOutboxRelayEnabled = true;
      mockConfigState.brokerPreDispatchFenceEnabled = true;

      const cutoverStore = createInMemoryCutoverStore([makeLegacyBaselineDoc()]);
      const markerStore = createInMemoryMarkerStore([makeMarkerDoc()]);
      const workerStore = createInMemoryWorkerStore([]);

      let releaseFind;
      let markFindEntered;
      const findEntered = new Promise((resolve) => { markFindEntered = resolve; });
      outboxStore.find = jest.fn(() => {
        markFindEntered();
        const p = new Promise((resolve) => {
          releaseFind = () => resolve([]);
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
        configs: mockConfigs
      });

      const server = await startServer();
      const cyclePromise = server.outboxRelayWorker.runOnce();
      await findEntered;

      let closeResolved = false;
      const closeP1 = server.close({ drainTimeoutMs: 5000 }).then((res) => {
        closeResolved = true;
        return res;
      });
      // Concurrent close() must deduplicate without calling worker.stop() twice
      const closeP2 = server.close({ drainTimeoutMs: 5000 });

      await Promise.resolve();
      await Promise.resolve();

      expect(closeResolved).toBe(false);
      expect(server.outboxRelayStopped).toBe(false);
      expect(mockLogger.info).not.toHaveBeenCalledWith('OutboxRelayWorker stopped');

      releaseFind();
      await cyclePromise;
      const [res1, res2] = await Promise.all([closeP1, closeP2]);

      expect(closeResolved).toBe(true);
      expect(res1.relayStopResult).toMatchObject({
        stopped: true,
        drained: true,
        timedOut: false,
        hadInFlight: true,
        inFlight: false
      });
      expect(res2).toEqual(res1);
      expect(server.outboxRelayStopped).toBe(true);
      expect(server.outboxRelayWorker).toBeNull();
      expect(workerStopSpy).toHaveBeenCalledTimes(1);
      expect(mockLogger.info).toHaveBeenCalledWith('OutboxRelayWorker stopped');
    });

  test(
    'ExpressServer.close on relay drain timeout does NOT falsely mark stopped or log stopped',
    async () => {
      mockConfigState.brokerCutoverGuardEnabled = true;
      mockConfigState.brokerOutboxRelayEnabled = true;
      mockConfigState.brokerPreDispatchFenceEnabled = true;

      const cutoverStore = createInMemoryCutoverStore([makeLegacyBaselineDoc()]);
      const markerStore = createInMemoryMarkerStore([makeMarkerDoc()]);
      const workerStore = createInMemoryWorkerStore([]);

      let releaseFind;
      let markFindEntered;
      const findEntered = new Promise((resolve) => { markFindEntered = resolve; });
      outboxStore.find = jest.fn(() => {
        markFindEntered();
        const p = new Promise((resolve) => {
          releaseFind = () => resolve([]);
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
        configs: mockConfigs
      });

      const server = await startServer();
      const cyclePromise = server.outboxRelayWorker.runOnce();
      await findEntered;

      const closePromise = server.close({ drainTimeoutMs: 250 });
      await jest.advanceTimersByTimeAsync(250);
      const closeRes = await closePromise;

      expect(closeRes.relayStopResult).toMatchObject({
        stopped: false,
        drained: false,
        timedOut: true,
        hadInFlight: true,
        inFlight: true
      });
      expect(server.outboxRelayStopped).toBe(false);
      expect(mockLogger.info).not.toHaveBeenCalledWith('OutboxRelayWorker stopped');
      expect(mockLogger.warn).toHaveBeenCalled();

      // Release hung DB call to leave clean state for afterEach
      releaseFind();
      await cyclePromise;
    });

  test(
    'end-to-end bin/www SIGTERM twice drains real ExpressServer and in-flight OutboxRelayWorker ' +
    'exactly once and exits 0',
    async () => {
      const EventEmitter = require('events');
      const { createServerLifecycle } = require('../bin/www');

      mockConfigState.brokerCutoverGuardEnabled = true;
      mockConfigState.brokerOutboxRelayEnabled = true;
      mockConfigState.brokerPreDispatchFenceEnabled = true;
      mockConfigState.httpPort = 3000;
      mockConfigState.httpsPort = 3443;

      const cutoverStore = createInMemoryCutoverStore([makeLegacyBaselineDoc()]);
      const markerStore = createInMemoryMarkerStore([makeMarkerDoc()]);
      const workerStore = createInMemoryWorkerStore([]);

      let releaseFind;
      let markFindEntered;
      const findEntered = new Promise((resolve) => { markFindEntered = resolve; });
      outboxStore.find = jest.fn(() => {
        markFindEntered();
        const p = new Promise((resolve) => {
          releaseFind = () => resolve([]);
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
        configs: mockConfigs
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
        relayDrainTimeoutMs: 3000
      });

      const server = await lifecycle.start();
      activeServers.push(server);
      const closeSpy = jest.spyOn(server, 'close');

      const cyclePromise = server.outboxRelayWorker.runOnce();
      await findEntered;

      // Send SIGTERM twice while relay cycle is in flight
      proc.emit('SIGTERM');
      proc.emit('SIGTERM');
      await Promise.resolve();
      await Promise.resolve();

      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(proc.exit).not.toHaveBeenCalled();
      expect(server.outboxRelayStopped).toBe(false);

      releaseFind();
      await cyclePromise;
      await lifecycle.getShutdownPromise();

      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(workerStopSpy).toHaveBeenCalledTimes(1);
      expect(server.outboxRelayStopped).toBe(true);
      expect(server.outboxRelayWorker).toBeNull();
      expect(proc.exit).toHaveBeenCalledTimes(1);
      expect(proc.exit).toHaveBeenCalledWith(0);
      expect(jest.getTimerCount()).toBe(0);
    });

  test(
    'production configs.js keeps broker cutover, pre-dispatch fence, and outbox relay ' +
    'flags OFF by default',
    () => {
      const savedFence = process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED;
      const savedRelay = process.env.BROKER_OUTBOX_RELAY_ENABLED;
      const savedGuard = process.env.BROKER_CUTOVER_GUARD_ENABLED;
      delete process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED;
      delete process.env.BROKER_OUTBOX_RELAY_ENABLED;
      delete process.env.BROKER_CUTOVER_GUARD_ENABLED;

      try {
        jest.isolateModules(() => {
          jest.unmock('../configs');
          const realConfigs = require('../configs')();
          expect(realConfigs.get('brokerPreDispatchFenceEnabled', 'boolean')).toBe(false);
          expect(realConfigs.get('brokerOutboxRelayEnabled', 'boolean')).toBe(false);
          expect(realConfigs.get('brokerCutoverGuardEnabled', 'boolean')).toBe(false);
        });
      } finally {
        if (savedFence !== undefined) process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED = savedFence;
        if (savedRelay !== undefined) process.env.BROKER_OUTBOX_RELAY_ENABLED = savedRelay;
        if (savedGuard !== undefined) process.env.BROKER_CUTOVER_GUARD_ENABLED = savedGuard;
      }
    });
});
