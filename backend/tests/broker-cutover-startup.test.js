/** @jest-environment node */
'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');

const mockConfigState = {
  restServerUrl: ['https://localhost:3443'],
  redisUrl: 'redis://127.0.0.1:6379',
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
  logFilePath: path.join(os.tmpdir(), 'fleximanage-cutover-startup-test.log'),
  httpsCertKey: 'cert.key',
  httpsCert: 'cert.pem',
  listenHost: '127.0.0.1',
  brokerPreDispatchFenceEnabled: false,
  brokerOutboxRelayEnabled: false,
  brokerCutoverGuardEnabled: false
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
  addJob: jest.fn(),
  getJobById: jest.fn(async () => null),
  registerJobRemoveCallback: jest.fn(),
  registerJobErrorCallback: jest.fn()
};

const mockWsServerCtor = jest.fn(() => ({ on: jest.fn() }));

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
jest.mock('../models/deviceDispatchOutbox', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  updateOne: jest.fn(),
  updateMany: jest.fn(),
  findOneAndUpdate: jest.fn()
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

const broker = require('../broker/broker');
const cutoverGuard = require('../broker/cutoverGuard');
const ExpressServer = require('../expressserver');

function createInMemoryCutoverStore (initialDocs = []) {
  const docs = initialDocs.map((d) => ({ ...d }));
  return {
    _docs: docs,
    findOne: jest.fn(async (filter = {}) => {
      const found = docs.find((d) => d.scope === filter.scope);
      return found ? JSON.parse(JSON.stringify(found)) : null;
    }),
    create: jest.fn(async (doc) => {
      if (docs.some((d) => d.scope === doc.scope)) {
        const err = new Error('E11000 duplicate key error: scope');
        err.code = 11000;
        throw err;
      }
      const stored = JSON.parse(JSON.stringify(doc));
      docs.push(stored);
      return JSON.parse(JSON.stringify(stored));
    })
  };
}

function createInMemoryMarkerStore (initialDocs = []) {
  const docs = initialDocs.map((d) => ({ ...d }));
  return {
    _docs: docs,
    findOne: jest.fn(async (filter = {}) => {
      const found = docs.find((d) => d.scope === filter.scope);
      return found ? JSON.parse(JSON.stringify(found)) : null;
    }),
    create: jest.fn(async (doc) => {
      if (docs.some((d) => d.scope === doc.scope)) {
        const err = new Error('E11000 duplicate key error: scope');
        err.code = 11000;
        throw err;
      }
      const stored = JSON.parse(JSON.stringify(doc));
      docs.push(stored);
      return JSON.parse(JSON.stringify(stored));
    })
  };
}

function createInMemoryWorkerStore (initialDocs = []) {
  const docs = initialDocs.map((d) => ({ ...d }));
  return {
    _docs: docs,
    find: jest.fn(async (filter = {}) => docs.filter((d) => {
      if (filter.scope && d.scope !== filter.scope) return false;
      if (filter.status && filter.status.$ne && d.status === filter.status.$ne) return false;
      return true;
    }).map((d) => ({ ...d })))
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

function expectZeroPeriodicTasksAndListeners ({
  httpCreateSpy,
  httpsCreateSpy,
  fakeHttpServer,
  fakeHttpsServer
}) {
  for (const [, task] of Object.entries(mockPeriodicTasks)) {
    expect(task.start).not.toHaveBeenCalled();
  }
  expect(mockRoleSelector.initializeSelector).not.toHaveBeenCalled();
  expect(httpCreateSpy).not.toHaveBeenCalled();
  expect(httpsCreateSpy).not.toHaveBeenCalled();
  expect(mockWsServerCtor).not.toHaveBeenCalled();
  expect(mockConnections.registerConnectCallback).not.toHaveBeenCalled();
  expect(mockConnections.registerCloseCallback).not.toHaveBeenCalled();
  expect(fakeHttpServer.listen).not.toHaveBeenCalled();
  expect(fakeHttpsServer.listen).not.toHaveBeenCalled();
}

async function constructRealServerAndAwaitStartup (openApiPath) {
  const setupSpy = jest.spyOn(ExpressServer.prototype, 'setupMiddleware');
  let server;
  try {
    server = new ExpressServer(3000, 3443, openApiPath);
    const startupPromise = server.startupPromise ||
      (setupSpy.mock.results[0] && setupSpy.mock.results[0].value);
    return await startupPromise;
  } finally {
    setupSpy.mockRestore();
  }
}

describe('ExpressServer startup cutover compatibility & side-effect gating', () => {
  let tmpDir;
  let openApiPath;
  let httpCreateSpy;
  let httpsCreateSpy;
  let readFileSyncSpy;
  let fakeHttpServer;
  let fakeHttpsServer;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleximanage-cutover-launch-'));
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
    jest.clearAllMocks();
    mockConfigState.brokerCutoverGuardEnabled = false;
    mockConfigState.brokerPreDispatchFenceEnabled = false;
    mockConfigState.brokerOutboxRelayEnabled = false;
    cutoverGuard.resetRuntime();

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

  afterEach(() => {
    cutoverGuard.resetRuntime();
    httpCreateSpy.mockRestore();
    httpsCreateSpy.mockRestore();
    readFileSyncSpy.mockRestore();
  });

  test(
    'real ExpressServer constructor on flag-ON restart after durable fenced_only fails closed ' +
    'with zero periodic jobs, zero roleSelector init, and zero listeners',
    async () => {
      mockConfigState.brokerCutoverGuardEnabled = true;
      mockConfigState.brokerPreDispatchFenceEnabled = true;
      mockConfigState.brokerOutboxRelayEnabled = true;

      const cutoverStore = createInMemoryCutoverStore([makeFencedOnlyDoc()]);
      const markerStore = createInMemoryMarkerStore([
        makeMarkerDoc({ highestMode: 'fenced_only', highestEpoch: 2, highestRank: 2 })
      ]);
      const workerStore = createInMemoryWorkerStore();

      cutoverGuard.resetRuntime();
      cutoverGuard.configureRuntime({
        cutoverStore,
        markerStore,
        workerStore,
        configs: mockConfigs
      });

      await expect(constructRealServerAndAwaitStartup(openApiPath))
        .rejects.toThrow(/cutover|fenced_only|disabled/i);

      expect(cutoverStore.findOne).toHaveBeenCalledTimes(1);
      expectZeroPeriodicTasksAndListeners({
        httpCreateSpy,
        httpsCreateSpy,
        fakeHttpServer,
        fakeHttpsServer
      });
    }
  );

  test(
    'real ExpressServer constructor on flag-ON restart fails closed with zero periodic jobs and ' +
    'zero listeners when durable cutover DB read fails',
    async () => {
      mockConfigState.brokerCutoverGuardEnabled = true;
      const failingCutoverStore = {
        findOne: jest.fn(async () => {
          throw new Error('MongoNetworkError: primary unreachable');
        })
      };
      const markerStore = createInMemoryMarkerStore();
      const workerStore = createInMemoryWorkerStore();

      cutoverGuard.resetRuntime();
      cutoverGuard.configureRuntime({
        cutoverStore: failingCutoverStore,
        markerStore,
        workerStore,
        configs: mockConfigs
      });

      await expect(constructRealServerAndAwaitStartup(openApiPath))
        .rejects.toThrow(/Failed to read durable cutover state|Mongo/i);

      expectZeroPeriodicTasksAndListeners({
        httpCreateSpy,
        httpsCreateSpy,
        fakeHttpServer,
        fakeHttpsServer
      });
    }
  );

  test(
    'real ExpressServer constructor on fresh flag-ON process fails closed with zero periodic ' +
    'jobs and zero listeners when DispatchCutoverState is missing/uninitialized',
    async () => {
      mockConfigState.brokerCutoverGuardEnabled = true;
      const cutoverStore = createInMemoryCutoverStore([]);
      const markerStore = createInMemoryMarkerStore([]);
      const workerStore = createInMemoryWorkerStore([]);

      cutoverGuard.resetRuntime();
      cutoverGuard.configureRuntime({
        cutoverStore,
        markerStore,
        workerStore,
        configs: mockConfigs
      });

      await expect(constructRealServerAndAwaitStartup(openApiPath))
        .rejects.toThrow(/uninitialized|baseline|initializeCutoverState/i);

      expect(cutoverGuard.isStartupCompatibilityValidated()).toBe(false);
      expectZeroPeriodicTasksAndListeners({
        httpCreateSpy,
        httpsCreateSpy,
        fakeHttpServer,
        fakeHttpsServer
      });
    }
  );

  test(
    'real ExpressServer constructor on fresh flag-ON process fails closed when ' +
    'DispatchCutoverState is deleted after advance while marker stays fenced_only',
    async () => {
      mockConfigState.brokerCutoverGuardEnabled = true;
      const cutoverStore = createInMemoryCutoverStore([]);
      const markerStore = createInMemoryMarkerStore([
        makeMarkerDoc({ highestMode: 'fenced_only', highestEpoch: 2, highestRank: 2 })
      ]);
      const workerStore = createInMemoryWorkerStore([]);

      cutoverGuard.resetRuntime();
      cutoverGuard.configureRuntime({
        cutoverStore,
        markerStore,
        workerStore,
        configs: mockConfigs
      });

      await expect(constructRealServerAndAwaitStartup(openApiPath))
        .rejects.toThrow(/missing|marker|fenced_only|advanced/i);

      expect(cutoverGuard.isStartupCompatibilityValidated()).toBe(false);
      expectZeroPeriodicTasksAndListeners({
        httpCreateSpy,
        httpsCreateSpy,
        fakeHttpServer,
        fakeHttpsServer
      });
    }
  );

  test(
    'real ExpressServer constructor on fresh flag-ON process fails closed when ' +
    'DispatchCutoverState is restored to legacy below the fenced_only marker',
    async () => {
      mockConfigState.brokerCutoverGuardEnabled = true;
      const cutoverStore = createInMemoryCutoverStore([makeLegacyBaselineDoc()]);
      const markerStore = createInMemoryMarkerStore([
        makeMarkerDoc({ highestMode: 'fenced_only', highestEpoch: 2, highestRank: 2 })
      ]);
      const workerStore = createInMemoryWorkerStore([]);

      cutoverGuard.resetRuntime();
      cutoverGuard.configureRuntime({
        cutoverStore,
        markerStore,
        workerStore,
        configs: mockConfigs
      });

      await expect(constructRealServerAndAwaitStartup(openApiPath))
        .rejects.toThrow(/monotonic|marker|regressed|fenced_only/i);

      expect(cutoverGuard.isStartupCompatibilityValidated()).toBe(false);
      expectZeroPeriodicTasksAndListeners({
        httpCreateSpy,
        httpsCreateSpy,
        fakeHttpServer,
        fakeHttpsServer
      });
    }
  );

  test(
    'ON restart after durable fenced_only fails closed with zero periodic jobs and zero ' +
    'listeners when expected workers are missing from capability registry',
    async () => {
      mockConfigState.brokerCutoverGuardEnabled = true;
      mockConfigState.brokerPreDispatchFenceEnabled = true;
      mockConfigState.brokerOutboxRelayEnabled = true;

      const cutoverStore = createInMemoryCutoverStore([
        makeFencedOnlyDoc({
          expectedNewWorkerIds: ['worker-new-1', 'worker-new-2'],
          expectedOldWorkerIds: ['worker-old-1']
        })
      ]);
      const markerStore = createInMemoryMarkerStore([
        makeMarkerDoc({ highestMode: 'fenced_only', highestEpoch: 2, highestRank: 2 })
      ]);
      // Only worker-new-1 registered; worker-new-2 is missing!
      const workerStore = createInMemoryWorkerStore([
        {
          workerId: 'worker-new-1',
          scope: 'tunnelEndpointReprovision',
          role: 'all',
          supportsCutoverGuard: true,
          guardVersion: 1,
          cutoverGuardEnabled: true,
          preDispatchFenceEnabled: true,
          outboxRelayEnabled: true,
          status: 'active'
        }
      ]);

      cutoverGuard.resetRuntime();
      cutoverGuard.configureRuntime({
        cutoverStore,
        markerStore,
        workerStore,
        configs: mockConfigs
      });

      await expect(constructRealServerAndAwaitStartup(openApiPath))
        .rejects.toThrow(/worker-new-2|missing/i);

      expectZeroPeriodicTasksAndListeners({
        httpCreateSpy,
        httpsCreateSpy,
        fakeHttpServer,
        fakeHttpsServer
      });
    }
  );

  test(
    'all broker flags OFF launches normally via real ExpressServer constructor WITHOUT reading ' +
    'cutover/marker stores (no cutover baseline required)',
    async () => {
      const eventOrder = [];
      const cutoverStore = {
        findOne: jest.fn(async () => {
          eventOrder.push('cutoverStore.findOne');
          return makeLegacyBaselineDoc();
        })
      };
      const markerStore = {
        findOne: jest.fn(async () => {
          eventOrder.push('markerStore.findOne');
          return makeMarkerDoc({ highestMode: 'legacy', highestEpoch: 0, highestRank: 0 });
        })
      };
      const workerStore = createInMemoryWorkerStore([]);

      mockPeriodicTasks.deviceStatus.start.mockImplementation(() => {
        eventOrder.push('deviceStatus.start');
      });
      mockPeriodicTasks.deviceQueue.start.mockImplementation(() => {
        eventOrder.push('deviceQueue.start');
      });
      mockRoleSelector.initializeSelector.mockImplementation(() => {
        eventOrder.push('roleSelector.initializeSelector');
      });
      fakeHttpServer.listen.mockImplementation(() => {
        eventOrder.push('http.listen');
      });

      cutoverGuard.resetRuntime();
      cutoverGuard.configureRuntime({
        cutoverStore,
        markerStore,
        workerStore,
        configs: mockConfigs
      });

      await constructRealServerAndAwaitStartup(openApiPath);

      // All-off fast path must NOT touch the cutover/marker/worker stores.
      expect(cutoverStore.findOne).not.toHaveBeenCalled();
      expect(markerStore.findOne).not.toHaveBeenCalled();
      for (const [, task] of Object.entries(mockPeriodicTasks)) {
        expect(task.start).toHaveBeenCalledTimes(1);
      }
      expect(mockRoleSelector.initializeSelector).toHaveBeenCalledWith('websocketHandler');
      expect(httpCreateSpy).toHaveBeenCalledTimes(1);
      expect(httpsCreateSpy).toHaveBeenCalledTimes(1);
      expect(mockWsServerCtor).toHaveBeenCalledTimes(1);
      expect(mockConnections.registerConnectCallback).toHaveBeenCalledWith(
        'broker',
        expect.any(Function)
      );
      expect(mockConnections.registerCloseCallback).toHaveBeenCalledWith(
        'broker',
        expect.any(Function)
      );
      expect(mockConnections.registerCloseCallback).toHaveBeenCalledWith(
        'deviceStatus',
        expect.any(Function)
      );
      expect(fakeHttpServer.listen).toHaveBeenCalledTimes(1);
      expect(fakeHttpsServer.listen).toHaveBeenCalledTimes(1);

      expect(eventOrder).not.toContain('cutoverStore.findOne');
      expect(eventOrder).not.toContain('markerStore.findOne');
      expect(eventOrder.indexOf('roleSelector.initializeSelector')).toBeGreaterThanOrEqual(0);
      expect(eventOrder.indexOf('deviceStatus.start')).toBeGreaterThanOrEqual(0);
      expect(eventOrder.indexOf('http.listen')).toBeGreaterThanOrEqual(0);
    }
  );

  test(
    'initializeCutoverState refuses to recreate missing marker after advanced fenced_only state ' +
    'or partial initial write, and real ExpressServer startup remains blocked with zero tasks',
    async () => {
      // 1. Advanced fenced_only state with missing marker (partial restore / deleted marker)
      const advancedCutoverStore = createInMemoryCutoverStore([makeFencedOnlyDoc()]);
      const emptyMarkerStore = createInMemoryMarkerStore([]);
      const workerStore = createInMemoryWorkerStore([]);

      cutoverGuard.resetRuntime();
      cutoverGuard.configureRuntime({
        cutoverStore: advancedCutoverStore,
        markerStore: emptyMarkerStore,
        workerStore,
        configs: mockConfigs
      });

      await expect(cutoverGuard.initializeCutoverState({
        cutoverStore: advancedCutoverStore,
        markerStore: emptyMarkerStore,
        workerStore,
        updatedBy: 'ops-admin',
        reason: 'should fail closed on missing marker after fenced_only'
      })).rejects.toMatchObject({ code: 'CUTOVER_MARKER_MISSING_AFTER_ADVANCE' });
      expect(emptyMarkerStore._docs).toHaveLength(0);

      // Flag ON so startup actually performs the cutover validation and fails closed.
      mockConfigState.brokerCutoverGuardEnabled = true;
      await expect(constructRealServerAndAwaitStartup(openApiPath))
        .rejects.toMatchObject({ code: 'CUTOVER_MARKER_MISSING' });
      expect(cutoverGuard.isStartupCompatibilityValidated()).toBe(false);
      expectZeroPeriodicTasksAndListeners({
        httpCreateSpy,
        httpsCreateSpy,
        fakeHttpServer,
        fakeHttpsServer
      });

      // 2. Partial initial write (legacy epoch-0 state exists, marker missing)
      const partialCutoverStore = createInMemoryCutoverStore([makeLegacyBaselineDoc()]);
      const partialMarkerStore = createInMemoryMarkerStore([]);

      cutoverGuard.resetRuntime();
      cutoverGuard.configureRuntime({
        cutoverStore: partialCutoverStore,
        markerStore: partialMarkerStore,
        workerStore,
        configs: mockConfigs
      });

      await expect(cutoverGuard.initializeCutoverState({
        cutoverStore: partialCutoverStore,
        markerStore: partialMarkerStore,
        workerStore,
        updatedBy: 'ops-admin',
        reason: 'should fail closed without self-heal after partial write'
      })).rejects.toMatchObject({ code: 'CUTOVER_MARKER_MISSING' });
      expect(partialMarkerStore._docs).toHaveLength(0);

      mockConfigState.brokerCutoverGuardEnabled = true;
      await expect(constructRealServerAndAwaitStartup(openApiPath))
        .rejects.toMatchObject({ code: 'CUTOVER_MARKER_MISSING' });
      expect(cutoverGuard.isStartupCompatibilityValidated()).toBe(false);
      expectZeroPeriodicTasksAndListeners({
        httpCreateSpy,
        httpsCreateSpy,
        fakeHttpServer,
        fakeHttpsServer
      });
    }
  );

  test(
    'all broker flags OFF resolves the fast all-off result without reading a throwing ' +
    'cutover store',
    async () => {
      const throwingCutoverStore = {
        findOne: jest.fn(async () => {
          throw new Error('cutover store must not be read when all broker flags are off');
        })
      };
      const markerStore = createInMemoryMarkerStore();
      const workerStore = createInMemoryWorkerStore();

      cutoverGuard.resetRuntime();
      cutoverGuard.configureRuntime({
        cutoverStore: throwingCutoverStore,
        markerStore,
        workerStore,
        configs: mockConfigs
      });

      await expect(broker.validateStartupCompatibility()).resolves.toEqual({
        skipped: true,
        guardEnabled: false,
        reason: 'all_broker_flags_off'
      });
      expect(throwingCutoverStore.findOne).not.toHaveBeenCalled();
    }
  );

  test(
    'at least one broker flag ON still calls cutover validation and fails closed on an ' +
    'uninitialized baseline',
    async () => {
      mockConfigState.brokerCutoverGuardEnabled = true;
      const cutoverStore = createInMemoryCutoverStore([]);
      const markerStore = createInMemoryMarkerStore([]);
      const workerStore = createInMemoryWorkerStore([]);

      cutoverGuard.resetRuntime();
      cutoverGuard.configureRuntime({
        cutoverStore,
        markerStore,
        workerStore,
        configs: mockConfigs
      });

      await expect(broker.validateStartupCompatibility())
        .rejects.toMatchObject({ code: 'CUTOVER_BASELINE_UNINITIALIZED', status: 503 });
      expect(cutoverStore.findOne).toHaveBeenCalled();
    }
  );
});
