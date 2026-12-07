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
const mockAddJob = jest.fn(async (machineId) => ({
  id: `job-${machineId}`,
  data: { message: { tasks: [{ params: { 'tunnel-id': 1 } }] } }
}));
jest.mock('../utils/deviceQueue', () => () => ({ addJob: mockAddJob }));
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

describe('applyTunnelDel bulkWrite CAS mismatch fail-closed', () => {
  const makeActiveTunnel = (over = {}) => makeTunnel({
    isPending: false,
    isActive: true,
    advancedOptions: { routing: 'ospf' },
    interfaceA: 'ifcA1',
    interfaceB: 'ifcB1',
    deviceA: {
      _id: 'devA1',
      machineId: 'A',
      hostname: 'devA',
      staticroutes: [],
      interfaces: [{ _id: 'ifcA1', name: 'wan0' }]
    },
    deviceB: {
      _id: 'devB1',
      machineId: 'B',
      hostname: 'devB',
      staticroutes: [],
      interfaces: [{ _id: 'ifcB1', name: 'wan0' }]
    },
    ...over
  });

  test('R3: fails closed with zero remove jobs queued and exposes CAS mismatch on 0 modified',
    async () => {
      tunnelsModel.bulkWrite.mockResolvedValue({ matchedCount: 0, modifiedCount: 0 });
      const res = await run(makeActiveTunnel());

      expect(tunnelsModel.bulkWrite).toHaveBeenCalledTimes(1);
      expect(mockAddJob).not.toHaveBeenCalled();
      expect(res.ids).toEqual([]);
      expect(res.status).toBe('partially completed');
      expect(res.dbUpdate).toEqual({
        requested: 1,
        matchedCount: 0,
        modifiedCount: 0,
        casMismatch: true
      });
      expect(res.message).toContain('modification/reprovision');
    });

  test('R3: fails closed and propagates error without queuing remove jobs when bulkWrite throws',
    async () => {
      tunnelsModel.bulkWrite.mockRejectedValue(new Error('mongo write error'));
      await expect(run(makeActiveTunnel())).rejects.toThrow('mongo write error');
      expect(mockAddJob).not.toHaveBeenCalled();
    });

  test('F1-delete: queue failure during sendRemoveTunnelsJobs never leaves inactive tunnel ' +
       'and restores exact original doc, PSK keys, and lifecycleGeneration',
  async () => {
    const origKeys = {
      key1: '11'.repeat(16),
      key2: '22'.repeat(16),
      key3: '33'.repeat(16),
      key4: '44'.repeat(16)
    };
    const origEndReprov = { operationId: 'prev-op', state: 'completed', tunnelGeneration: 3 };
    const dbDoc = makeActiveTunnel({
      _id: 'tun1',
      isActive: true,
      deviceAconf: true,
      deviceBconf: true,
      status: 'up',
      pendingTunnelModification: false,
      pendingTunnelModificationToken: null,
      lifecycleGeneration: 3,
      tunnelKeys: { ...origKeys },
      endpointReprovision: { ...origEndReprov }
    });

    const matchesFilter = (doc, filter) => {
      for (const [k, v] of Object.entries(filter)) {
        const actual = k.split('.').reduce((a, p) => (a == null ? undefined : a[p]), doc);
        if (v && typeof v === 'object' && '$ne' in v) {
          if (actual === v.$ne) return false;
        } else if (v && typeof v === 'object' && '$nin' in v) {
          if (v.$nin.includes(actual)) return false;
        } else if (String(actual) !== String(v)) {
          return false;
        }
      }
      return true;
    };

    tunnelsModel.bulkWrite.mockImplementation(async (ops) => {
      let matchedCount = 0;
      let modifiedCount = 0;
      for (const op of ops) {
        if (op.updateOne && matchesFilter(dbDoc, op.updateOne.filter)) {
          if (op.updateOne.update.$set) {
            Object.assign(dbDoc, op.updateOne.update.$set);
          }
          if (op.updateOne.update.$inc) {
            for (const [k, d] of Object.entries(op.updateOne.update.$inc)) {
              dbDoc[k] = (dbDoc[k] ?? 0) + d;
            }
          }
          matchedCount += 1;
          modifiedCount += 1;
        }
      }
      return { matchedCount, modifiedCount };
    });

    mockAddJob.mockRejectedValueOnce(new Error('Redis ECONNREFUSED'));

    const res = await run({ ...dbDoc, tunnelKeys: { ...origKeys } });

    expect(res.status).not.toBe('completed');
    expect(res.ids).toEqual([]);
    expect(dbDoc.isActive).toBe(true);
    expect(dbDoc.deviceAconf).toBe(true);
    expect(dbDoc.deviceBconf).toBe(true);
    expect(dbDoc.status).toBe('up');
    expect(dbDoc.pendingTunnelModification).toBe(false);
    expect(dbDoc.pendingTunnelModificationToken).toBeNull();
    expect(dbDoc.lifecycleGeneration).toBe(3);
    expect(dbDoc.tunnelKeys).toEqual(origKeys);
    expect(dbDoc.endpointReprovision).toEqual(origEndReprov);
  });

  test('F1-delete: partial queue failure (deviceA queued, deviceB fails) preserves active ' +
       'doc/keys/generation and never reports completed',
  async () => {
    const origKeys = {
      key1: 'aa'.repeat(16),
      key2: 'bb'.repeat(16),
      key3: 'cc'.repeat(16),
      key4: 'dd'.repeat(16)
    };
    const dbDoc = makeActiveTunnel({
      _id: 'tun1',
      isActive: true,
      deviceAconf: true,
      deviceBconf: true,
      status: 'up',
      pendingTunnelModification: false,
      pendingTunnelModificationToken: null,
      lifecycleGeneration: 5,
      tunnelKeys: { ...origKeys },
      endpointReprovision: null
    });

    tunnelsModel.bulkWrite.mockImplementation(async (ops) => {
      for (const op of ops) {
        if (op.updateOne) {
          if (op.updateOne.update.$set) Object.assign(dbDoc, op.updateOne.update.$set);
          if (op.updateOne.update.$inc) {
            for (const [k, d] of Object.entries(op.updateOne.update.$inc)) {
              dbDoc[k] = (dbDoc[k] ?? 0) + d;
            }
          }
        }
      }
      return { matchedCount: ops.length, modifiedCount: ops.length };
    });

    mockAddJob
      .mockResolvedValueOnce({
        id: 'job-A',
        data: { message: { tasks: [{ params: { 'tunnel-id': 1 } }] } }
      })
      .mockRejectedValueOnce(new Error('Redis timeout on B'));

    const res = await run({ ...dbDoc, tunnelKeys: { ...origKeys } });

    expect(res.status).not.toBe('completed');
    expect(dbDoc.isActive).toBe(true);
    expect(dbDoc.lifecycleGeneration).toBe(5);
    expect(dbDoc.tunnelKeys).toEqual(origKeys);
    expect(dbDoc.pendingTunnelModification).toBe(false);
  });

  test('F1-delete: unverified rollback failure after queue failure fails closed loudly',
    async () => {
      let callIdx = 0;
      tunnelsModel.bulkWrite.mockImplementation(async (ops) => {
        callIdx += 1;
        if (callIdx === 1) return { matchedCount: ops.length, modifiedCount: ops.length };
        // Rollback CAS mismatch (0 modified)
        return { matchedCount: 0, modifiedCount: 0 };
      });
      mockAddJob.mockRejectedValueOnce(new Error('Redis down'));

      await expect(run(makeActiveTunnel())).rejects.toThrow(/rollback/i);
    });
});
