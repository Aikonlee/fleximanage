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
