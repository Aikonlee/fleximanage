/** @jest-environment node */
jest.mock('../models/vrrp', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  create: jest.fn()
}));
jest.mock('../models/devices', () => ({ devices: { find: jest.fn() } }));
jest.mock('../deviceLogic/vrrp', () => ({ queue: jest.fn() }));
jest.mock('../utils/membershipUtils', () => ({
  getAccessTokenOrgList: jest.fn(async (user, org) => [org])
}));
jest.mock('../logging/logging', () => () => ({ error: jest.fn() }));
jest.mock('../periodic/deviceStatus', () => () => ({}));
jest.mock('../utils/cidr', () => ({ overlap: () => true }));
jest.mock('../deviceLogic/validators', () => ({ isLocalOrBroadcastAddress: () => false }));
jest.mock('../utils/networks', () => ({}));
jest.mock('../versioning', () => ({}));

const Vrrp = require('../models/vrrp');
const { devices } = require('../models/devices');
const { queue } = require('../deviceLogic/vrrp');
const VrrpService = require('../services/VrrpService');

const org = 'org1';
const id = 'group1';
const user = { name: 'admin' };
const member = { _id: 'member1', device: 'router1', interface: 'lan1', priority: 100 };
const group = {
  org,
  virtualRouterId: 42,
  virtualIp: '192.168.1.10',
  acceptMode: false,
  devices: [member]
};
const original = { ...group, _id: id, devices: [{ ...member, jobStatus: 'complete' }] };
const other = { ...group, _id: 'group2', virtualRouterId: 43 };

const query = result => ({
  populate () { return this; },
  lean: async () => result
});

beforeEach(() => {
  jest.clearAllMocks();
  devices.find.mockReturnValue(query([{
    _id: member.device,
    interfaces: [{
      devId: member.interface, isAssigned: true, type: 'LAN', IPv4: '192.168.1.1', IPv4Mask: 24
    }]
  }]));
  Vrrp.findOne.mockReturnValue(query(original));
  Vrrp.find.mockImplementation(filter => query(
    [original, other].filter(g => g.org === filter.org && g._id !== filter._id?.$ne)
  ));
  Vrrp.findOneAndUpdate.mockImplementation((filter, update) => query({ ...original, ...update }));
  queue.mockResolvedValue({ ids: ['job1'], reasons: [] });
});

test('PUT excludes its own VRID and interface and dispatches the changed group', async () => {
  let queuedGroup;
  queue.mockImplementationOnce(async (orig, updated) => {
    queuedGroup = { ...updated };
    return { ids: ['job1'], reasons: [] };
  });
  const changes = { acceptMode: true, devices: [{ ...member, priority: 150 }] };
  const result = await VrrpService.vrrpIdPUT({ id, ...group, ...changes }, { user });

  expect(Vrrp.find).toHaveBeenCalledWith({ org, _id: { $ne: id } });
  expect(result.code).toBe(200);
  expect(queue).toHaveBeenCalledWith(original, expect.objectContaining({ _id: id }), org, user);
  expect(queuedGroup).toEqual({
    ...original, acceptMode: true, devices: [{ ...original.devices[0], priority: 150 }]
  });
});

test('PUT preserves the stored job status for a matching member ID', async () => {
  await VrrpService.vrrpIdPUT({
    id, ...group, devices: [{ ...member, jobStatus: 'pending' }]
  }, { user });

  expect(Vrrp.findOneAndUpdate).toHaveBeenCalledWith(
    { _id: id }, expect.objectContaining({ devices: original.devices }), expect.any(Object)
  );
});

test('PUT rejects another group’s VRID on the same interface', async () => {
  const result = await VrrpService.vrrpIdPUT({ id, ...group, virtualRouterId: 43 }, { user });

  expect(result.error).toBe('Virtual Router ID 43 already exists in your organization');
  expect(Vrrp.findOneAndUpdate).not.toHaveBeenCalled();
  expect(queue).not.toHaveBeenCalled();
});

test('POST checks every group in the organization for duplicate VRIDs', async () => {
  const result = await VrrpService.vrrpPOST(group, { user });

  expect(Vrrp.find).toHaveBeenCalledWith({ org });
  expect(result.error).toBe('Virtual Router ID 42 already exists in your organization');
  expect(Vrrp.create).not.toHaveBeenCalled();
  expect(queue).not.toHaveBeenCalled();
});
