/** @jest-environment node */
const http = require('http');
const fs = require('fs');
const path = require('path');
const express = require('express');
const YAML = require('yaml');
const mongoose = require('mongoose');
const OpenApiValidator = require('express-openapi-validator');

jest.mock('../utils/membershipUtils', () => ({
  getAccessTokenOrgList: jest.fn(),
  getUserOrganizations: jest.fn(),
  getUserOrgByID: jest.fn(),
  orgUpdateFromNull: jest.fn()
}));

const mockAddJob = jest.fn(async (machineId, username, orgId, data, response) => ({
  id: `${machineId}-job-${mockAddJob.mock.calls.length}`,
  machineId,
  username,
  orgId,
  data,
  response
}));

const mockProxy = (overrides = {}) => {
  const store = { ...overrides };
  return new Proxy(store, {
    get (target, prop) {
      if (prop === 'then') return undefined;
      if (!Object.prototype.hasOwnProperty.call(target, prop)) {
        target[prop] = jest.fn();
      }
      return target[prop];
    }
  });
};

jest.mock('../utils/deviceQueue', () => () => mockProxy({ addJob: mockAddJob }));

jest.mock('../periodic/deviceStatus', () => () => mockProxy({
  getTunnelStatus: jest.fn(() => ({})),
  getDeviceStatus: jest.fn(() => ({}))
}));

jest.mock('../periodic/statusesInDb', () => () => ({}));
jest.mock('../websocket/Connections', () => () => ({
  isConnected: jest.fn(() => false),
  deviceDisconnect: jest.fn(),
  devices: { updateDeviceInfo: jest.fn() }
}));
jest.mock('../notifications/notifications', () => () => ({
  resolveNotificationsOfDeletedTunnels: jest.fn()
}));
jest.mock('../logging/logging', () => () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
  verbose: jest.fn()
}));
jest.mock('redis', () => ({
  createClient: jest.fn(() => ({
    on: jest.fn(),
    auth: jest.fn(),
    quit: jest.fn(),
    connect: jest.fn()
  }))
}));

const { getAccessTokenOrgList } = require('../utils/membershipUtils');
const { preDefinedPermissions } = require('../models/membership');
const Tunnels = require('../models/tunnels');
const Organizations = require('../models/organizations');
const { devices: DevicesModel } = require('../models/devices');
const TunnelsService = require('../services/TunnelsService');
const openapiRouter = require('../utils/openapiRouter');

const openapiPath = path.join(__dirname, '..', 'api', 'openapi.yaml');
const openapiSpec = YAML.parse(fs.readFileSync(openapiPath, 'utf8'));

const orgId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439001');
const x4DevId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439010');
const x4IfcId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439020');

const meshKeys = {
  key1: '1'.repeat(32),
  key2: '2'.repeat(32),
  key3: '3'.repeat(32),
  key4: '4'.repeat(32)
};

const makeOrgDoc = () => ({
  _id: orgId,
  name: 'LabOrg',
  tunnelRange: '10.100.0.0',
  vxlanPort: '4789'
});

const makeWanIfc = (id, ipv4, publicIp, publicPort, overrides = {}) => ({
  _id: id,
  devId: 'pci:00:03.0',
  name: 'wan0',
  type: 'WAN',
  isAssigned: true,
  dhcp: 'no',
  IPv4: ipv4,
  IPv4Mask: '24',
  gateway: '192.168.100.1',
  PublicIP: publicIp,
  PublicPort: publicPort,
  useFixedPublicPort: false,
  bandwidthMbps: { tx: 100, rx: 100 },
  ...overrides
});

const makeDeviceDoc = (id, machineId, hostname, ifc) => ({
  _id: id,
  machineId,
  name: hostname,
  hostname,
  deviceToken: 'secret-device-token',
  versions: { agent: '6.6.0', router: '6.6.0' },
  interfaces: [ifc],
  IKEv2: {},
  bgp: { enable: false, localASN: '', neighbors: [] }
});

const makeTunnelDoc = ({
  tunnelId,
  num,
  devA,
  ifcA,
  devB,
  ifcB,
  usePrivateEndpoints = false,
  peer = null,
  isPending = false,
  pendingTunnelModification = false
}) => ({
  _id: tunnelId,
  org: makeOrgDoc(),
  num,
  isActive: true,
  isPending,
  pendingTunnelModification,
  encryptionMethod: 'psk',
  tunnelKeys: { ...meshKeys },
  deviceA: devA,
  interfaceA: ifcA._id,
  deviceB: devB,
  interfaceB: ifcB ? ifcB._id : null,
  peer,
  pathlabel: null,
  advancedOptions: {
    mtu: '',
    mssClamp: '',
    ospfCost: '100',
    ospfArea: '',
    routing: 'ospf',
    usePrivateEndpoints
  }
});

const mockChainablePopulate = (resolvedValue) => {
  const query = {
    populate: jest.fn(() => query),
    then: (resolve, reject) => Promise.resolve(resolvedValue).then(resolve, reject)
  };
  return query;
};

let server;
let port;
let currentUser = null;

function httpRequest ({ method, urlPath, body }) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const headers = { Authorization: 'Bearer test-token' };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = raw ? JSON.parse(raw) : null;
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, body: json, raw, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

describe('Authorized per-tunnel PUT /api/tunnels/{tunnelId} endpoint', () => {
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = currentUser;
      next();
    });
    app.use(
      OpenApiValidator.middleware({
        apiSpec: openapiPath,
        validateRequests: true,
        validateResponses: false
      })
    );
    app.use(openapiRouter(openapiSpec.components.schemas));
    app.use((err, req, res, next) => {
      res.status(err.status || err.code || 500).json({
        message: err.message || 'Internal Server Error'
      });
    });

    await new Promise((resolve) => {
      server = http.createServer(app);
      server.listen(0, '127.0.0.1', () => {
        port = server.address().port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    currentUser = {
      _id: 'user-manager',
      username: 'ops-admin',
      defaultOrg: { _id: orgId.toString() },
      perms: { ...preDefinedPermissions.organization_manager }
    };
    getAccessTokenOrgList.mockResolvedValue([orgId.toString()]);
    jest.spyOn(Organizations, 'findOne').mockReturnValue({
      lean: jest.fn().mockResolvedValue(makeOrgDoc())
    });
    jest.spyOn(DevicesModel, 'aggregate').mockReturnValue({
      allowDiskUse: jest.fn().mockResolvedValue([])
    });
    jest.spyOn(Tunnels, 'updateOne').mockResolvedValue({ acknowledged: true, modifiedCount: 1 });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('rejects organization_viewer with 403 via RBAC verifyPermissionEx', async () => {
    currentUser = {
      _id: 'user-viewer',
      username: 'viewer',
      defaultOrg: { _id: orgId.toString() },
      perms: { ...preDefinedPermissions.organization_viewer }
    };
    const tunnelId = new mongoose.Types.ObjectId().toString();
    const res = await httpRequest({
      method: 'PUT',
      urlPath: `/api/tunnels/${tunnelId}?org=${orgId.toString()}`,
      body: { advancedOptions: { usePrivateEndpoints: true } }
    });
    expect(res.status).toBe(403);
    expect(mockAddJob).not.toHaveBeenCalled();
  });

  it('rejects unauthorized org scope (empty modify scope) with 403', async () => {
    getAccessTokenOrgList.mockResolvedValue([]);
    const tunnelId = new mongoose.Types.ObjectId().toString();
    const res = await httpRequest({
      method: 'PUT',
      urlPath: `/api/tunnels/${tunnelId}?org=${orgId.toString()}`,
      body: { advancedOptions: { usePrivateEndpoints: true } }
    });
    expect(res.status).toBe(403);
    expect(getAccessTokenOrgList).toHaveBeenCalledWith(
      expect.objectContaining({ _id: 'user-manager' }),
      orgId.toString(),
      true,
      null,
      '',
      true
    );
    expect(mockAddJob).not.toHaveBeenCalled();
  });

  it('rejects mass-assignment or non-boolean fields via OpenAPI validation (400)', async () => {
    const tunnelId = new mongoose.Types.ObjectId().toString();

    const extraTopLevel = await httpRequest({
      method: 'PUT',
      urlPath: `/api/tunnels/${tunnelId}?org=${orgId.toString()}`,
      body: { num: 99, advancedOptions: { usePrivateEndpoints: true } }
    });
    expect(extraTopLevel.status).toBe(400);

    const extraNested = await httpRequest({
      method: 'PUT',
      urlPath: `/api/tunnels/${tunnelId}?org=${orgId.toString()}`,
      body: { advancedOptions: { usePrivateEndpoints: true, routing: 'bgp' } }
    });
    expect(extraNested.status).toBe(400);

    const wrongType = await httpRequest({
      method: 'PUT',
      urlPath: `/api/tunnels/${tunnelId}?org=${orgId.toString()}`,
      body: { advancedOptions: { usePrivateEndpoints: 'yes' } }
    });
    expect(wrongType.status).toBe(400);
    expect(mockAddJob).not.toHaveBeenCalled();
  });

  it('rejects enabling usePrivateEndpoints=true when strict private invariants fail (400)',
    async () => {
      const tunnelId = new mongoose.Types.ObjectId();
      const x4Ifc = makeWanIfc(x4IfcId, '192.168.100.171', '129.203.198.205', '51004');
      const remoteIfc = makeWanIfc(
        new mongoose.Types.ObjectId(),
        '192.168.100.155',
        '116.147.67.118',
        '51001',
        { gateway: '192.168.100.254' }
      );
      const devA = makeDeviceDoc(x4DevId, 'x4-machine', 'x4', x4Ifc);
      const devB = makeDeviceDoc(
        new mongoose.Types.ObjectId(), 'remote-machine', 'remote', remoteIfc
      );
      const tunnelDoc = makeTunnelDoc({
        tunnelId,
        num: 14,
        devA,
        ifcA: x4Ifc,
        devB,
        ifcB: remoteIfc,
        usePrivateEndpoints: false
      });

      jest.spyOn(Tunnels, 'findOne').mockReturnValue(mockChainablePopulate(tunnelDoc));
      const updateSpy = jest.spyOn(Tunnels, 'findOneAndUpdate');

      const res = await httpRequest({
        method: 'PUT',
        urlPath: `/api/tunnels/${tunnelId.toString()}?org=${orgId.toString()}`,
        body: { advancedOptions: { usePrivateEndpoints: true } }
      });

      expect(res.status).toBe(400);
      expect(updateSpy).not.toHaveBeenCalled();
      expect(mockAddJob).not.toHaveBeenCalled();
    });

  it('enables usePrivateEndpoints=true on the three X4 pairs and re-provisions private endpoints',
    async () => {
      const x4Ifc = makeWanIfc(x4IfcId, '192.168.100.171', '129.203.198.205', '51004');
      const x4Dev = makeDeviceDoc(x4DevId, 'x4-machine', 'x4', x4Ifc);

      const peers = [
        { name: 'x1', machineId: 'x1-machine', ipv4: '192.168.100.155', pubPort: '51001', num: 11 },
        { name: 'x2', machineId: 'x2-machine', ipv4: '192.168.100.113', pubPort: '51002', num: 12 },
        { name: 'x3', machineId: 'x3-machine', ipv4: '192.168.100.175', pubPort: '51003', num: 13 }
      ];

      for (const peer of peers) {
        mockAddJob.mockClear();
        const tunnelId = new mongoose.Types.ObjectId();
        const peerDevId = new mongoose.Types.ObjectId();
        const peerIfcId = new mongoose.Types.ObjectId();
        const peerIfc = makeWanIfc(peerIfcId, peer.ipv4, '116.147.67.118', peer.pubPort);
        const peerDev = makeDeviceDoc(peerDevId, peer.machineId, peer.name, peerIfc);

        const beforeDoc = makeTunnelDoc({
          tunnelId,
          num: peer.num,
          devA: peerDev,
          ifcA: peerIfc,
          devB: x4Dev,
          ifcB: x4Ifc,
          usePrivateEndpoints: false
        });
        const afterDoc = makeTunnelDoc({
          tunnelId,
          num: peer.num,
          devA: peerDev,
          ifcA: peerIfc,
          devB: x4Dev,
          ifcB: x4Ifc,
          usePrivateEndpoints: true,
          pendingTunnelModification: true
        });

        jest.spyOn(Tunnels, 'findOne').mockReturnValue(mockChainablePopulate(beforeDoc));
        jest.spyOn(Tunnels, 'findOneAndUpdate').mockReturnValue(mockChainablePopulate(afterDoc));

        const res = await httpRequest({
          method: 'PUT',
          urlPath: `/api/tunnels/${tunnelId.toString()}?org=${orgId.toString()}`,
          body: { advancedOptions: { usePrivateEndpoints: true } }
        });

        expect(res.status).toBe(202);
        expect(res.body.reprovisioned).toBe(true);
        expect(res.body.ids).toHaveLength(2);
        expect(res.body.tunnel.advancedOptions.usePrivateEndpoints).toBe(true);
        expect(JSON.stringify(res.body)).not.toMatch(/tunnelKeys|deviceToken/);

        expect(mockAddJob).toHaveBeenCalledTimes(2);
        const peerJob = mockAddJob.mock.calls.find(c => c[0] === peer.machineId);
        const x4Job = mockAddJob.mock.calls.find(c => c[0] === 'x4-machine');
        expect(peerJob).toBeDefined();
        expect(x4Job).toBeDefined();

        const peerRequests = peerJob[3].tasks[0].params.requests;
        const x4Requests = x4Job[3].tasks[0].params.requests;
        expect(peerRequests.map(r => r.message)).toEqual(['remove-tunnel', 'add-tunnel']);
        expect(x4Requests.map(r => r.message)).toEqual(['remove-tunnel', 'add-tunnel']);

        const peerAdd = peerRequests[1].params;
        const x4Add = x4Requests[1].params;
        expect(peerAdd.dst).toBe('192.168.100.171');
        expect(peerAdd.dstPort).toBe('4789');
        expect(x4Add.dst).toBe(peer.ipv4);
        expect(x4Add.dstPort).toBe('4789');
        expect(x4Add.ipsec['local-sa']['integr-key']).toBe(meshKeys.key4);

        expect(Tunnels.updateOne).toHaveBeenCalledWith(
          { _id: tunnelId, org: orgId },
          { $set: { pendingTunnelModification: false } }
        );
      }
    });

  it('disabling usePrivateEndpoints=false re-provisions both sides back to PublicIP/PublicPort',
    async () => {
      const tunnelId = new mongoose.Types.ObjectId();
      const x4Ifc = makeWanIfc(x4IfcId, '192.168.100.171', '129.203.198.205', '51004');
      const x1Ifc = makeWanIfc(
        new mongoose.Types.ObjectId(), '192.168.100.155', '116.147.67.118', '51001'
      );
      const x4Dev = makeDeviceDoc(x4DevId, 'x4-machine', 'x4', x4Ifc);
      const x1Dev = makeDeviceDoc(new mongoose.Types.ObjectId(), 'x1-machine', 'x1', x1Ifc);

      const beforeDoc = makeTunnelDoc({
        tunnelId,
        num: 11,
        devA: x1Dev,
        ifcA: x1Ifc,
        devB: x4Dev,
        ifcB: x4Ifc,
        usePrivateEndpoints: true
      });
      const afterDoc = makeTunnelDoc({
        tunnelId,
        num: 11,
        devA: x1Dev,
        ifcA: x1Ifc,
        devB: x4Dev,
        ifcB: x4Ifc,
        usePrivateEndpoints: false,
        pendingTunnelModification: true
      });

      jest.spyOn(Tunnels, 'findOne').mockReturnValue(mockChainablePopulate(beforeDoc));
      jest.spyOn(Tunnels, 'findOneAndUpdate').mockReturnValue(mockChainablePopulate(afterDoc));

      const res = await httpRequest({
        method: 'PUT',
        urlPath: `/api/tunnels/${tunnelId.toString()}?org=${orgId.toString()}`,
        body: { advancedOptions: { usePrivateEndpoints: false } }
      });

      expect(res.status).toBe(202);
      expect(res.body.reprovisioned).toBe(true);
      expect(mockAddJob).toHaveBeenCalledTimes(2);

      const x1Job = mockAddJob.mock.calls.find(c => c[0] === 'x1-machine');
      const x4Job = mockAddJob.mock.calls.find(c => c[0] === 'x4-machine');
      const x1Add = x1Job[3].tasks[0].params.requests[1].params;
      const x4Add = x4Job[3].tasks[0].params.requests[1].params;
      expect(x1Add.dst).toBe('129.203.198.205');
      expect(x1Add.dstPort).toBe('51004');
      expect(x4Add.dst).toBe('116.147.67.118');
      expect(x4Add.dstPort).toBe('51001');
    });

  it('rejects peer tunnels (400), concurrent modifications (409), and missing tunnels (404)',
    async () => {
      const tunnelId = new mongoose.Types.ObjectId();
      const x4Ifc = makeWanIfc(x4IfcId, '192.168.100.171', '129.203.198.205', '51004');
      const x4Dev = makeDeviceDoc(x4DevId, 'x4-machine', 'x4', x4Ifc);

      // 404 missing/cross-org
      jest.spyOn(Tunnels, 'findOne').mockReturnValue(mockChainablePopulate(null));
      const missingRes = await httpRequest({
        method: 'PUT',
        urlPath: `/api/tunnels/${tunnelId.toString()}?org=${orgId.toString()}`,
        body: { advancedOptions: { usePrivateEndpoints: true } }
      });
      expect(missingRes.status).toBe(404);

      // 400 peer tunnel
      const peerTunnel = makeTunnelDoc({
        tunnelId,
        num: 15,
        devA: x4Dev,
        ifcA: x4Ifc,
        devB: null,
        ifcB: null,
        peer: new mongoose.Types.ObjectId()
      });
      jest.spyOn(Tunnels, 'findOne').mockReturnValue(mockChainablePopulate(peerTunnel));
      const peerRes = await httpRequest({
        method: 'PUT',
        urlPath: `/api/tunnels/${tunnelId.toString()}?org=${orgId.toString()}`,
        body: { advancedOptions: { usePrivateEndpoints: true } }
      });
      expect(peerRes.status).toBe(400);

      // 409 concurrent modification in progress
      const x1Ifc = makeWanIfc(
        new mongoose.Types.ObjectId(), '192.168.100.155', '116.147.67.118', '51001'
      );
      const x1Dev = makeDeviceDoc(new mongoose.Types.ObjectId(), 'x1-machine', 'x1', x1Ifc);
      const busyTunnel = makeTunnelDoc({
        tunnelId,
        num: 16,
        devA: x1Dev,
        ifcA: x1Ifc,
        devB: x4Dev,
        ifcB: x4Ifc,
        pendingTunnelModification: true
      });
      jest.spyOn(Tunnels, 'findOne').mockReturnValue(mockChainablePopulate(busyTunnel));
      const busyRes = await httpRequest({
        method: 'PUT',
        urlPath: `/api/tunnels/${tunnelId.toString()}?org=${orgId.toString()}`,
        body: { advancedOptions: { usePrivateEndpoints: true } }
      });
      expect(busyRes.status).toBe(409);

      expect(mockAddJob).not.toHaveBeenCalled();
    });

  it('service-level defense-in-depth rejects invalid extra keys when called directly',
    async () => {
      const resNested = await TunnelsService.tunnelsIdPUT(
        {
          tunnelId: new mongoose.Types.ObjectId().toString(),
          org: orgId.toString(),
          advancedOptions: { usePrivateEndpoints: true, routing: 'bgp' }
        },
        { user: currentUser, server: 'https://manage.miwide.com' },
        {}
      );
      expect(resNested.code).toBe(400);

      const resTopLevel = await TunnelsService.tunnelsIdPUT(
        {
          tunnelId: new mongoose.Types.ObjectId().toString(),
          org: orgId.toString(),
          advancedOptions: { usePrivateEndpoints: true },
          encryptionMethod: 'none'
        },
        { user: currentUser, server: 'https://manage.miwide.com' },
        {}
      );
      expect(resTopLevel.code).toBe(400);
      expect(mockAddJob).not.toHaveBeenCalled();
    });

  it('handles idempotent no-op and pending tunnels without queuing device jobs', async () => {
    const tunnelId = new mongoose.Types.ObjectId();
    const x4Ifc = makeWanIfc(x4IfcId, '192.168.100.171', '129.203.198.205', '51004');
    const x1Ifc = makeWanIfc(
      new mongoose.Types.ObjectId(), '192.168.100.155', '116.147.67.118', '51001'
    );
    const x4Dev = makeDeviceDoc(x4DevId, 'x4-machine', 'x4', x4Ifc);
    const x1Dev = makeDeviceDoc(new mongoose.Types.ObjectId(), 'x1-machine', 'x1', x1Ifc);

    // Idempotent no-op (already true)
    const alreadyEnabled = makeTunnelDoc({
      tunnelId,
      num: 11,
      devA: x1Dev,
      ifcA: x1Ifc,
      devB: x4Dev,
      ifcB: x4Ifc,
      usePrivateEndpoints: true
    });
    jest.spyOn(Tunnels, 'findOne').mockReturnValue(mockChainablePopulate(alreadyEnabled));
    const updateSpy = jest.spyOn(Tunnels, 'findOneAndUpdate');

    const noopRes = await httpRequest({
      method: 'PUT',
      urlPath: `/api/tunnels/${tunnelId.toString()}?org=${orgId.toString()}`,
      body: { advancedOptions: { usePrivateEndpoints: true } }
    });
    expect(noopRes.status).toBe(200);
    expect(noopRes.body.reprovisioned).toBe(false);
    expect(noopRes.body.ids).toEqual([]);
    expect(updateSpy).not.toHaveBeenCalled();
    expect(mockAddJob).not.toHaveBeenCalled();

    // Pending tunnel persists flag without queuing device jobs
    const pendingBefore = makeTunnelDoc({
      tunnelId,
      num: 11,
      devA: x1Dev,
      ifcA: x1Ifc,
      devB: x4Dev,
      ifcB: x4Ifc,
      usePrivateEndpoints: false,
      isPending: true
    });
    const pendingAfter = makeTunnelDoc({
      tunnelId,
      num: 11,
      devA: x1Dev,
      ifcA: x1Ifc,
      devB: x4Dev,
      ifcB: x4Ifc,
      usePrivateEndpoints: true,
      isPending: true
    });
    Tunnels.findOne.mockReturnValue(mockChainablePopulate(pendingBefore));
    updateSpy.mockReturnValue(mockChainablePopulate(pendingAfter));

    const pendingRes = await httpRequest({
      method: 'PUT',
      urlPath: `/api/tunnels/${tunnelId.toString()}?org=${orgId.toString()}`,
      body: { advancedOptions: { usePrivateEndpoints: true } }
    });
    expect(pendingRes.status).toBe(200);
    expect(pendingRes.body.reprovisioned).toBe(false);
    expect(pendingRes.body.tunnel.advancedOptions.usePrivateEndpoints).toBe(true);
    expect(mockAddJob).not.toHaveBeenCalled();
  });
});
