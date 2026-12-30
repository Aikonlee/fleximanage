/** @jest-environment node */
'use strict';

jest.mock('../mongoConns.js', () => { throw new Error('Unexpected database import'); });
jest.mock('../models/appDiversions', () => ({}));
jest.mock('../models/tunnels', () => ({}));

const {
  AppDiversionReconcileScheduler
} = require('../periodic/appDiversionReconcile');

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

function setup (enabled, period, overrides = {}) {
  const get = jest.fn(key => key === 'linuxAppDiversionEnabled' ? enabled : period);
  const rows = [];
  const leanRows = jest.fn().mockResolvedValue(rows);
  const find = jest.fn(() => ({ lean: leanRows }));
  const model = { find };
  const modelSource = jest.fn(() => model);
  const deviceFindOne = jest.fn();
  const devices = { findOne: deviceFindOne };
  const devicesSource = jest.fn(() => devices);
  const fetchAdvertisement = jest.fn().mockResolvedValue(null);
  const sendTask = jest.fn();
  const isConnected = jest.fn(() => true);
  const connections = { isConnected, deviceSendMessage: jest.fn() };
  const connectionsSource = jest.fn(() => connections);
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  const reconcileDevice = jest.fn();
  const createReconciler = jest.fn(() => ({ reconcileDevice }));
  const scheduler = new AppDiversionReconcileScheduler({
    configs: () => ({ get }),
    model: modelSource,
    devices: devicesSource,
    connections: connectionsSource,
    logger,
    createReconciler,
    senders: { fetchAdvertisement, sendTask },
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
    fetchAdvertisement,
    sendTask,
    isConnected,
    connections,
    connectionsSource,
    logger,
    createReconciler,
    reconcileDevice
  };
}

test.each([false, undefined, 'true'])('gate %p remains disabled', enabled => {
  const {
    scheduler, get, modelSource, devicesSource, connectionsSource, logger
  } = setup(enabled);
  expect(scheduler.start()).toBe(false);
  expect(get.mock.calls).toEqual([['linuxAppDiversionEnabled', 'boolean']]);
  expect(logger.info).toHaveBeenCalledWith('App diversion reconcile scheduler disabled');
  expect(scheduler.handle).toBeNull();
  expect(jest.getTimerCount()).toBe(0);
  expect(modelSource).not.toHaveBeenCalled();
  expect(devicesSource).not.toHaveBeenCalled();
  expect(connectionsSource).not.toHaveBeenCalled();
});

test.each([[undefined, 60000], [2500, 2500]])(
  'starts and stops with period %p', (period, intervalMs) => {
    const { scheduler, get, logger } = setup(true, period);
    expect(scheduler.start()).toBe(true);
    expect(get).toHaveBeenCalledWith('appDiversionReconcilePeriod', 'number');
    expect(logger.info).toHaveBeenCalledWith(
      'App diversion reconcile scheduler enabled', { params: { intervalMs } }
    );
    expect(scheduler.start()).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      'App diversion reconcile scheduler already running'
    );
    expect(jest.getTimerCount()).toBe(1);
    scheduler.stop();
    expect(scheduler.handle).toBeNull();
    expect(jest.getTimerCount()).toBe(0);
  }
);

test.each([999, 1000.5, 'bad', Number.MAX_SAFE_INTEGER + 1])(
  'rejects invalid configured interval %p', period => {
    const { scheduler, logger } = setup(true, period);
    expect(() => scheduler.start()).toThrow('Invalid app diversion reconcile interval');
    expect(logger.error).toHaveBeenCalledWith('Invalid app diversion reconcile interval');
    expect(jest.getTimerCount()).toBe(0);
  }
);

test('empty tick and overlapping tick skip the expected work', async () => {
  const { scheduler, find, devicesSource, connectionsSource, createReconciler } = setup(true);
  const tick = scheduler.runTick();
  await expect(scheduler.runTick()).resolves.toEqual({ skipped: 'busy' });
  await expect(tick).resolves.toEqual({ total: 0, states: {}, errors: {} });
  expect(find).toHaveBeenCalledTimes(1);
  expect(find).toHaveBeenCalledWith({ state: { $in: ['pending', 'error'] } }, {
    org: 1, device: 1, generation: 1, state: 1, errorCode: 1
  });
  expect(devicesSource).not.toHaveBeenCalled();
  expect(connectionsSource).not.toHaveBeenCalled();
  expect(createReconciler).not.toHaveBeenCalled();
  expect(scheduler.running).toBe(false);
});

test('disconnected and unknown machine ids are pending unsupported', async () => {
  const {
    scheduler, rows, deviceFindOne, isConnected, fetchAdvertisement, sendTask,
    reconcileDevice, logger
  } = setup(true);
  rows.push(
    { org: 'org', device: 'missing', generation: 1 },
    { org: 'org', device: 'offline', generation: 1 },
    { org: 'org', device: 'connected', generation: 1 }
  );
  deviceFindOne.mockImplementation(({ _id }) => ({
    lean: async () => _id === 'missing' ? null : { machineId: `m-${_id}` }
  }));
  isConnected.mockImplementation(machineId => machineId !== 'm-offline');
  reconcileDevice.mockResolvedValue({ state: 'applied', errorCode: null });
  const summary = await scheduler.runTick();
  expect(summary).toEqual({
    total: 3, states: { pending: 2, applied: 1 }, errors: { UNSUPPORTED: 2 }
  });
  expect(fetchAdvertisement).toHaveBeenCalledTimes(1);
  expect(sendTask).not.toHaveBeenCalled();
  expect(logger.info).toHaveBeenCalledWith(
    'App diversion reconcile tick completed', { params: summary }
  );
});

test('rows use injected models, gate, accepted builds and counts-only logs', async () => {
  const {
    scheduler, rows, deviceFindOne, model, fetchAdvertisement, sendTask,
    devices, createReconciler, reconcileDevice, get, logger
  } = setup(true);
  rows.push({ org: 'org', device: 'device', generation: 1 });
  deviceFindOne.mockReturnValue({ lean: async () => ({ machineId: 'machine' }) });
  fetchAdvertisement.mockResolvedValue({
    contract: 1,
    agentBuild: 'a',
    linuxBuild: 'l',
    vppBuild: 'v',
    identityKinds: ['app']
  });
  reconcileDevice.mockResolvedValue({ state: 'applied', errorCode: null });
  await expect(scheduler.runTick()).resolves.toEqual({
    total: 1, states: { applied: 1 }, errors: {}
  });
  const options = createReconciler.mock.calls[0][0];
  expect(options.generationModel).toBe(model);
  expect(options.diversionModel).toBe(require('../models/appDiversions'));
  expect(options.tunnelModel).toBe(require('../models/tunnels'));
  expect(options.deviceModel).toBe(devices);
  expect(options.allowlist).toBe(require('../appDiversion/acceptedBuilds').ACCEPTED_BUILDS);
  expect(options.allowlist).toEqual([{
    agentBuild: '6.6.7', linuxBuild: '13-trixie', vppBuild: '26.02-rc0', identityKind: 'app'
  }]);
  expect(options.taskTimeoutMs).toBe(10000);
  expect(options.isEnabled()).toBe(true);
  get.mockReturnValue(false);
  expect(options.isEnabled()).toBe(false);

  const policySecret = 'private-policy-content';
  reconcileDevice.mockResolvedValue({ state: 'error', errorCode: 'MISMATCH' });
  const result = await scheduler.runTick();
  expect(result).toEqual({
    total: 1, states: { error: 1 }, errors: { MISMATCH: 1 }
  });
  const completionArgs = logger.info.mock.calls.filter(([message]) =>
    message === 'App diversion reconcile tick completed'
  );
  expect(completionArgs).toHaveLength(2);
  for (const [, args] of completionArgs) {
    expect(JSON.stringify(args)).not.toContain(policySecret);
    expect(args.params).not.toHaveProperty('policies');
  }
  expect(sendTask).not.toHaveBeenCalled();
});

test('per-row reconciler failures are counted without aborting tick', async () => {
  const { scheduler, rows, deviceFindOne, reconcileDevice } = setup(true);
  rows.push(
    { org: 'org', device: 'broken', generation: 1 },
    { org: 'org', device: 'ok', generation: 2 }
  );
  deviceFindOne.mockImplementation(({ _id }) => ({
    lean: async () => ({ machineId: `m-${_id}` })
  }));
  reconcileDevice
    .mockRejectedValueOnce(new Error('private'))
    .mockResolvedValueOnce({ state: 'pending', errorCode: 'UNSUPPORTED' });
  await expect(scheduler.runTick()).resolves.toEqual({
    total: 2,
    states: { error: 1, pending: 1 },
    errors: { RECONCILE_TICK_FAILED: 1, UNSUPPORTED: 1 }
  });
});
