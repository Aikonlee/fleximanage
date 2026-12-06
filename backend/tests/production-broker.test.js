/** @jest-environment node */
const jwt = require('jsonwebtoken');

describe('production broker regression', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.AGENT_BROKER;
    delete process.env.AGENT_BROKER_URL;
    process.env.USER_SECRET_KEY = 'test-user-token-secret-value-32-bytes';
    process.env.DEVICE_SECRET_KEY = 'test-device-token-secret-value-32-bytes';
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  test('uses manage.miwide.com:443 in production and registration response', async () => {
    const expectedBroker = 'manage.miwide.com:443';
    let configs;
    let getAgentBroker;
    let connectRouter;

    jest.isolateModules(() => {
      jest.doMock('../logging/logging', () => () => ({
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn()
      }));
      jest.doMock('../mongoConns.js', () => () => ({
        getMainDB: () => ({
          startSession: jest.fn(async () => ({
            startTransaction: jest.fn(async () => {}),
            commitTransaction: jest.fn(async () => {}),
            abortTransaction: jest.fn(async () => {})
          }))
        })
      }));
      jest.doMock('../models/tokens', () => ({
        find: jest.fn(async () => [{ name: 'prod-token' }])
      }));
      jest.doMock('../models/devices', () => ({
        devices: {
          countDocuments: jest.fn(() => ({ session: jest.fn(async () => 0) })),
          create: jest.fn(async ([doc]) => [{ _id: '507f1f77bcf86cd799439099', ...doc }])
        }
      }));
      jest.doMock('../flexibilling', () => ({
        getMaxDevicesAllowed: jest.fn(async () => 10),
        registerDevice: jest.fn(async () => {})
      }));
      jest.doMock('../utils/webhooks', () => () => ({
        sendToWebHook: jest.fn(async () => true)
      }));
      jest.doMock('../deviceLogic/DevSwVersionUpdateManager', () => ({
        getSwVerUpdaterInstance: () => ({
          getLatestSwVersions: jest.fn(async () => ({ versions: { device: '6.2.0' } }))
        })
      }));
      jest.doMock('../utils/deviceUtils', () => ({
        getCpuInfo: jest.fn(),
        getOptimizedCpuInfo: jest.fn(() => ({ hwCores: 2, vppCores: 1 }))
      }));
      jest.doMock('../deviceLogic/interfaceInventory', () => ({
        normalizeRegistrationInterfaces: jest.fn((ifs) => ({ interfaces: ifs, dropped: [] }))
      }));
      jest.doMock('geoip-lite', () => ({
        lookup: jest.fn(() => null)
      }));

      configs = require('../configs')('production');
      ({ getAgentBroker } = require('../utils/httpUtils'));
      ({ connectRouter } = require('../routes/connect'));
    });

    expect(configs.get('environment')).toBe('production');
    expect(configs.get('agentBroker', 'list')).toEqual([expectedBroker]);
    expect(getAgentBroker('https://manage.miwide.com:443')).toBe(expectedBroker);
    expect(getAgentBroker('https://manage.miwide.com:3443')).toBe(expectedBroker);

    const registerLayer = connectRouter.stack.find(
      (layer) => layer.route && layer.route.path === '/register'
    );
    const registerHandler = registerLayer.route.stack[registerLayer.route.stack.length - 1].handle;

    const regToken = jwt.sign(
      {
        org: '507f1f77bcf86cd799439011',
        account: '507f1f77bcf86cd799439012',
        server: 'https://manage.miwide.com:3443'
      },
      configs.get('deviceTokenSecretKey')
    );

    const interfaces = [
      {
        name: 'eth0',
        devId: 'pci:0000:00:03.00',
        driver: 'igb',
        MAC: '52:54:00:aa:bb:01',
        link: 'up',
        IPv4: '192.0.2.10',
        IPv4Mask: '24',
        gateway: '192.0.2.1',
        metric: '100',
        mtu: 1500,
        dhcp: 'no',
        deviceType: 'dpdk'
      }
    ];

    let responsePayload;
    const res = {
      statusCode: 0,
      setHeader: jest.fn(),
      json: jest.fn((body) => {
        responsePayload = body;
      })
    };

    await new Promise((resolve, reject) => {
      res.json.mockImplementation((body) => {
        responsePayload = body;
        resolve();
      });
      const req = {
        ip: '198.51.100.10',
        body: {
          token: regToken,
          machine_id: '11111111-2222-3333-4444-555555555555',
          machine_name: 'edge-prod-broker',
          fwagent_version: '6.2.0',
          interfaces: JSON.stringify(interfaces)
        }
      };
      registerHandler(req, res, (err) => reject(err || new Error('Unexpected next()')));
    });

    expect(res.statusCode).toBe(200);
    expect(responsePayload).toEqual({
      deviceToken: expect.any(String),
      server: expectedBroker
    });
    expect(responsePayload.server.endsWith(':443')).toBe(true);
  });
});
