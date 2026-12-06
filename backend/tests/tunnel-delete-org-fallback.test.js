/** @jest-environment node */
'use strict';

// Isolated: every database/queue/logger/service import of deviceLogic/tunnels.js
// is mocked. No Mongo/Redis connection and no .env loading takes place.
jest.mock('../configs', () => () => ({ get: () => undefined }));
jest.mock('../models/organizations', () => ({ findById: jest.fn() }));
jest.mock('../models/tunnels', () => ({ find: jest.fn(), bulkWrite: jest.fn() }));
jest.mock('../models/tunnelids', () => ({}));
jest.mock('../models/devices', () => ({ devices: {} }));
jest.mock('../models/peers', () => ({}));
jest.mock('../models/validators', () => ({ validateOSPFArea: jest.fn() }));
jest.mock('../utils/deviceQueue', () => () => ({}));
jest.mock('../logging/logging', () => () => mockLogger);
jest.mock('../notifications/notifications', () => () => ({
  resolveNotificationsOfDeletedTunnels: jest.fn().mockResolvedValue()
}));
jest.mock('../periodic/deviceStatus', () => () => ({ clearTunnelStatus: jest.fn() }));
jest.mock('../periodic/statusesInDb', () => () => ({}));
jest.mock('../deviceLogic/IKEv2', () => ({ validateIKEv2: jest.fn() }));
jest.mock('../deviceLogic/events/eventReasons', () => ({
  pendingTypes: {}, getReason: jest.fn()
}));
jest.mock('../deviceLogic/publicAddressLimiter', () => ({}));
jest.mock('../deviceLogic/jobParameters', () => ({ transformBGP: jest.fn() }));

// eslint-disable-next-line no-var
var mockLogger = {
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn()
};

const orgModel = require('../models/organizations');
const tunnelsModel = require('../models/tunnels');
const { apply } = require('../deviceLogic/tunnels');

const ORG_ID = '64b000000000000000000001';
const OTHER_ORG_ID = '64b000000000000000000002';
const RANGE = '10.100.0.0/16';
const SECRET = 'deadbeefdeadbeefdeadbeefdeadbeef';

const makeTunnel = (over = {}) => ({
  _id: 'tun1',
  num: 1,
  isPending: true, // skips sending jobs; tunnel is still marked inactive in the DB
  deviceA: { machineId: 'A', staticroutes: [] },
  deviceB: { machineId: 'B', staticroutes: [] },
  peer: null,
  org: { _id: ORG_ID, tunnelRange: RANGE },
  tunnelKeys: { key1: SECRET },
  ...over
});

const mockFindResult = (tunnels) => {
  const q = {
    populate: jest.fn(() => q),
    then: (res, rej) => Promise.resolve(tunnels).then(res, rej)
  };
  tunnelsModel.find.mockReturnValue(q);
};

const mockOrgQuery = (result) => {
  const q = { select: jest.fn(() => q), lean: jest.fn() };
  if (result instanceof Error) q.lean.mockRejectedValue(result);
  else q.lean.mockResolvedValue(result);
  orgModel.findById.mockReturnValue(q);
  return q;
};

const run = (tunnel, data = {}) => {
  mockFindResult([tunnel]);
  return apply.applyTunnelDel(
    [{}],
    { username: 'tester' },
    { tunnels: { tun1: {} }, org: ORG_ID, ...data }
  );
};

beforeEach(() => {
  jest.clearAllMocks();
  tunnelsModel.bulkWrite.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
});

describe('applyTunnelDel organization resolution', () => {
  test('valid populated org is retained and no org query is made', async () => {
    const res = await run(makeTunnel());
    expect(orgModel.findById).not.toHaveBeenCalled();
    expect(tunnelsModel.bulkWrite).toHaveBeenCalledTimes(1);
    const [ops] = tunnelsModel.bulkWrite.mock.calls[0];
    expect(ops[0].updateOne.filter).toEqual(expect.objectContaining({ _id: 'tun1', org: ORG_ID }));
    expect(ops[0].updateOne.update.$set.tunnelKeys).toBeNull();
    expect(ops[0].updateOne.update.$set.endpointReprovision).toBeNull();
    expect(ops[0].updateOne.update.$inc.lifecycleGeneration).toBe(1);
    expect(res.message).toContain('Tunnel was in pending state');
  });

  test('populated org without tunnelRange falls back to findById(request org)', async () => {
    const q = mockOrgQuery({ _id: ORG_ID, tunnelRange: RANGE });
    await run(makeTunnel({ org: { _id: ORG_ID } }));
    expect(orgModel.findById).toHaveBeenCalledWith(ORG_ID);
    expect(q.select).toHaveBeenCalledWith('_id tunnelRange');
    const [ops] = tunnelsModel.bulkWrite.mock.calls[0];
    expect(ops[0].updateOne.filter.org).toBe(ORG_ID);
  });

  test('unpopulated (null) org falls back to findById(request org)', async () => {
    mockOrgQuery({ _id: ORG_ID, tunnelRange: RANGE });
    await run(makeTunnel({ org: null }));
    expect(orgModel.findById).toHaveBeenCalledWith(ORG_ID);
    expect(tunnelsModel.bulkWrite).toHaveBeenCalledTimes(1);
  });

  test('org id is taken from the request, not from tunnel data', async () => {
    mockOrgQuery({ _id: ORG_ID, tunnelRange: RANGE });
    await run(makeTunnel({ org: { _id: OTHER_ORG_ID } }));
    expect(orgModel.findById).toHaveBeenCalledTimes(1);
    expect(orgModel.findById).toHaveBeenCalledWith(ORG_ID);
    expect(orgModel.findById).not.toHaveBeenCalledWith(OTHER_ORG_ID);
  });

  test('populated org of a different organization is not trusted', async () => {
    mockOrgQuery({ _id: ORG_ID, tunnelRange: RANGE });
    await run(makeTunnel({ org: { _id: OTHER_ORG_ID, tunnelRange: '10.200.0.0/16' } }));
    const [ops] = tunnelsModel.bulkWrite.mock.calls[0];
    expect(ops[0].updateOne.filter.org).toBe(ORG_ID);
  });

  test('query failure is propagated unchanged and nothing is modified', async () => {
    const failure = new Error('db unavailable');
    mockOrgQuery(failure);
    await expect(run(makeTunnel({ org: { _id: ORG_ID } }))).rejects.toBe(failure);
    expect(tunnelsModel.bulkWrite).not.toHaveBeenCalled();
    const logged = JSON.stringify(mockLogger.error.mock.calls);
    expect(logged).toContain('db unavailable');
    expect(logged).not.toContain('stack');
  });

  test('missing organization record is rejected safely', async () => {
    mockOrgQuery(null);
    await expect(run(makeTunnel({ org: null })))
      .rejects.toThrow('Organization not found or invalid');
    expect(tunnelsModel.bulkWrite).not.toHaveBeenCalled();
  });

  test.each([
    ['no tunnelRange', { _id: ORG_ID }],
    ['empty tunnelRange', { _id: ORG_ID, tunnelRange: '' }],
    ['non-string tunnelRange', { _id: ORG_ID, tunnelRange: 5 }],
    ['mismatched _id', { _id: OTHER_ORG_ID, tunnelRange: RANGE }]
  ])('unusable fetched organization (%s) is rejected', async (_n, fetched) => {
    mockOrgQuery(fetched);
    await expect(run(makeTunnel({ org: null })))
      .rejects.toThrow('Organization not found or invalid');
    expect(tunnelsModel.bulkWrite).not.toHaveBeenCalled();
  });

  test('missing request org id is rejected without any org query', async () => {
    await expect(run(makeTunnel({ org: null }), { org: undefined }))
      .rejects.toThrow('Organization is not specified');
    expect(orgModel.findById).not.toHaveBeenCalled();
    expect(tunnelsModel.bulkWrite).not.toHaveBeenCalled();
  });

  test('pre-existing "tunnels not found" error is preserved', async () => {
    mockFindResult([]);
    await expect(apply.applyTunnelDel([{}], { username: 't' },
      { tunnels: { tun1: {} }, org: ORG_ID }))
      .rejects.toThrow('Some tunnels were not found, try refresh and delete again');
  });
});

describe('applyTunnelDel error confidentiality', () => {
  test('per-tunnel failure returns message only: no stack frames, no logged stack', async () => {
    // static route via tunnel (num 1 => ip1 10.100.0.4) makes delTunnel throw
    const tunnel = makeTunnel({
      deviceA: { machineId: 'A', staticroutes: [{ gateway: '10.100.0.4' }] }
    });
    const res = await run(tunnel);
    expect(res.message).toContain('Some static routes defined via removed tunnel');
    expect(res.message).not.toMatch(/\n\s+at /);
    expect(res.message).not.toContain('tunnels.js');
    expect(res.message).not.toContain(SECRET);
    const logged = JSON.stringify([...mockLogger.error.mock.calls, ...mockLogger.warn.mock.calls]);
    expect(logged).not.toContain('"stack"');
    expect(logged).not.toContain(SECRET);
  });
});
