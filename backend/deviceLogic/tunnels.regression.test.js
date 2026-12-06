jest.mock('../configs', () => () => ({
  get: name => ({ agentApiVersion: '6.0.0', tunnelPort: 4789 })[name]
}));
jest.mock('../models/organizations', () => ({ findById: jest.fn() }));
jest.mock('../models/tunnels', () => ({
  bulkWrite: jest.fn(),
  find: jest.fn(),
  findOneAndUpdate: jest.fn()
}));
jest.mock('../models/tunnelids', () => ({}));
jest.mock('../models/devices', () => ({ devices: {} }));
jest.mock('./IKEv2', () => ({}));
jest.mock('./events/eventReasons', () => ({}));
jest.mock('./publicAddressLimiter', () => ({}));
jest.mock('../utils/deviceQueue', () => () => ({}));
jest.mock('../models/peers', () => ({}));
jest.mock('../logging/logging', () => () => ({
  error: jest.fn(),
  info: jest.fn(),
  warn: jest.fn()
}));
jest.mock('./jobParameters', () => ({}));
jest.mock('../notifications/notifications', () => () => ({
  resolveNotificationsOfDeletedTunnels: jest.fn()
}));
jest.mock('../models/validators', () => ({}));
jest.mock('../utils/filterUtils', () => ({}));

const organizations = require('../models/organizations');
const tunnelsModel = require('../models/tunnels');
const { generateRandomKeys } = require('../utils/tunnelUtils');
const { apply, prepareTunnelAddJob } = require('./tunnels');

const org = { _id: 'org-id', tunnelRange: '10.100.0.0/16', vxlanPort: 4789 };
const makeTunnel = agent => ({
  num: 1,
  deviceA: { versions: { agent: '6.6.0' } },
  deviceB: { versions: { agent } },
  interfaceA: { IPv4: '192.0.2.1' },
  interfaceB: { IPv4: '192.0.2.2' },
  encryptionMethod: 'psk'
});

describe('PSK tunnel keys', () => {
  it('generates 16-byte crypto and live-parity 16-byte integrity keys as lowercase hex', () => {
    const keys = generateRandomKeys();
    expect(Object.keys(keys).sort()).toEqual(['key1', 'key2', 'key3', 'key4']);
    // Assert booleans so a failing check never prints generated key material.
    expect(/^[0-9a-f]{32}$/.test(keys.key1)).toBe(true);
    expect(/^[0-9a-f]{32}$/.test(keys.key2)).toBe(true);
    expect(/^[0-9a-f]{32}$/.test(keys.key3)).toBe(true);
    expect(/^[0-9a-f]{32}$/.test(keys.key4)).toBe(true);
  });

  it.each([
    ['6.5.0', [3, 4], [1, 2]],
    ['5.4.0', [3, 4], [1, 2]],
    ['2.0.0', [1, 2], [3, 4]]
  ])('maps both directional SAs for agent B %s', async (agent, localB, remoteB) => {
    const tunnel = makeTunnel(agent);
    // Use fixed, distinct values so failures show only test data.
    tunnel.tunnelKeys = {
      key1: 'a'.repeat(32),
      key2: 'b'.repeat(64),
      key3: 'c'.repeat(32),
      key4: 'd'.repeat(64)
    };
    const [[taskA], [taskB]] = await prepareTunnelAddJob(tunnel, org, false, true);
    const expectedSa = (spi, [crypto, integrity]) => ({
      spi,
      'crypto-key': tunnel.tunnelKeys['key' + crypto],
      'integr-key': tunnel.tunnelKeys['key' + integrity],
      'crypto-alg': 'aes-cbc-128',
      'integr-alg': 'sha-256-128'
    });
    expect(taskA.params.ipsec).toEqual({
      'local-sa': expectedSa(4, [1, 2]),
      'remote-sa': expectedSa(5, [3, 4])
    });
    expect(taskB.params.ipsec).toEqual({
      'local-sa': expectedSa(5, localB),
      'remote-sa': expectedSa(4, remoteB)
    });
  });

  it('reuses stored legacy keys when preparing an existing tunnel', async () => {
    const tunnel = makeTunnel('6.5.0');
    tunnel.tunnelKeys = {
      key1: 'a'.repeat(32),
      key2: 'b'.repeat(32),
      key3: 'c'.repeat(32),
      key4: 'd'.repeat(32)
    };
    const [[taskA], [taskB]] = await prepareTunnelAddJob(tunnel, org, false, true);
    expect(taskA.params.ipsec['local-sa']['integr-key']).toBe(tunnel.tunnelKeys.key2);
    expect(taskB.params.ipsec['local-sa']['integr-key']).toBe(tunnel.tunnelKeys.key4);
    expect(tunnelsModel.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe('tunnel deletion organization lookup', () => {
  const deleteTunnel = () => apply.applyTunnelDel([], { username: 'tester' }, {
    tunnels: { 'tunnel-id': true },
    org: org._id
  });

  beforeEach(() => {
    jest.clearAllMocks();
    const populate = jest.fn();
    // The static-route guard rejects before any write or queue operation.
    const rows = [{
      _id: 'tunnel-id',
      org: { _id: org._id },
      num: 1,
      deviceA: { staticroutes: [{ gateway: '10.100.0.4' }] }
    }];
    populate.mockImplementation(field => field === 'org' ? Promise.resolve(rows) : { populate });
    tunnelsModel.find.mockReturnValue({ populate });
  });

  const mockOrgFindById = result => {
    const lean = result instanceof Error
      ? jest.fn().mockRejectedValue(result)
      : jest.fn().mockResolvedValue(result);
    const select = jest.fn().mockReturnValue({ lean });
    organizations.findById.mockReturnValue({ select });
    return { select, lean };
  };

  it('loads a missing tunnel range and reports error message without stack', async () => {
    const { select } = mockOrgFindById(org);

    const result = await deleteTunnel();

    expect(organizations.findById).toHaveBeenCalledWith(org._id);
    expect(select).toHaveBeenCalledWith('_id tunnelRange');
    expect(result.status).toBe('partially completed');
    expect(result.message).toContain('Some static routes defined via removed tunnel');
    expect(result.message).not.toMatch(/\n\s+at /);
    expect(result.message).not.toContain('at delTunnel');
    expect(tunnelsModel.bulkWrite).not.toHaveBeenCalled();
  });

  it('propagates an organization lookup failure before any writes', async () => {
    const error = new Error('Organization lookup failed');
    const { select } = mockOrgFindById(error);

    await expect(deleteTunnel()).rejects.toBe(error);
    expect(organizations.findById).toHaveBeenCalledWith(org._id);
    expect(select).toHaveBeenCalledWith('_id tunnelRange');
    expect(tunnelsModel.bulkWrite).not.toHaveBeenCalled();
  });
});

describe('tunnel destination selection (fail-closed same-LAN opt-in)', () => {
  const meshKeys = {
    key1: '1'.repeat(32),
    key2: '2'.repeat(32),
    key3: '3'.repeat(32),
    key4: '4'.repeat(32)
  };

  const makeWan = (ipv4, publicIp, overrides = {}) => ({
    devId: 'pci:00:03.0',
    IPv4: ipv4,
    IPv4Mask: '24',
    gateway: '192.168.100.1',
    PublicIP: publicIp,
    PublicPort: '51478',
    useFixedPublicPort: false,
    ...overrides
  });

  const makePairTunnel = (ifcA, ifcB, advancedOptions = {}) => ({
    num: 10,
    deviceA: { versions: { agent: '6.6.0' } },
    deviceB: { versions: { agent: '6.6.0' } },
    interfaceA: ifcA,
    interfaceB: ifcB,
    encryptionMethod: 'psk',
    tunnelKeys: { ...meshKeys },
    advancedOptions
  });

  it('preserves private-IP selection for working X1-X3 mesh sharing one PublicIP', async () => {
    const x1 = makeWan('192.168.100.155', '116.147.67.118');
    const x2 = makeWan('192.168.100.113', '116.147.67.118');
    const [[taskA], [taskB]] = await prepareTunnelAddJob(makePairTunnel(x1, x2), org, false, true);

    expect(taskA.params.dst).toBe('192.168.100.113');
    expect(taskB.params.dst).toBe('192.168.100.155');
    expect(taskA.params.dstPort).toBe(4789);
    expect(taskB.params.dstPort).toBe(4789);
    expect(taskA.params.ipsec['local-sa']['integr-key']).toBe(meshKeys.key2);
    expect(taskB.params.ipsec['local-sa']['integr-key']).toBe(meshKeys.key4);
  });

  it('fails closed to PublicIP by default for overlapping RFC1918 WANs', async () => {
    const siteA = makeWan('192.168.100.155', '116.147.67.118');
    const siteB = makeWan('192.168.100.171', '129.203.198.205');
    const [[taskA], [taskB]] = await prepareTunnelAddJob(
      makePairTunnel(siteA, siteB),
      org,
      false,
      true
    );

    expect(taskA.params.dst).toBe('129.203.198.205');
    expect(taskB.params.dst).toBe('116.147.67.118');
    expect(taskA.params.dstPort).toBe('51478');
    expect(taskB.params.dstPort).toBe('51478');
  });

  it('selects individual private peer IPs and org vxlanPort for X4<->X1/X2/X3 with org CIDR opt-in',
    async () => {
      const optInOrg = { ...org, directLanTunnelSubnets: ['192.168.100.0/24'] };
      const x4 = makeWan('192.168.100.171', '129.203.198.205');
      const peers = [
        makeWan('192.168.100.155', '116.147.67.118'),
        makeWan('192.168.100.113', '116.147.67.118'),
        makeWan('192.168.100.175', '116.147.67.118')
      ];

      const x4Destinations = [];
      for (const peerWan of peers) {
        const [[taskPeer], [taskX4]] = await prepareTunnelAddJob(
          makePairTunnel(peerWan, x4),
          optInOrg,
          false,
          true
        );
        expect(taskPeer.params.dst).toBe('192.168.100.171');
        expect(taskPeer.params.dstPort).toBe(4789);
        expect(taskX4.params.dst).toBe(peerWan.IPv4);
        expect(taskX4.params.dstPort).toBe(4789);
        expect(taskX4.params.ipsec['local-sa']['crypto-key']).toBe(meshKeys.key3);
        expect(taskX4.params.ipsec['local-sa']['integr-key']).toBe(meshKeys.key4);
        x4Destinations.push(taskX4.params.dst);
      }

      expect(x4Destinations).toEqual([
        '192.168.100.155',
        '192.168.100.113',
        '192.168.100.175'
      ]);
    });

  it('keeps non-listed RFC1918 subnets on PublicIP even when another subnet is opted in',
    async () => {
      const optInOrg = { ...org, directLanTunnelSubnets: ['192.168.100.0/24'] };
      const branchA = makeWan('192.168.1.10', '198.51.100.10', { gateway: '192.168.1.1' });
      const branchB = makeWan('192.168.1.20', '203.0.113.20', { gateway: '192.168.1.1' });
      const [[taskA], [taskB]] = await prepareTunnelAddJob(
        makePairTunnel(branchA, branchB),
        optInOrg,
        false,
        true
      );

      expect(taskA.params.dst).toBe('203.0.113.20');
      expect(taskB.params.dst).toBe('198.51.100.10');
    });

  it('supports explicit per-tunnel pair opt-in without enabling other pairs', async () => {
    const x1 = makeWan('192.168.100.155', '116.147.67.118');
    const x4 = makeWan('192.168.100.171', '129.203.198.205');
    const remote = makeWan('192.168.100.199', '203.0.113.99');

    const [[taskX1], [taskX4]] = await prepareTunnelAddJob(
      makePairTunnel(x1, x4, { usePrivateEndpoints: true }),
      org,
      false,
      true
    );
    expect(taskX1.params.dst).toBe('192.168.100.171');
    expect(taskX4.params.dst).toBe('192.168.100.155');
    expect(taskX1.params.dstPort).toBe(4789);
    expect(taskX4.params.dstPort).toBe(4789);

    const [[taskX1Remote], [taskRemote]] = await prepareTunnelAddJob(
      makePairTunnel(x1, remote, { usePrivateEndpoints: false }),
      org,
      false,
      true
    );
    expect(taskX1Remote.params.dst).toBe('203.0.113.99');
    expect(taskRemote.params.dst).toBe('116.147.67.118');
  });

  it('fails closed even when opted in if gateways, masks, subnets, or host IPs do not match',
    async () => {
      const optInOrg = { ...org, directLanTunnelSubnets: ['192.168.100.0/24'] };
      const cases = [
        [
          makeWan('192.168.100.155', '116.147.67.118', { gateway: '192.168.100.1' }),
          makeWan('192.168.100.171', '129.203.198.205', { gateway: '192.168.100.254' })
        ],
        [
          makeWan('192.168.100.155', '116.147.67.118', { gateway: '' }),
          makeWan('192.168.100.171', '129.203.198.205', { gateway: '' })
        ],
        [
          makeWan('192.168.100.155', '116.147.67.118', { IPv4Mask: '24' }),
          makeWan('192.168.100.171', '129.203.198.205', { IPv4Mask: '25' })
        ],
        [
          makeWan('192.168.100.155', '116.147.67.118'),
          makeWan('192.168.100.155', '129.203.198.205')
        ]
      ];

      for (const [ifcA, ifcB] of cases) {
        const [[taskA], [taskB]] = await prepareTunnelAddJob(
          makePairTunnel(ifcA, ifcB, { usePrivateEndpoints: true }),
          optInOrg,
          false,
          true
        );
        expect(taskA.params.dst).toBe('129.203.198.205');
        expect(taskB.params.dst).toBe('116.147.67.118');
      }
    });
});
