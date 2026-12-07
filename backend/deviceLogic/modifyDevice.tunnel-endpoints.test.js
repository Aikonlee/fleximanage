jest.mock('../configs', () => () => ({
  get: name => ({
    kuePrefix: 'testq',
    redisUrl: 'redis://127.0.0.1:6379',
    agentApiVersion: '6.0.0',
    tunnelPort: '4789',
    globalTunnelMtu: 1500,
    defaultTunnelOspfCost: 100,
    tcpClampingHeaderSize: 40
  })[name]
}));
const mockAddJob = jest.fn(async (machineId, username, orgId, data, response) => ({
  id: `${machineId}-job-${mockAddJob.mock.calls.length}`,
  machineId,
  data,
  response
}));
jest.mock('../utils/deviceQueue', () => () => ({ addJob: mockAddJob }));
jest.mock('./validators', () => ({
  validateModifyDeviceMsg: jest.fn(() => ({ valid: true })),
  validateDhcpConfig: jest.fn(() => ({ valid: true }))
}));
const mockTunnelsFind = jest.fn();
const mockTunnelsUpdateMany = jest.fn(async () => ({ matchedCount: 1, modifiedCount: 1 }));
jest.mock('../models/tunnels', () => ({
  find: mockTunnelsFind,
  updateMany: mockTunnelsUpdateMany,
  findOneAndUpdate: jest.fn()
}));
jest.mock('../models/tunnelids', () => ({}));
jest.mock('../models/organizations', () => ({
  findOne: jest.fn(() => ({
    lean: jest.fn(async () => ({
      _id: '507f1f77bcf86cd799439001',
      tunnelRange: '10.100.0.0',
      vxlanPort: '4789'
    }))
  }))
}));
jest.mock('../models/devices', () => ({
  devices: {
    updateOne: jest.fn(async () => ({})),
    aggregate: jest.fn(() => ({
      allowDiskUse: jest.fn(async () => [])
    }))
  }
}));
jest.mock('../models/peers', () => ({}));
jest.mock('../models/vrrp', () => ({
  find: jest.fn(() => ({
    populate: () => ({
      lean: jest.fn(async () => [])
    })
  }))
}));
jest.mock('../notifications/notifications', () => () => ({
  resolveNotificationsOfDeletedTunnels: jest.fn()
}));
jest.mock('./firewallPolicy', () => ({
  complete: jest.fn(),
  error: jest.fn(),
  remove: jest.fn(),
  getDevicesFirewallJobInfo: jest.fn()
}));
jest.mock('./qosPolicy', () => ({
  complete: jest.fn(),
  error: jest.fn(),
  remove: jest.fn(),
  getDevicesQOSJobInfo: jest.fn()
}));
jest.mock('./lanNatPolicy', () => ({ getLanNatJobInfo: jest.fn() }));
jest.mock('../logging/logging', () => () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}));

const mongoose = require('mongoose');
const modifyDevice = require('./modifyDevice');
const { mergeInterfaceInventory } = require('./interfaceInventory');

describe('modifyDevice local tunnel rebuild guard and gateway-only production path', () => {
  const orgId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439001');
  const ifcAId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439011');
  const ifcBId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439012');
  const devAId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439021');
  const devBId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439022');
  const tunnelId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439031');

  const meshKeys = {
    key1: '1'.repeat(32),
    key2: '2'.repeat(32),
    key3: '3'.repeat(32),
    key4: '4'.repeat(32)
  };

  const makeDevice = (id, machineId, ifc) => ({
    _id: id,
    machineId,
    hostname: machineId,
    versions: { agent: '6.6.0' },
    interfaces: [ifc],
    staticroutes: [],
    dhcp: [],
    ospf: { routerId: '', helloInterval: 10, deadInterval: 40, redistributeBgp: true, custom: '' },
    bgp: { enable: false, localASN: '', neighbors: [], custom: '' },
    routingFilters: [],
    advancedRouting: { custom: '' },
    edgeLoopbacks: [],
    firewall: {
      rules: Object.assign([], { toObject: () => [] })
    },
    policies: { firewall: {}, qos: {}, multilink: {} },
    applications: [],
    dnsProxy: {},
    qosTrafficMap: {},
    async populate () { return this; },
    toObject () { return this; }
  });

  const makeWanIfc = (id, ipv4, publicIp, publicPort, overrides = {}) => ({
    _id: id,
    devId: 'pci:0000:00:03.00',
    parentDevId: '',
    name: 'wan0',
    type: 'WAN',
    isAssigned: true,
    dhcp: 'no',
    IPv4: ipv4,
    IPv4Mask: '24',
    IPv6: '',
    IPv6Mask: '',
    gateway: '192.168.100.1',
    metric: '0',
    useStun: true,
    monitorInternet: true,
    dnsServers: ['8.8.8.8'],
    dnsDomains: [],
    useDhcpDnsServers: true,
    PublicIP: publicIp,
    PublicPort: publicPort,
    useFixedPublicPort: false,
    routing: 'NONE',
    pathlabels: [],
    configuration: {},
    deviceType: 'dpdk',
    bandwidthMbps: { tx: 100, rx: 100 },
    ...overrides
  });

  // In production, MongoDB already holds the updated device document before
  // modifyDevice.apply runs, so tunnelsModel.find(...).populate(...) returns updated devices.
  const setupDbTunnel = (dbDevA, dbDevB, advancedOptions = {}, orgOverrides = {}) => {
    const tunnel = {
      _id: tunnelId,
      num: 10,
      org: {
        _id: orgId,
        tunnelRange: '10.100.0.0',
        vxlanPort: '4789',
        ...orgOverrides
      },
      encryptionMethod: 'psk',
      tunnelKeys: { ...meshKeys },
      deviceA: dbDevA,
      deviceB: dbDevB,
      interfaceA: ifcAId,
      interfaceB: ifcBId,
      peer: null,
      pathlabel: null,
      pendingTunnelModification: false,
      advancedOptions: {
        mtu: '',
        mssClamp: '',
        ospfCost: '100',
        ospfArea: '',
        routing: 'ospf',
        ...advancedOptions
      }
    };
    mockTunnelsFind.mockReturnValue({
      populate: jest.fn().mockResolvedValue([tunnel])
    });
  };

  const extractRequests = (machineId) => {
    const call = mockAddJob.mock.calls.find(c => c[0] === machineId);
    if (!call) return [];
    const tasks = call[3].tasks;
    if (tasks.length === 1 && tasks[0].message === 'aggregated') {
      return tasks[0].params.requests;
    }
    return tasks;
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('skips tunnel rebuild on STUN churn when per-tunnel usePrivateEndpoints=true keeps pair local',
    async () => {
      const origIfcA = makeWanIfc(ifcAId, '192.168.100.171', '129.203.198.205', '51000');
      const origIfcB = makeWanIfc(ifcBId, '192.168.100.155', '116.147.67.118', '51001');
      const origDevA = makeDevice(devAId, 'x4-machine', origIfcA);
      const origDevB = makeDevice(devBId, 'x1-machine', origIfcB);
      const newDevA = makeDevice(devAId, 'x4-machine', {
        ...origIfcA,
        PublicIP: '129.203.198.206',
        PublicPort: '52000'
      });

      setupDbTunnel(newDevA, origDevB, { usePrivateEndpoints: true });

      const res = await modifyDevice.apply([origDevA], { username: 'tester' }, {
        org: orgId.toString(),
        newDevice: newDevA
      });

      expect(res.ids).toEqual([]);
      expect(res.tasks[devAId.toString()]).toEqual([]);
      expect(mockAddJob).not.toHaveBeenCalled();
      expect(mockTunnelsUpdateMany).not.toHaveBeenCalled();
    });

  it('still rebuilds tunnel on PublicIP churn when per-tunnel opt-in is disabled ' +
     '(even with stale org directLanTunnelSubnets)',
  async () => {
    const origIfcA = makeWanIfc(ifcAId, '192.168.100.171', '129.203.198.205', '51000');
    const origIfcB = makeWanIfc(ifcBId, '192.168.100.155', '116.147.67.118', '51001');
    const origDevA = makeDevice(devAId, 'x4-machine', origIfcA);
    const origDevB = makeDevice(devBId, 'x1-machine', origIfcB);
    const newDevA = makeDevice(devAId, 'x4-machine', {
      ...origIfcA,
      PublicIP: '129.203.198.206',
      PublicPort: '52000'
    });

    setupDbTunnel(newDevA, origDevB, { usePrivateEndpoints: false }, {
      directLanTunnelSubnets: ['192.168.100.0/24']
    });

    await modifyDevice.apply([origDevA], { username: 'tester' }, {
      org: orgId.toString(),
      newDevice: newDevA
    });

    expect(mockTunnelsUpdateMany).toHaveBeenCalled();
    const x4Reqs = extractRequests('x4-machine');
    const x1Reqs = extractRequests('x1-machine');
    expect(x4Reqs.map(r => r.message)).toEqual(['remove-tunnel', 'add-tunnel']);
    expect(x1Reqs.map(r => r.message)).toEqual(['remove-tunnel', 'add-tunnel']);
    expect(x4Reqs[1].params.dst).toBe('116.147.67.118');
    expect(x1Reqs[1].params.dst).toBe('129.203.198.206');
    expect(x1Reqs[1].params.dstPort).toBe('52000');
  });

  it('rebuilds tunnel to PublicIP/PublicPort on static WAN gateway-only update off shared gateway',
    async () => {
      const origIfcA = makeWanIfc(
        ifcAId, '192.168.100.171', '129.203.198.205', '51000', { dhcp: 'no' }
      );
      const origIfcB = makeWanIfc(
        ifcBId, '192.168.100.155', '116.147.67.118', '51001', { dhcp: 'no' }
      );
      const origDevA = makeDevice(devAId, 'x4-machine', origIfcA);
      const origDevB = makeDevice(devBId, 'x1-machine', origIfcB);
      const newDevA = makeDevice(devAId, 'x4-machine', {
        ...origIfcA,
        gateway: '192.168.100.254'
      });

      setupDbTunnel(newDevA, origDevB, { usePrivateEndpoints: true });

      await modifyDevice.apply([origDevA], { username: 'tester' }, {
        org: orgId.toString(),
        newDevice: newDevA
      });

      expect(mockTunnelsUpdateMany).toHaveBeenCalled();
      expect(mockAddJob).toHaveBeenCalledTimes(2);

      const x4Reqs = extractRequests('x4-machine');
      const x1Reqs = extractRequests('x1-machine');
      expect(x4Reqs.map(r => r.message)).toEqual([
        'modify-interface',
        'remove-tunnel',
        'add-tunnel'
      ]);
      expect(x1Reqs.map(r => r.message)).toEqual(['remove-tunnel', 'add-tunnel']);

      // Real prepareTunnelAddJob output switches both sides back to PublicIP / PublicPort
      expect(x4Reqs[2].params.dst).toBe('116.147.67.118');
      expect(x4Reqs[2].params.dstPort).toBe('51001');
      expect(x1Reqs[1].params.dst).toBe('129.203.198.205');
      expect(x1Reqs[1].params.dstPort).toBe('51000');
    });

  it('rebuilds tunnel to PublicIP/PublicPort on DHCP WAN gateway-only update ' +
     '(via interfaceInventory merge) via modifiedIfcsMap and endpointModeChanged',
  async () => {
    const origIfcA = makeWanIfc(
      ifcAId, '192.168.100.171', '129.203.198.205', '51000', { dhcp: 'yes' }
    );
    const origIfcB = makeWanIfc(
      ifcBId, '192.168.100.155', '116.147.67.118', '51001', { dhcp: 'yes' }
    );
    const origDevA = makeDevice(devAId, 'x4-machine', origIfcA);
    const origDevB = makeDevice(devBId, 'x1-machine', origIfcB);

    // Simulate production Connections.js -> mergeInterfaceInventory DHCP gateway-only update
    const merged = mergeInterfaceInventory([origIfcA], [{
      devId: 'pci:0000:00:03.00',
      name: 'wan0',
      IPv4: '192.168.100.171',
      IPv4Mask: '24',
      gateway: '192.168.100.254',
      PublicIP: '129.203.198.205',
      PublicPort: '51000',
      link: 'up'
    }]);
    const newDevA = makeDevice(devAId, 'x4-machine', merged.interfaces[0]);

    setupDbTunnel(newDevA, origDevB, { usePrivateEndpoints: true });

    await modifyDevice.apply([origDevA], { username: 'system' }, {
      org: orgId.toString(),
      newDevice: newDevA
    });

    expect(mockTunnelsUpdateMany).toHaveBeenCalled();
    expect(mockAddJob).toHaveBeenCalledTimes(2);

    // For DHCP gateway-only change, _isNeedToSkipModifyJob skips modify-interface,
    // yet modifiedIfcsMap + endpointModeChanged MUST still trigger tunnel rebuild on BOTH sides.
    const x4Reqs = extractRequests('x4-machine');
    const x1Reqs = extractRequests('x1-machine');
    expect(x4Reqs.map(r => r.message)).toEqual(['remove-tunnel', 'add-tunnel']);
    expect(x1Reqs.map(r => r.message)).toEqual(['remove-tunnel', 'add-tunnel']);
    expect(x4Reqs[1].params.dst).toBe('116.147.67.118');
    expect(x4Reqs[1].params.dstPort).toBe('51001');
    expect(x1Reqs[1].params.dst).toBe('129.203.198.205');
    expect(x1Reqs[1].params.dstPort).toBe('51000');
  });

  it('rebuilds tunnel onto private IPv4 + org vxlanPort when gateway-only update ' +
     'restores matching gateway on deviceB',
  async () => {
    const origIfcA = makeWanIfc(ifcAId, '192.168.100.171', '129.203.198.205', '51000', {
      gateway: '192.168.100.1'
    });
    const origIfcB = makeWanIfc(ifcBId, '192.168.100.155', '116.147.67.118', '51001', {
      gateway: '192.168.100.254'
    });
    const origDevA = makeDevice(devAId, 'x4-machine', origIfcA);
    const origDevB = makeDevice(devBId, 'x1-machine', origIfcB);
    const newDevB = makeDevice(devBId, 'x1-machine', {
      ...origIfcB,
      gateway: '192.168.100.1'
    });

    setupDbTunnel(origDevA, newDevB, { usePrivateEndpoints: true });

    await modifyDevice.apply([origDevB], { username: 'tester' }, {
      org: orgId.toString(),
      newDevice: newDevB
    });

    expect(mockTunnelsUpdateMany).toHaveBeenCalled();
    expect(mockAddJob).toHaveBeenCalledTimes(2);

    const x4Reqs = extractRequests('x4-machine');
    const x1Reqs = extractRequests('x1-machine');
    expect(x4Reqs.map(r => r.message)).toEqual(['remove-tunnel', 'add-tunnel']);
    expect(x1Reqs.map(r => r.message)).toEqual([
      'modify-interface',
      'remove-tunnel',
      'add-tunnel'
    ]);
    expect(x4Reqs[1].params.dst).toBe('192.168.100.155');
    expect(x4Reqs[1].params.dstPort).toBe('4789');
    expect(x1Reqs[2].params.dst).toBe('192.168.100.171');
    expect(x1Reqs[2].params.dstPort).toBe('4789');
  });

  it('does NOT trigger tunnel rebuild on gateway-only update for non-opted-in tunnel',
    async () => {
      const origIfcA = makeWanIfc(
        ifcAId, '192.168.100.171', '129.203.198.205', '51000', { dhcp: 'yes' }
      );
      const origIfcB = makeWanIfc(
        ifcBId, '192.168.100.155', '116.147.67.118', '51001', { dhcp: 'yes' }
      );
      const origDevA = makeDevice(devAId, 'x4-machine', origIfcA);
      const origDevB = makeDevice(devBId, 'x1-machine', origIfcB);
      const newDevA = makeDevice(devAId, 'x4-machine', {
        ...origIfcA,
        gateway: '192.168.100.254'
      });

      setupDbTunnel(newDevA, origDevB, { usePrivateEndpoints: false });

      await modifyDevice.apply([origDevA], { username: 'system' }, {
        org: orgId.toString(),
        newDevice: newDevA
      });

      expect(mockTunnelsUpdateMany).not.toHaveBeenCalled();
      expect(mockAddJob).not.toHaveBeenCalled();
    });

  it('R2: does not queue conflicting rebuild or clear concurrent reprovision lock ' +
     'acquired after initial read',
  async () => {
    const origIfcA = makeWanIfc(ifcAId, '192.168.100.171', '129.203.198.205', '51000');
    const origIfcB = makeWanIfc(ifcBId, '192.168.100.155', '116.147.67.118', '51001');
    const origDevA = makeDevice(devAId, 'x4-machine', origIfcA);
    const origDevB = makeDevice(devBId, 'x1-machine', origIfcB);
    const newDevA = makeDevice(devAId, 'x4-machine', {
      ...origIfcA,
      PublicIP: '129.203.198.206',
      PublicPort: '52000'
    });

    // Initial read sees pendingTunnelModification=false, endpointReprovision=null
    setupDbTunnel(newDevA, origDevB, { usePrivateEndpoints: false });

    // Live DB transitions concurrently to active reprovision lock before modifyDevice runs
    const liveDbTunnel = {
      _id: tunnelId.toString(),
      org: orgId.toString(),
      pendingTunnelModification: true,
      endpointReprovision: { state: 'preparing', operationId: 'concurrent-reprov-1' }
    };

    const matchesLive = (filter) => {
      if (filter.pendingTunnelModification?.$ne === true &&
          liveDbTunnel.pendingTunnelModification === true) {
        return false;
      }
      if (filter.pendingTunnelModification === true &&
          liveDbTunnel.pendingTunnelModification !== true) {
        return false;
      }
      const nin = filter['endpointReprovision.state']?.$nin;
      if (Array.isArray(nin) && nin.includes(liveDbTunnel.endpointReprovision?.state)) {
        return false;
      }
      return true;
    };

    mockTunnelsUpdateMany.mockImplementation(async (filter, update) => {
      if (!matchesLive(filter)) {
        return { matchedCount: 0, modifiedCount: 0 };
      }
      if (update.$set && 'pendingTunnelModification' in update.$set) {
        liveDbTunnel.pendingTunnelModification = update.$set.pendingTunnelModification;
      }
      return { matchedCount: 1, modifiedCount: 1 };
    });

    await modifyDevice.apply([origDevA], { username: 'tester' }, {
      org: orgId.toString(),
      newDevice: newDevA
    });

    // Concurrent reprovision lock MUST remain true and NO conflicting tunnel rebuild jobs queued
    expect(liveDbTunnel.pendingTunnelModification).toBe(true);
    expect(mockAddJob).not.toHaveBeenCalled();

    // Verify release call (if ever invoked) guards against ACTIVE_REPROVISION_STATES
    for (const [filter, update] of mockTunnelsUpdateMany.mock.calls) {
      if (update.$set?.pendingTunnelModification === false) {
        expect(filter['endpointReprovision.state']?.$nin).toContain('preparing');
        expect(filter['endpointReprovision.state']?.$nin).toContain('queued');
      }
    }
  });

  it('F2: per-invocation lock ownership token prevents stale finally release from clearing ' +
     'a reacquired lock owned by another invocation',
  async () => {
    const origIfcA = makeWanIfc(ifcAId, '192.168.100.171', '129.203.198.205', '51000');
    const origIfcB = makeWanIfc(ifcBId, '192.168.100.155', '116.147.67.118', '51001');
    const origDevA = makeDevice(devAId, 'x4-machine', origIfcA);
    const origDevB = makeDevice(devBId, 'x1-machine', origIfcB);
    const newDevA = makeDevice(devAId, 'x4-machine', {
      ...origIfcA,
      PublicIP: '129.203.198.206',
      PublicPort: '52000'
    });

    setupDbTunnel(newDevA, origDevB, { usePrivateEndpoints: false });

    const liveDbTunnel = {
      _id: tunnelId.toString(),
      org: orgId.toString(),
      pendingTunnelModification: false,
      pendingTunnelModificationToken: null,
      endpointReprovision: null
    };

    const matchesLive = (filter) => {
      if (filter.pendingTunnelModification?.$ne === true &&
          liveDbTunnel.pendingTunnelModification === true) {
        return false;
      }
      if (filter.pendingTunnelModification === true &&
          liveDbTunnel.pendingTunnelModification !== true) {
        return false;
      }
      if ('pendingTunnelModificationToken' in filter &&
          filter.pendingTunnelModificationToken !== liveDbTunnel.pendingTunnelModificationToken) {
        return false;
      }
      const nin = filter['endpointReprovision.state']?.$nin;
      if (Array.isArray(nin) && nin.includes(liveDbTunnel.endpointReprovision?.state)) {
        return false;
      }
      return true;
    };

    mockTunnelsUpdateMany.mockImplementation(async (filter, update) => {
      if (!matchesLive(filter)) {
        return { matchedCount: 0, modifiedCount: 0 };
      }
      if (update.$set) {
        Object.assign(liveDbTunnel, update.$set);
      }
      return { matchedCount: 1, modifiedCount: 1 };
    });

    // While Invocation 1 is queueing jobs, simulate external lock recovery + Invocation 2
    // reacquiring the lock with its own ownership token (non-reprovision state).
    const otherOwnerToken = 'invocation-2-owner-token';
    mockAddJob.mockImplementationOnce(async (machineId, username, oId, data, response) => {
      // Invocation 1 must have persisted a non-empty ownership token on acquire
      expect(typeof liveDbTunnel.pendingTunnelModificationToken).toBe('string');
      expect(liveDbTunnel.pendingTunnelModificationToken.length).toBeGreaterThan(0);

      // Simulate reacquire by another owner before Invocation 1 reaches finally
      liveDbTunnel.pendingTunnelModification = true;
      liveDbTunnel.pendingTunnelModificationToken = otherOwnerToken;
      return { id: `${machineId}-job-1`, machineId, data, response };
    });

    await modifyDevice.apply([origDevA], { username: 'tester' }, {
      org: orgId.toString(),
      newDevice: newDevA
    });

    // Invocation 1's finally MUST NOT have cleared Invocation 2's lock or token!
    expect(liveDbTunnel.pendingTunnelModification).toBe(true);
    expect(liveDbTunnel.pendingTunnelModificationToken).toBe(otherOwnerToken);

    // Verify release filter explicitly included Invocation 1's own token
    const releaseCall = mockTunnelsUpdateMany.mock.calls.find(
      ([, upd]) => upd.$set?.pendingTunnelModification === false
    );
    expect(releaseCall).toBeDefined();
    expect(releaseCall[0].pendingTunnelModificationToken).toBeTruthy();
    expect(releaseCall[0].pendingTunnelModificationToken).not.toBe(otherOwnerToken);
  });
});
