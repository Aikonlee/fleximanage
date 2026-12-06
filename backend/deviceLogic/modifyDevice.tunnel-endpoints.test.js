jest.mock('../configs', () => () => ({
  get: name => ({ kuePrefix: 'testq', redisUrl: 'redis://127.0.0.1:6379' })[name]
}));
const mockAddJob = jest.fn(async () => ({ id: 1 }));
jest.mock('../utils/deviceQueue', () => () => ({ addJob: mockAddJob }));
const mockPrepareTunnelAddJob = jest.fn(async () => [
  [{ entity: 'agent', message: 'add-tunnel', params: { 'tunnel-id': 10 } }],
  [{ entity: 'agent', message: 'add-tunnel', params: { 'tunnel-id': 10 } }]
]);
const mockPrepareTunnelRemoveJob = jest.fn(async () => [
  [{ entity: 'agent', message: 'remove-tunnel', params: { 'tunnel-id': 10 } }],
  [{ entity: 'agent', message: 'remove-tunnel', params: { 'tunnel-id': 10 } }]
]);
jest.mock('./tunnels', () => ({
  prepareTunnelAddJob: mockPrepareTunnelAddJob,
  prepareTunnelRemoveJob: mockPrepareTunnelRemoveJob
}));
jest.mock('./validators', () => ({
  validateModifyDeviceMsg: jest.fn(() => ({ valid: true })),
  validateDhcpConfig: jest.fn(() => ({ valid: true }))
}));
const mockTunnelsFind = jest.fn();
const mockTunnelsUpdateMany = jest.fn(async () => ({}));
jest.mock('../models/tunnels', () => ({
  find: mockTunnelsFind,
  updateMany: mockTunnelsUpdateMany
}));
jest.mock('../models/devices', () => ({
  devices: {
    updateOne: jest.fn(async () => ({}))
  }
}));
jest.mock('../models/vrrp', () => ({
  find: jest.fn(() => ({
    populate: () => ({
      lean: jest.fn(async () => [])
    })
  }))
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

const modifyDevice = require('./modifyDevice');

describe('modifyDevice local tunnel rebuild guard with explicit same-LAN opt-in', () => {
  const ifcAId = '507f1f77bcf86cd799439011';
  const ifcBId = '507f1f77bcf86cd799439012';
  const devAId = '507f1f77bcf86cd799439021';
  const devBId = '507f1f77bcf86cd799439022';

  const makeDevice = (id, machineId, ifc) => ({
    _id: id,
    machineId,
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
    devId: 'pci:00:03.0',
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

  const setupTunnelQuery = (origDevA, origDevB, tunnelOrg, advancedOptions = {}) => {
    const tunnel = {
      _id: '507f1f77bcf86cd799439031',
      num: 10,
      org: tunnelOrg,
      deviceA: origDevA,
      deviceB: origDevB,
      interfaceA: ifcAId,
      interfaceB: ifcBId,
      peer: null,
      pendingTunnelModification: false,
      advancedOptions
    };
    mockTunnelsFind.mockReturnValue({
      populate: jest.fn().mockResolvedValue([tunnel])
    });
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('skips tunnel rebuild on STUN PublicIP/PublicPort churn when org CIDR opt-in keeps pair local',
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

      setupTunnelQuery(origDevA, origDevB, {
        _id: 'org-1',
        directLanTunnelSubnets: ['192.168.100.0/24']
      });

      const res = await modifyDevice.apply([origDevA], { username: 'tester' }, {
        org: 'org-1',
        newDevice: newDevA
      });

      expect(res.ids).toEqual([]);
      expect(res.tasks[devAId]).toEqual([]);
      expect(mockAddJob).not.toHaveBeenCalled();
      expect(mockTunnelsUpdateMany).not.toHaveBeenCalled();
    });

  it('still rebuilds tunnel on PublicIP churn when org has no explicit opt-in (fail-closed)',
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

      setupTunnelQuery(origDevA, origDevB, {
        _id: 'org-1',
        directLanTunnelSubnets: []
      });

      await modifyDevice.apply([origDevA], { username: 'tester' }, {
        org: 'org-1',
        newDevice: newDevA
      });

      expect(mockTunnelsUpdateMany).toHaveBeenCalled();
      expect(mockAddJob).toHaveBeenCalled();
    });

  it('rebuilds tunnel if gateway changes off the shared LAN gateway on an opted-in pair',
    async () => {
      const origIfcA = makeWanIfc(ifcAId, '192.168.100.171', '129.203.198.205', '51000');
      const origIfcB = makeWanIfc(ifcBId, '192.168.100.155', '116.147.67.118', '51001');
      const origDevA = makeDevice(devAId, 'x4-machine', origIfcA);
      const origDevB = makeDevice(devBId, 'x1-machine', origIfcB);
      const newDevA = makeDevice(devAId, 'x4-machine', {
        ...origIfcA,
        gateway: '192.168.100.254'
      });

      setupTunnelQuery(origDevA, origDevB, {
        _id: 'org-1',
        directLanTunnelSubnets: ['192.168.100.0/24']
      });

      await modifyDevice.apply([origDevA], { username: 'tester' }, {
        org: 'org-1',
        newDevice: newDevA
      });

      expect(mockTunnelsUpdateMany).toHaveBeenCalled();
      expect(mockAddJob).toHaveBeenCalled();
    });
});
