/** @jest-environment node */
'use strict';

const fs = require('fs');
const path = require('path');
const { NetflowReconcileScheduler } = require('../periodic/netflowReconcile');

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

function setup (enabled, period, overrides = {}) {
  const get = jest.fn(key => key === 'netflowEnabled' ? enabled : period);
  const rows = [];
  const leanRows = jest.fn().mockResolvedValue(rows);
  const find = jest.fn(() => ({ lean: leanRows }));
  const model = { find };
  const modelSource = jest.fn(() => model);
  const deviceFindOne = jest.fn();
  const devices = { findOne: deviceFindOne };
  const devicesSource = jest.fn(() => devices);
  const deviceSendMessage = jest.fn();
  const isConnected = jest.fn(() => true);
  const connections = { isConnected, deviceSendMessage };
  const connectionsSource = jest.fn(() => connections);
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  const createReconciler = jest.fn(() => ({ reconcileDevice: jest.fn() }));
  const scheduler = new NetflowReconcileScheduler({
    configs: () => ({ get }),
    model: modelSource,
    devices: devicesSource,
    connections: connectionsSource,
    logger,
    createReconciler,
    clock: () => 12345,
    ...overrides
  });
  return {
    scheduler,
    get,
    rows,
    leanRows,
    find,
    model,
    modelSource,
    deviceFindOne,
    devices,
    devicesSource,
    deviceSendMessage,
    isConnected,
    connections,
    connectionsSource,
    logger,
    createReconciler
  };
}

test.each([false, undefined, 'true'])('gate %p remains disabled', enabled => {
  const { scheduler, get, modelSource, devicesSource, connectionsSource, logger } = setup(enabled);
  expect(scheduler.start()).toBe(false);
  expect(get.mock.calls).toEqual([['netflowEnabled', 'boolean']]);
  expect(logger.info).toHaveBeenCalledWith('NetFlow reconcile scheduler disabled');
  expect(scheduler.handle).toBeNull();
  expect(jest.getTimerCount()).toBe(0);
  expect(modelSource).not.toHaveBeenCalled();
  expect(devicesSource).not.toHaveBeenCalled();
  expect(connectionsSource).not.toHaveBeenCalled();
});

test.each([[undefined, 60000], ['bad', 60000], [2500, 2500]])(
  'starts and stops with period %p', (period, intervalMs) => {
    const { scheduler, get, logger } = setup(true, period);
    expect(scheduler.start()).toBe(true);
    expect(get).toHaveBeenCalledWith('netflowReconcilePeriod', 'number');
    expect(logger.info).toHaveBeenCalledWith(
      'NetFlow reconcile scheduler enabled',
      { params: { intervalMs, leaseMs: 110000 } }
    );
    expect(scheduler.start()).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith('NetFlow reconcile scheduler already running');
    expect(jest.getTimerCount()).toBe(1);
    scheduler.stop();
    expect(scheduler.handle).toBeNull();
    expect(jest.getTimerCount()).toBe(0);
  }
);

test('rejects invalid interval and lease bounds', () => {
  for (const options of [
    { intervalMs: 999 },
    { intervalMs: 110000 },
    { intervalMs: 1000, leaseMs: 1000 },
    { intervalMs: 1000, leaseMs: 120001 }
  ]) {
    const { scheduler, logger } = setup(true, 60000, options);
    expect(() => scheduler.start()).toThrow('Invalid NetFlow reconcile interval');
    expect(logger.error).toHaveBeenCalledWith('Invalid NetFlow reconcile interval');
    expect(jest.getTimerCount()).toBe(0);
  }
});

test('runTick fetches and parses advertisements, isolates rows and logs counts only', async () => {
  const {
    scheduler,
    rows,
    find,
    leanRows,
    deviceFindOne,
    deviceSendMessage,
    isConnected,
    connectionsSource,
    createReconciler,
    logger
  } = setup(true, 60000);
  rows.push(
    {
      org: 'org-secret-1',
      device: 'device-1',
      revision: 1,
      enabled: true,
      state: 'pending',
      appliedRevision: 0
    },
    {
      org: 'org-secret-2',
      device: 'device-2',
      revision: 2,
      enabled: false,
      state: 'pending',
      appliedRevision: 0
    },
    {
      org: 'org-secret-3',
      device: 'device-3',
      revision: 3,
      enabled: true,
      state: 'error',
      appliedRevision: 1
    }
  );
  const devices = {
    'device-1': { machineId: 'machine-1' },
    'device-2': { machineId: 'machine-2' },
    'device-3': { machineId: 'machine-3' }
  };
  const deviceLean = jest.fn(query => ({
    lean: jest.fn().mockResolvedValue(devices[query._id])
  }));
  deviceFindOne.mockImplementation(deviceLean);
  isConnected.mockImplementation(machineId => machineId !== 'machine-2');
  const advertisement = {
    contract: 1,
    versions: [9],
    agentBuild: 'agent-build',
    vppBuild: 'vpp-build'
  };
  deviceSendMessage.mockImplementation(async (org, machineId, message, timeoutMs) => {
    if (machineId === 'machine-3') throw new Error('device timeout');
    expect(timeoutMs).toBe(10000);
    expect(org).toBeNull();
    expect(message).toEqual({
      entity: 'agent', message: 'get-device-info', params: {}
    });
    return { ok: true, message: { netflow: advertisement } };
  });
  const reconciliationInputs = [];
  createReconciler.mockImplementation(options => ({
    reconcileDevice: jest.fn(async input => {
      reconciliationInputs.push({ input, options });
      if (input.deviceId === 'device-3') throw new Error('private');
      return input.deviceId === 'device-1'
        ? { state: 'applied', errorCode: null }
        : { state: 'pending', errorCode: 'UNSUPPORTED' };
    })
  }));

  const summary = await scheduler.runTick();
  expect(find).toHaveBeenCalledWith({
    $or: [{ enabled: true }, { state: { $in: ['pending', 'error'] } }]
  }, {
    org: 1, device: 1, revision: 1, enabled: 1, state: 1, appliedRevision: 1
  });
  expect(leanRows).toHaveBeenCalledTimes(1);
  expect(deviceFindOne.mock.calls).toEqual([
    [{ _id: 'device-1', org: 'org-secret-1' }, { machineId: 1 }],
    [{ _id: 'device-2', org: 'org-secret-2' }, { machineId: 1 }],
    [{ _id: 'device-3', org: 'org-secret-3' }, { machineId: 1 }]
  ]);
  expect(isConnected.mock.calls).toEqual([['machine-1'], ['machine-2'], ['machine-3']]);
  expect(deviceSendMessage).toHaveBeenCalledTimes(2);
  expect(reconciliationInputs.map(({ input }) => input)).toEqual([
    {
      orgId: 'org-secret-1',
      deviceId: 'device-1',
      advertisement: {
        contract: 1,
        versions: [9],
        agentBuild: 'agent-build',
        vppBuild: 'vpp-build'
      }
    },
    {
      orgId: 'org-secret-2',
      deviceId: 'device-2',
      advertisement: null
    },
    {
      orgId: 'org-secret-3',
      deviceId: 'device-3',
      advertisement: null
    }
  ]);
  expect(reconciliationInputs[0].options.model).toBeDefined();
  expect(reconciliationInputs[0].options.now()).toEqual(new Date(12345));
  expect(reconciliationInputs[0].options.leaseMs).toBe(110000);
  expect(reconciliationInputs[0].options.taskTimeoutMs).toBe(10000);
  expect(typeof reconciliationInputs[0].options.enqueue).toBe('function');
  expect(typeof reconciliationInputs[0].options.sendTask).toBe('function');
  expect(connectionsSource).toHaveBeenCalledTimes(1);
  expect(summary).toEqual({
    total: 3,
    states: { applied: 1, pending: 1, error: 1 },
    errors: { UNSUPPORTED: 1, RECONCILE_FAILED: 1 }
  });
  expect(logger.info).toHaveBeenCalledWith('NetFlow reconcile tick completed', {
    params: summary
  });
  const logged = JSON.stringify(logger.info.mock.calls);
  for (const secret of ['org-secret', 'device-', 'machine-', 'agent-build', 'vpp-build']) {
    expect(logged).not.toContain(secret);
  }
});

test('empty tick returns an empty summary without resolving devices or connections', async () => {
  const { scheduler, devicesSource, connectionsSource, logger } = setup(true, 60000);
  expect(await scheduler.runTick()).toEqual({ total: 0, states: {}, errors: {} });
  expect(devicesSource).not.toHaveBeenCalled();
  expect(connectionsSource).not.toHaveBeenCalled();
  expect(logger.debug).toHaveBeenCalledTimes(1);
  expect(logger.info).not.toHaveBeenCalled();
});

test('overlapping tick is skipped while a reconciliation is pending', async () => {
  let finish;
  const { scheduler, leanRows } = setup(true, 60000);
  leanRows.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const first = scheduler.runTick();
  expect(await scheduler.runTick()).toEqual({ skipped: 'busy' });
  finish([]);
  expect(await first).toEqual({ total: 0, states: {}, errors: {} });
});

test('require is timer-free and startup stays in expressserver', () => {
  const root = path.join(__dirname, '..');
  const expressServer = fs.readFileSync(path.join(root, 'expressserver.js'), 'utf8');
  const www = fs.readFileSync(path.join(root, 'bin/www'), 'utf8');
  expect(expressServer).toContain('netflowReconcile.start()');
  for (const source of [expressServer, www]) {
    expect(source).not.toMatch(/netflow\/(?:reconcile|wiring)/);
  }
  jest.useFakeTimers();
  try {
    const timerCount = jest.getTimerCount();
    jest.isolateModules(() => require('../periodic/netflowReconcile'));
    expect(jest.getTimerCount()).toBe(timerCount);
  } finally {
    jest.useRealTimers();
  }
});
