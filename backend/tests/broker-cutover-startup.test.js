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
  verifyAdmin: (req, res, next) => next()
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
const mockNoopPeriodic = () => () => ({
  start: jest.fn(),
  deviceConnectionClosed: jest.fn()
});
jest.mock('../periodic/deviceStatus', () => mockNoopPeriodic());
jest.mock('../periodic/deviceQueue', () => mockNoopPeriodic());
jest.mock('../periodic/deviceSwVersion', () => mockNoopPeriodic());
jest.mock('../periodic/deviceperiodicUpgrade', () => mockNoopPeriodic());
jest.mock('../periodic/notifyUsers', () => mockNoopPeriodic());
jest.mock('../periodic/releasePendingTunnels', () => mockNoopPeriodic());
jest.mock('../periodic/appRules', () => mockNoopPeriodic());
jest.mock('../periodic/applications', () => mockNoopPeriodic());
jest.mock('../periodic/statusesInDb', () => mockNoopPeriodic());
jest.mock('../periodic/componentReleasePoller', () => mockNoopPeriodic());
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
jest.mock('../utils/roleSelector', () => () => ({
  initializeSelector: jest.fn()
}));

const cutoverGuard = require('../broker/cutoverGuard');
const ExpressServer = require('../expressserver');

function createInMemoryCutoverStore (initialDocs = []) {
  const docs = initialDocs.map((d) => ({ ...d }));
  return {
    _docs: docs,
    findOne: jest.fn(async (filter = {}) => {
      const found = docs.find((d) => d.scope === filter.scope);
      return found ? JSON.parse(JSON.stringify(found)) : null;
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

function makeServerInstanceForLaunch (openApiPath) {
  const instance = Object.create(ExpressServer.prototype);
  instance.port = 3000;
  instance.securePort = 3443;
  instance.openApiPath = openApiPath;
  instance.app = {
    get: jest.fn(),
    use: jest.fn()
  };
  instance.addErrorHandler = jest.fn();
  instance.onError = jest.fn(() => jest.fn());
  instance.onListening = jest.fn(() => jest.fn());
  return instance;
}

describe('ExpressServer startup cutover compatibility (Finding 2 P0)', () => {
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
    'fresh-process OFF restart after durable fenced_only fails closed before listening or ' +
    'registering broker callback',
    async () => {
      const cutoverStore = createInMemoryCutoverStore([makeFencedOnlyDoc()]);
      const workerStore = createInMemoryWorkerStore();

      // Simulate fresh process restart: empty high-water mark, all local flags OFF
      cutoverGuard.resetRuntime();
      cutoverGuard.configureRuntime({ cutoverStore, workerStore, configs: mockConfigs });

      const server = makeServerInstanceForLaunch(openApiPath);

      await expect(server.launch()).rejects.toThrow(/cutover|fenced_only|disabled/i);

      expect(cutoverStore.findOne).toHaveBeenCalledTimes(1);
      expect(httpCreateSpy).not.toHaveBeenCalled();
      expect(httpsCreateSpy).not.toHaveBeenCalled();
      expect(mockWsServerCtor).not.toHaveBeenCalled();
      expect(mockConnections.registerConnectCallback).not.toHaveBeenCalled();
      expect(fakeHttpServer.listen).not.toHaveBeenCalled();
      expect(fakeHttpsServer.listen).not.toHaveBeenCalled();
    }
  );

  test(
    'fresh-process OFF restart fails closed when durable cutover DB read fails',
    async () => {
      const failingCutoverStore = {
        findOne: jest.fn(async () => {
          throw new Error('MongoNetworkError: primary unreachable');
        })
      };
      const workerStore = createInMemoryWorkerStore();

      cutoverGuard.resetRuntime();
      cutoverGuard.configureRuntime({
        cutoverStore: failingCutoverStore,
        workerStore,
        configs: mockConfigs
      });

      const server = makeServerInstanceForLaunch(openApiPath);

      await expect(server.launch()).rejects.toThrow(/Failed to read durable cutover state|Mongo/i);

      expect(httpCreateSpy).not.toHaveBeenCalled();
      expect(mockWsServerCtor).not.toHaveBeenCalled();
      expect(mockConnections.registerConnectCallback).not.toHaveBeenCalled();
      expect(fakeHttpServer.listen).not.toHaveBeenCalled();
    }
  );

  test(
    'ON restart after durable fenced_only fails closed when expected workers are missing ' +
    'from capability registry',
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
      cutoverGuard.configureRuntime({ cutoverStore, workerStore, configs: mockConfigs });

      const server = makeServerInstanceForLaunch(openApiPath);

      await expect(server.launch()).rejects.toThrow(/worker-new-2|missing/i);

      expect(httpCreateSpy).not.toHaveBeenCalled();
      expect(mockConnections.registerConnectCallback).not.toHaveBeenCalled();
      expect(fakeHttpServer.listen).not.toHaveBeenCalled();
    }
  );

  test(
    'fresh legacy deployment with local flag OFF and no cutover doc launches normally',
    async () => {
      const cutoverStore = createInMemoryCutoverStore([]);
      const workerStore = createInMemoryWorkerStore();

      cutoverGuard.resetRuntime();
      cutoverGuard.configureRuntime({ cutoverStore, workerStore, configs: mockConfigs });

      const server = makeServerInstanceForLaunch(openApiPath);
      await server.launch();

      expect(cutoverStore.findOne).toHaveBeenCalledTimes(1);
      expect(httpCreateSpy).toHaveBeenCalledTimes(1);
      expect(httpsCreateSpy).toHaveBeenCalledTimes(1);
      expect(mockWsServerCtor).toHaveBeenCalledTimes(1);
      expect(mockConnections.registerConnectCallback).toHaveBeenCalledWith(
        'broker',
        expect.any(Function)
      );
      expect(fakeHttpServer.listen).toHaveBeenCalledTimes(1);
      expect(fakeHttpsServer.listen).toHaveBeenCalledTimes(1);
    }
  );
});
