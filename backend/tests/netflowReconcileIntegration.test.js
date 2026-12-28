/** @jest-environment node */
jest.mock('../configs', () => { throw new Error('Unexpected config import'); });
jest.mock('../utils/deviceQueue', () => { throw new Error('Unexpected queue import'); });
jest.mock('../mongoConns.js', () => { throw new Error('Unexpected database import'); });

const { NetflowReconcileScheduler } = require('../periodic/netflowReconcile');
const { createNetflowReconciler } = require('../netflow/reconcile');

const now = new Date('2026-01-01T00:00:00.000Z');
const allowlist = [{ agentBuild: 'agent-1', vppBuild: 'vpp-1', version: 10 }];
const configure = {
  contract: 1,
  revision: 2,
  enabled: true,
  collectorIp: '192.0.2.10',
  collectorPort: 2055,
  version: 10,
  leaseUntil: '2026-01-01T00:01:50.000Z'
};
const snapshot = {
  revision: 2,
  enabled: true,
  collectorIp: '192.0.2.10',
  collectorPort: 2055,
  version: 10,
  leaseUntil: '2026-01-01T00:01:50.000Z'
};

function setup ({ connected = true, agentBuild = 'agent-1', mismatch = false } = {}) {
  const row = {
    _id: 'settings-1',
    org: 'org-1',
    device: 'device-1',
    revision: 2,
    enabled: true,
    collectorIp: '192.0.2.10',
    collectorPort: 2055,
    version: 10,
    state: 'pending',
    appliedRevision: 0,
    leaseUntil: null
  };
  const model = {
    findOne: jest.fn(async filter => (
      filter.org === row.org && filter.device === row.device ? { ...row } : null
    )),
    findOneAndUpdate: jest.fn(async (filter, update) => {
      if (filter._id !== row._id || filter.revision !== row.revision) return null;
      Object.assign(row, update.$set);
      return { ...row };
    }),
    find: jest.fn(() => ({
      lean: jest.fn(async () => [{
        org: row.org,
        device: row.device,
        revision: row.revision,
        enabled: row.enabled,
        state: row.state,
        appliedRevision: row.appliedRevision
      }])
    }))
  };
  const connections = {
    isConnected: jest.fn(() => connected),
    deviceSendMessage: jest.fn(async (org, machineId, request) => {
      if (request.message === 'get-device-info') {
        return {
          ok: 1,
          message: {
            netflow: {
              contract: 1,
              versions: [10],
              agentBuild,
              vppBuild: 'vpp-1'
            }
          }
        };
      }

      const actual = request.message === 'netflow.read' && mismatch
        ? { ...configure, collectorIp: '192.0.2.11' }
        : configure;
      return {
        ok: 1,
        message: {
          contract: 1,
          revision: 2,
          ok: true,
          errorCode: null,
          actual
        }
      };
    })
  };
  const devices = {
    findOne: jest.fn(() => ({
      lean: jest.fn(async () => ({ machineId: 'machine-1' }))
    }))
  };
  const scheduler = new NetflowReconcileScheduler({
    configs: () => ({ get: () => true }),
    model,
    devices,
    connections,
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    clock: () => now.getTime(),
    createReconciler: options => createNetflowReconciler({ ...options, allowlist })
  });
  return { scheduler, row, model, connections };
}

test('scheduler reconciles an accepted device through the real sender and reconciler', async () => {
  const { scheduler, row, connections } = setup();

  const summary = await scheduler.runTick();

  expect(connections.deviceSendMessage.mock.calls.map(([, , request]) => request)).toEqual([
    { entity: 'agent', message: 'get-device-info', params: {} },
    { entity: 'agent', message: 'netflow.configure', params: configure },
    {
      entity: 'agent',
      message: 'netflow.read',
      params: { contract: 1, revision: 2 }
    }
  ]);
  expect(row).toMatchObject({
    state: 'applied',
    appliedRevision: 2,
    dispatched: snapshot,
    observed: snapshot
  });
  expect(row.observed).toEqual(row.dispatched);
  expect(summary).toEqual({ total: 1, states: { applied: 1 }, errors: {} });
});

test('unsupported advertisement does not dispatch configure or read', async () => {
  const { scheduler, row, connections } = setup({ agentBuild: 'other' });

  const summary = await scheduler.runTick();

  expect(connections.deviceSendMessage.mock.calls.map(([, , request]) => request.message))
    .toEqual(['get-device-info']);
  expect(row).toMatchObject({ state: 'pending', errorCode: 'UNSUPPORTED', leaseUntil: null });
  expect(summary).toEqual({
    total: 1,
    states: { pending: 1 },
    errors: { UNSUPPORTED: 1 }
  });
});

test('disconnected device does not send a device message', async () => {
  const { scheduler, row, connections } = setup({ connected: false });

  const summary = await scheduler.runTick();

  expect(connections.deviceSendMessage).not.toHaveBeenCalled();
  expect(row).toMatchObject({ state: 'pending', errorCode: 'UNSUPPORTED' });
  expect(summary).toEqual({
    total: 1,
    states: { pending: 1 },
    errors: { UNSUPPORTED: 1 }
  });
});

test('read-back mismatch clears lease and preserves the prior applied revision', async () => {
  const { scheduler, row, connections } = setup({ mismatch: true });

  const summary = await scheduler.runTick();

  expect(connections.deviceSendMessage.mock.calls.map(([, , request]) => request.message))
    .toEqual(['get-device-info', 'netflow.configure', 'netflow.read']);
  expect(row).toMatchObject({
    state: 'error',
    errorCode: 'MISMATCH',
    leaseUntil: null,
    appliedRevision: 0
  });
  expect(summary.total).toBe(1);
  expect(summary.errors.MISMATCH).toBe(1);
});
