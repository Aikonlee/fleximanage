/** @jest-environment node */
// Load ESM cidr-tools through Node rather than Jest 29's CJS loader.
jest.mock(
  'cidr-tools',
  () => process.getBuiltinModule('module').createRequire(__filename)('cidr-tools')
);

// Keep strictly offline: prevent Mongoose models from opening live MongoDB connections.
jest.mock('../mongoConns', () => {
  const mongooseLib = require('mongoose');
  const main = mongooseLib.createConnection();
  const analytics = mongooseLib.createConnection();
  const vpn = mongooseLib.createConnection();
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
  data: {
    message: data,
    response
  }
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
  getDeviceStatus: jest.fn(() => ({})),
  clearTunnelStatus: jest.fn()
}));

jest.mock('../periodic/statusesInDb', () => () => ({}));
jest.mock('../websocket/Connections', () => () => ({
  isConnected: jest.fn(() => false),
  deviceDisconnect: jest.fn(),
  devices: { updateDeviceInfo: jest.fn() }
}));
jest.mock('../notifications/notifications', () => () => ({
  resolveNotificationsOfDeletedTunnels: jest.fn(async () => {})
}));
jest.mock('../deviceLogic/publicAddressLimiter', () => ({
  release: jest.fn(async () => {})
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
const TunnelIDs = require('../models/tunnelids');
const Organizations = require('../models/organizations');
const { devices: DevicesModel } = require('../models/devices');
const TunnelsService = require('../services/TunnelsService');
const openapiRouter = require('../utils/openapiRouter');

const openapiPath = path.join(__dirname, '..', 'api', 'openapi.yaml');
const openapiSpec = YAML.parse(fs.readFileSync(openapiPath, 'utf8'));

const orgId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439001');

const makeOrgDoc = () => ({
  _id: orgId,
  name: 'LabOrg',
  encryptionMethod: 'psk',
  tunnelRange: '10.100.0.0',
  vxlanPort: '4789'
});

const makeWanIfc = (id, ipv4, publicIp, publicPort, overrides = {}) => {
  const ifc = {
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
    pathlabels: [],
    bandwidthMbps: { tx: 100, rx: 100 },
    ...overrides
  };
  ifc.toObject = () => ({ ...ifc });
  return ifc;
};

const makeDeviceDoc = (id, machineId, hostname, ifc) => {
  const dev = {
    _id: id,
    org: orgId,
    machineId,
    name: hostname,
    hostname,
    versions: { agent: '6.6.0', router: '6.6.0' },
    interfaces: [ifc],
    staticroutes: [],
    IKEv2: {},
    bgp: { enable: false, localASN: '', neighbors: [] },
    async populate () { return this; },
    toObject () {
      return {
        ...this,
        interfaces: this.interfaces.map(i => (i.toObject ? i.toObject() : { ...i }))
      };
    }
  };
  return dev;
};

const chainableResult = (value) => {
  const q = {
    populate: jest.fn(() => q),
    select: jest.fn(() => q),
    lean: jest.fn(() => Promise.resolve(value)),
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject)
  };
  return q;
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

describe('Authorized POST /api/devices/apply targeted tunnel private-endpoint workflow', () => {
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
    jest.spyOn(Organizations, 'findOne').mockResolvedValue(makeOrgDoc());
    jest.spyOn(Organizations, 'findById').mockImplementation(() => chainableResult(makeOrgDoc()));
    jest.spyOn(DevicesModel, 'aggregate').mockReturnValue({
      allowDiskUse: jest.fn().mockResolvedValue([])
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('removes PUT /api/tunnels/{tunnelId} from OpenAPI and TunnelsService', async () => {
    expect(TunnelsService.tunnelsIdPUT).toBeUndefined();
    expect(openapiSpec.paths['/tunnels/{tunnelId}'].put).toBeUndefined();

    const tunnelId = new mongoose.Types.ObjectId().toString();
    const res = await httpRequest({
      method: 'PUT',
      urlPath: `/api/tunnels/${tunnelId}?org=${orgId.toString()}`,
      body: { advancedOptions: { usePrivateEndpoints: true } }
    });
    expect([404, 405]).toContain(res.status);
    expect(mockAddJob).not.toHaveBeenCalled();
  });

  it('rejects organization_viewer (403) and unauthorized org scope (403) on ' +
     'POST /api/devices/apply',
  async () => {
    const devSpy = jest.spyOn(DevicesModel, 'find');

    // Viewer role blocked by verifyPermissionEx
    currentUser = {
      _id: 'user-viewer',
      username: 'viewer',
      defaultOrg: { _id: orgId.toString() },
      perms: { ...preDefinedPermissions.organization_viewer }
    };
    const viewerRes = await httpRequest({
      method: 'POST',
      urlPath: `/api/devices/apply?org=${orgId.toString()}`,
      body: {
        method: 'deltunnels',
        tunnels: { [new mongoose.Types.ObjectId().toString()]: true }
      }
    });
    expect(viewerRes.status).toBe(403);
    expect(devSpy).not.toHaveBeenCalled();

    // Manager with empty modify org scope blocked by DevicesService.devicesApplyPOST
    currentUser = {
      _id: 'user-manager',
      username: 'ops-admin',
      defaultOrg: { _id: orgId.toString() },
      perms: { ...preDefinedPermissions.organization_manager }
    };
    getAccessTokenOrgList.mockResolvedValue([]);
    const scopeRes = await httpRequest({
      method: 'POST',
      urlPath: `/api/devices/apply?org=${orgId.toString()}`,
      body: {
        method: 'tunnels',
        devices: { [new mongoose.Types.ObjectId().toString()]: true },
        meta: {
          tunnelType: 'site-to-site',
          pathLabels: [],
          topology: 'fullMesh',
          advancedOptions: { routing: 'ospf', usePrivateEndpoints: true }
        }
      }
    });
    expect(scopeRes.status).toBe(403);
    expect(getAccessTokenOrgList).toHaveBeenCalledWith(
      expect.objectContaining({ _id: 'user-manager' }),
      orgId.toString(),
      true,
      null,
      '',
      true
    );
    expect(devSpy).not.toHaveBeenCalled();
    expect(mockAddJob).not.toHaveBeenCalled();
  });

  it('rejects invalid usePrivateEndpoints type, peer opt-in, and failed same-LAN invariants (400)',
    async () => {
      const x1Id = new mongoose.Types.ObjectId();
      const remoteId = new mongoose.Types.ObjectId();
      const x1Ifc = makeWanIfc(
        new mongoose.Types.ObjectId(), '192.168.100.155', '116.147.67.118', '51001'
      );
      const remoteIfc = makeWanIfc(
        new mongoose.Types.ObjectId(),
        '192.168.100.199',
        '203.0.113.99',
        '51099',
        { gateway: '192.168.100.254' }
      );
      const x1Dev = makeDeviceDoc(x1Id, 'x1-machine', 'x1', x1Ifc);
      const remoteDev = makeDeviceDoc(remoteId, 'remote-machine', 'remote', remoteIfc);

      jest.spyOn(DevicesModel, 'find').mockResolvedValue([x1Dev, remoteDev]);
      jest.spyOn(Tunnels, 'find').mockImplementation(() => chainableResult([]));
      const updateSpy = jest.spyOn(Tunnels, 'findOneAndUpdate');

      // Non-boolean usePrivateEndpoints
      const badType = await httpRequest({
        method: 'POST',
        urlPath: `/api/devices/apply?org=${orgId.toString()}`,
        body: {
          method: 'tunnels',
          devices: { [x1Id.toString()]: true, [remoteId.toString()]: true },
          meta: {
            tunnelType: 'site-to-site',
            pathLabels: [],
            topology: 'fullMesh',
            advancedOptions: { routing: 'ospf', usePrivateEndpoints: 'yes' }
          }
        }
      });
      expect(badType.status).toBe(400);

      // Peer tunnel opt-in rejected
      const peerOptIn = await httpRequest({
        method: 'POST',
        urlPath: `/api/devices/apply?org=${orgId.toString()}`,
        body: {
          method: 'tunnels',
          devices: { [x1Id.toString()]: true },
          meta: {
            tunnelType: 'peer',
            peers: [new mongoose.Types.ObjectId().toString()],
            pathLabels: [],
            topology: 'fullMesh',
            advancedOptions: { routing: 'ospf', usePrivateEndpoints: true }
          }
        }
      });
      expect(peerOptIn.status).toBe(400);

      // Different gateways fail strict same-LAN check before any DB write or job queue
      const badLan = await httpRequest({
        method: 'POST',
        urlPath: `/api/devices/apply?org=${orgId.toString()}`,
        body: {
          method: 'tunnels',
          devices: { [x1Id.toString()]: true, [remoteId.toString()]: true },
          meta: {
            tunnelType: 'site-to-site',
            pathLabels: [],
            topology: 'fullMesh',
            advancedOptions: { routing: 'ospf', usePrivateEndpoints: true }
          }
        }
      });
      expect(badLan.status).toBe(400);
      expect(updateSpy).not.toHaveBeenCalled();
      expect(mockAddJob).not.toHaveBeenCalled();
    });

  it('proves real POST /api/devices/apply targeted delete+recreate sets flag, queues both ' +
     'endpoint configs for one X4 canary pair, supports rollback, and preserves X1-X3',
  async () => {
    const x1Id = new mongoose.Types.ObjectId('507f1f77bcf86cd799439101');
    const x2Id = new mongoose.Types.ObjectId('507f1f77bcf86cd799439102');
    const x3Id = new mongoose.Types.ObjectId('507f1f77bcf86cd799439103');
    const x4Id = new mongoose.Types.ObjectId('507f1f77bcf86cd799439104');

    const x1Ifc = makeWanIfc(
      new mongoose.Types.ObjectId('507f1f77bcf86cd799439201'),
      '192.168.100.155', '116.147.67.118', '51001'
    );
    const x2Ifc = makeWanIfc(
      new mongoose.Types.ObjectId('507f1f77bcf86cd799439202'),
      '192.168.100.113', '116.147.67.118', '51002'
    );
    const x3Ifc = makeWanIfc(
      new mongoose.Types.ObjectId('507f1f77bcf86cd799439203'),
      '192.168.100.175', '116.147.67.118', '51003'
    );
    const x4Ifc = makeWanIfc(
      new mongoose.Types.ObjectId('507f1f77bcf86cd799439204'),
      '192.168.100.171', '129.203.198.205', '51004'
    );

    const devicesById = new Map([
      [x1Id.toString(), makeDeviceDoc(x1Id, 'x1-machine', 'x1', x1Ifc)],
      [x2Id.toString(), makeDeviceDoc(x2Id, 'x2-machine', 'x2', x2Ifc)],
      [x3Id.toString(), makeDeviceDoc(x3Id, 'x3-machine', 'x3', x3Ifc)],
      [x4Id.toString(), makeDeviceDoc(x4Id, 'x4-machine', 'x4', x4Ifc)]
    ]);

    const makeStoredTunnel = (num, devA, ifcA, devB, ifcB, usePrivateEndpoints = false) => ({
      _id: new mongoose.Types.ObjectId(),
      org: orgId,
      num,
      isActive: true,
      isPending: false,
      deviceAconf: true,
      deviceBconf: true,
      pendingTunnelModification: false,
      encryptionMethod: 'psk',
      tunnelKeys: {
        key1: '1'.repeat(32),
        key2: '2'.repeat(32),
        key3: '3'.repeat(32),
        key4: '4'.repeat(32)
      },
      deviceA: devA._id,
      interfaceA: ifcA._id,
      deviceB: devB._id,
      interfaceB: ifcB._id,
      peer: null,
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

    const tX1X2 = makeStoredTunnel(1, devicesById.get(x1Id.toString()), x1Ifc,
      devicesById.get(x2Id.toString()), x2Ifc, false);
    const tX1X3 = makeStoredTunnel(2, devicesById.get(x1Id.toString()), x1Ifc,
      devicesById.get(x3Id.toString()), x3Ifc, false);
    const tX2X3 = makeStoredTunnel(3, devicesById.get(x2Id.toString()), x2Ifc,
      devicesById.get(x3Id.toString()), x3Ifc, false);
    const tX1X4 = makeStoredTunnel(4, devicesById.get(x1Id.toString()), x1Ifc,
      devicesById.get(x4Id.toString()), x4Ifc, false);
    const tX2X4 = makeStoredTunnel(5, devicesById.get(x2Id.toString()), x2Ifc,
      devicesById.get(x4Id.toString()), x4Ifc, false);
    const tX3X4 = makeStoredTunnel(6, devicesById.get(x3Id.toString()), x3Ifc,
      devicesById.get(x4Id.toString()), x4Ifc, false);

    const tunnelStore = [tX1X2, tX1X3, tX2X3, tX1X4, tX2X4, tX3X4];
    let nextTunnelNum = 6;

    const populateTunnel = (doc) => ({
      ...doc,
      org: makeOrgDoc(),
      deviceA: devicesById.get(doc.deviceA.toString()).toObject(),
      deviceB: doc.deviceB ? devicesById.get(doc.deviceB.toString()).toObject() : null
    });

    jest.spyOn(DevicesModel, 'find').mockImplementation(async (filter = {}) => {
      const requested = filter._id?.$in ? new Set(filter._id.$in.map(String)) : null;
      return Array.from(devicesById.values()).filter(
        d => !requested || requested.has(d._id.toString())
      );
    });

    jest.spyOn(Tunnels, 'find').mockImplementation((query = {}) => {
      const matches = tunnelStore.filter(t => {
        if (query.isActive !== undefined && t.isActive !== query.isActive) return false;
        if (query._id?.$in) {
          const ids = new Set(query._id.$in.map(String));
          if (!ids.has(t._id.toString())) return false;
        }
        if (query.$or) {
          const matchOr = query.$or.some(cond => {
            if (cond.deviceA?.$in) {
              return cond.deviceA.$in.map(String).includes(t.deviceA.toString());
            }
            if (cond.deviceB?.$in && t.deviceB) {
              return cond.deviceB.$in.map(String).includes(t.deviceB.toString());
            }
            return false;
          });
          if (!matchOr) return false;
        }
        return true;
      });
      return chainableResult(matches.map(populateTunnel));
    });

    const applyMongoUpdate = (row, update = {}) => {
      if (update.$set) Object.assign(row, update.$set);
      if (update.$inc) {
        for (const [k, delta] of Object.entries(update.$inc)) {
          row[k] = (typeof row[k] === 'number' ? row[k] : 0) + delta;
        }
      }
      for (const [k, v] of Object.entries(update)) {
        if (!k.startsWith('$')) row[k] = v;
      }
    };

    jest.spyOn(Tunnels, 'bulkWrite').mockImplementation(async (ops) => {
      let matchedCount = 0;
      let modifiedCount = 0;
      for (const op of ops) {
        if (op.updateOne) {
          const targetId = op.updateOne.filter._id.toString();
          const row = tunnelStore.find(t => t._id.toString() === targetId);
          if (row) {
            applyMongoUpdate(row, op.updateOne.update);
            matchedCount += 1;
            modifiedCount += 1;
          }
        }
      }
      return { acknowledged: true, matchedCount, modifiedCount };
    });

    jest.spyOn(Tunnels, 'findOneAndUpdate').mockImplementation((query, update) => {
      // Reuse inactive tunnel slot
      if (query.isActive === false) {
        const inactive = tunnelStore.find(t => t.isActive === false);
        if (!inactive) return chainableResult(null);
        applyMongoUpdate(inactive, update);
        return chainableResult(inactive);
      }
      // Upsert by org + num
      if (query.num !== undefined) {
        let row = tunnelStore.find(t => t.num === query.num);
        if (!row) {
          row = { _id: new mongoose.Types.ObjectId(), org: orgId, num: query.num };
          tunnelStore.push(row);
        }
        applyMongoUpdate(row, update);
        return chainableResult(populateTunnel(row));
      }
      return chainableResult(null);
    });

    jest.spyOn(TunnelIDs, 'findOneAndUpdate').mockImplementation(async () => {
      nextTunnelNum += 1;
      return { nextAvailID: nextTunnelNum };
    });

    // Step 1: Targeted delete of ONLY canary pair X1<->X4
    const delRes = await httpRequest({
      method: 'POST',
      urlPath: `/api/devices/apply?org=${orgId.toString()}`,
      body: {
        method: 'deltunnels',
        tunnels: { [tX1X4._id.toString()]: true }
      }
    });
    expect(delRes.status).toBe(202);
    expect(delRes.body.ids).toHaveLength(2);
    expect(delRes.headers.location).toContain('/api/jobs?');
    expect(tX1X4.isActive).toBe(false);
    // X1-X3 mesh and remaining X4 pairs are untouched
    expect(tX1X2.isActive).toBe(true);
    expect(tX1X3.isActive).toBe(true);
    expect(tX2X3.isActive).toBe(true);
    expect(tX2X4.isActive).toBe(true);
    expect(tX3X4.isActive).toBe(true);

    expect(mockAddJob).toHaveBeenCalledTimes(2);
    const delTargets = mockAddJob.mock.calls.map(c => c[0]).sort();
    expect(delTargets).toEqual(['x1-machine', 'x4-machine']);
    for (const call of mockAddJob.mock.calls) {
      expect(call[3].tasks).toEqual([{
        entity: 'agent',
        message: 'remove-tunnel',
        params: { 'tunnel-id': 4 }
      }]);
    }

    // Step 2: Targeted recreate of ONLY canary pair X1<->X4 with usePrivateEndpoints=true
    mockAddJob.mockClear();
    const createPrivateRes = await httpRequest({
      method: 'POST',
      urlPath: `/api/devices/apply?org=${orgId.toString()}`,
      body: {
        method: 'tunnels',
        devices: { [x1Id.toString()]: true, [x4Id.toString()]: true },
        meta: {
          tunnelType: 'site-to-site',
          pathLabels: [],
          topology: 'fullMesh',
          advancedOptions: {
            routing: 'ospf',
            usePrivateEndpoints: true
          }
        }
      }
    });
    expect(createPrivateRes.status).toBe(202);
    expect(createPrivateRes.body.ids).toHaveLength(2);
    expect(createPrivateRes.headers.location).toContain('/api/jobs?');
    expect(tX1X4.isActive).toBe(true);
    expect(tX1X4.advancedOptions.usePrivateEndpoints).toBe(true);

    expect(mockAddJob).toHaveBeenCalledTimes(2);
    const x1PrivateJob = mockAddJob.mock.calls.find(c => c[0] === 'x1-machine');
    const x4PrivateJob = mockAddJob.mock.calls.find(c => c[0] === 'x4-machine');
    expect(x1PrivateJob).toBeDefined();
    expect(x4PrivateJob).toBeDefined();

    const x1PrivateAdd = x1PrivateJob[3].tasks.find(t => t.message === 'add-tunnel').params;
    const x4PrivateAdd = x4PrivateJob[3].tasks.find(t => t.message === 'add-tunnel').params;
    expect(x1PrivateAdd.src).toBe('192.168.100.155');
    expect(x1PrivateAdd.dst).toBe('192.168.100.171');
    expect(x1PrivateAdd.dstPort).toBe('4789');
    expect(x4PrivateAdd.src).toBe('192.168.100.171');
    expect(x4PrivateAdd.dst).toBe('192.168.100.155');
    expect(x4PrivateAdd.dstPort).toBe('4789');

    // X1-X3 mesh and X2/X3 remained completely untouched
    expect(mockAddJob.mock.calls.some(
      c => c[0] === 'x2-machine' || c[0] === 'x3-machine'
    )).toBe(false);
    expect(tX1X2.isActive).toBe(true);
    expect(tX1X2.advancedOptions.usePrivateEndpoints).toBe(false);
    expect(tX1X3.isActive).toBe(true);
    expect(tX1X3.advancedOptions.usePrivateEndpoints).toBe(false);
    expect(tX2X3.isActive).toBe(true);
    expect(tX2X3.advancedOptions.usePrivateEndpoints).toBe(false);

    // Step 3: Rollback canary X1<->X4 via targeted delete + recreate with flag omitted
    mockAddJob.mockClear();
    const delRollbackRes = await httpRequest({
      method: 'POST',
      urlPath: `/api/devices/apply?org=${orgId.toString()}`,
      body: {
        method: 'deltunnels',
        tunnels: { [tX1X4._id.toString()]: true }
      }
    });
    expect(delRollbackRes.status).toBe(202);
    mockAddJob.mockClear();

    const createPublicRes = await httpRequest({
      method: 'POST',
      urlPath: `/api/devices/apply?org=${orgId.toString()}`,
      body: {
        method: 'tunnels',
        devices: { [x1Id.toString()]: true, [x4Id.toString()]: true },
        meta: {
          tunnelType: 'site-to-site',
          pathLabels: [],
          topology: 'fullMesh',
          advancedOptions: { routing: 'ospf' }
        }
      }
    });
    expect(createPublicRes.status).toBe(202);
    // Explicitly cleared on reused slot (fail-closed)
    expect(tX1X4.advancedOptions.usePrivateEndpoints).toBe(false);

    const x1PublicAdd = mockAddJob.mock.calls
      .find(c => c[0] === 'x1-machine')[3].tasks
      .find(t => t.message === 'add-tunnel').params;
    const x4PublicAdd = mockAddJob.mock.calls
      .find(c => c[0] === 'x4-machine')[3].tasks
      .find(t => t.message === 'add-tunnel').params;
    expect(x1PublicAdd.dst).toBe('129.203.198.205');
    expect(x1PublicAdd.dstPort).toBe('51004');
    expect(x4PublicAdd.dst).toBe('116.147.67.118');
    expect(x4PublicAdd.dstPort).toBe('51001');

    // Step 4: Verify X1<->X2 (same PublicIP) still uses private IPs + vxlanPort with default flag
    mockAddJob.mockClear();
    const delX1X2Res = await httpRequest({
      method: 'POST',
      urlPath: `/api/devices/apply?org=${orgId.toString()}`,
      body: {
        method: 'deltunnels',
        tunnels: { [tX1X2._id.toString()]: true }
      }
    });
    expect(delX1X2Res.status).toBe(202);
    mockAddJob.mockClear();

    const recreateX1X2Res = await httpRequest({
      method: 'POST',
      urlPath: `/api/devices/apply?org=${orgId.toString()}`,
      body: {
        method: 'tunnels',
        devices: { [x1Id.toString()]: true, [x2Id.toString()]: true },
        meta: {
          tunnelType: 'site-to-site',
          pathLabels: [],
          topology: 'fullMesh',
          advancedOptions: { routing: 'ospf' }
        }
      }
    });
    expect(recreateX1X2Res.status).toBe(202);
    expect(tX1X2.advancedOptions.usePrivateEndpoints).toBe(false);
    const x1MeshAdd = mockAddJob.mock.calls
      .find(c => c[0] === 'x1-machine')[3].tasks
      .find(t => t.message === 'add-tunnel').params;
    const x2MeshAdd = mockAddJob.mock.calls
      .find(c => c[0] === 'x2-machine')[3].tasks
      .find(t => t.message === 'add-tunnel').params;
    expect(x1MeshAdd.dst).toBe('192.168.100.113');
    expect(x1MeshAdd.dstPort).toBe('4789');
    expect(x2MeshAdd.dst).toBe('192.168.100.155');
    expect(x2MeshAdd.dstPort).toBe('4789');
  });
});

test('validates tunnels sort fields before querying', async () => {
  const get = sortField => TunnelsService.tunnelsGET(
    { sortField, sortOrder: 'asc' }, { user: {} }, {}
  );
  for (const field of ['unknown.path', 'tunnelKeys.key1', '$where']) {
    expect(await get(field)).toMatchObject({ code: 400 });
  }
  const denied = Object.assign(new Error('access denied'), { status: 403 });
  getAccessTokenOrgList.mockRejectedValueOnce(denied);
  expect(await get('deviceA.name')).toMatchObject({ code: 403 });
});
