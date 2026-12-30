/** @jest-environment node */
'use strict';

jest.mock('../models/vrfs', () => ({}));
jest.mock('../mongoConns.js', () => { throw new Error('Unexpected database import'); });
const { VrfReconcileScheduler } = require('../periodic/vrfReconcile');

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

function setup (enabled, period, overrides = {}) {
  const get = jest.fn(key => key === 'vrfEnabled' ? enabled : period);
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
  const scheduler = new VrfReconcileScheduler({
    configs: () => ({ get }),
    model: modelSource,
    devices: devicesSource,
    connections: connectionsSource,
    logger,
    createReconciler,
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
  expect(get.mock.calls).toEqual([['vrfEnabled', 'boolean']]);
  expect(logger.info).toHaveBeenCalledWith('VRF reconcile scheduler disabled');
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
    expect(get).toHaveBeenCalledWith('vrfReconcilePeriod', 'number');
    expect(logger.info).toHaveBeenCalledWith(
      'VRF reconcile scheduler enabled',
      { params: { intervalMs } }
    );
    expect(scheduler.start()).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith('VRF reconcile scheduler already running');
    expect(jest.getTimerCount()).toBe(1);
    scheduler.stop();
    expect(scheduler.handle).toBeNull();
    expect(jest.getTimerCount()).toBe(0);
  }
);

test.each([999, 1000.5, Number.MAX_SAFE_INTEGER + 1])('rejects interval %p', intervalMs => {
  const { scheduler, logger } = setup(true, 60000, { intervalMs });
  expect(() => scheduler.start()).toThrow('Invalid VRF reconcile interval');
  expect(logger.error).toHaveBeenCalledWith('Invalid VRF reconcile interval');
  expect(jest.getTimerCount()).toBe(0);
});

test('empty ticks skip device sources and overlapping ticks skip the query', async () => {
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

test('isolates rows, binds each sender to its machine and logs only counts', async () => {
  const {
    scheduler, rows, deviceFindOne, isConnected, deviceSendMessage, createReconciler,
    model, get, logger
  } = setup(true);
  for (const device of ['first', 'offline', 'broken', 'missing', 'last']) {
    rows.push({ org: 'org', device, generation: 1 });
  }
  deviceFindOne.mockImplementation(({ _id }) => ({
    lean: async () => {
      if (_id === 'broken') throw new Error('private');
      return _id === 'missing' ? null : { machineId: 'm-' + _id };
    }
  }));
  isConnected.mockImplementation(id => id !== 'm-offline');
  const ad = { contract: 1, agentBuild: 'a', linuxBuild: 'l', vppBuild: 'v' };
  deviceSendMessage.mockResolvedValue({ ok: 1, message: { vrf: ad } });
  const reconcileDevice = jest.fn()
    .mockResolvedValueOnce({ state: 'applied', errorCode: null })
    .mockResolvedValueOnce({ state: 'error', errorCode: 'TIMEOUT' });
  createReconciler.mockReturnValue({ reconcileDevice });
  const summary = {
    total: 5,
    states: { applied: 1, pending: 2, error: 2 },
    errors: { UNSUPPORTED: 2, RECONCILE_TICK_FAILED: 1, TIMEOUT: 1 }
  };
  await expect(scheduler.runTick()).resolves.toEqual(summary);
  expect(logger.info).toHaveBeenCalledWith('VRF reconcile tick completed', { params: summary });
  expect(deviceFindOne).toHaveBeenCalledWith({ _id: 'first', org: 'org' }, { machineId: 1 });
  expect(deviceSendMessage.mock.calls.map(call => call[1])).toEqual(['m-first', 'm-last']);
  expect(reconcileDevice.mock.calls).toEqual(['first', 'last'].map(deviceId => [
    { orgId: 'org', deviceId, advertisement: ad }
  ]));
  const [first, last] = createReconciler.mock.calls.map(([options]) => options);
  expect(first.generationModel).toBe(model);
  expect(first.taskTimeoutMs).toBe(10000);
  expect(first.allowlist).toBe(require('../vrf/acceptedBuilds').ACCEPTED_BUILDS);
  expect(first.allowlist).toEqual([
    { agentBuild: '6.6.7', linuxBuild: '13-trixie', vppBuild: '26.02-rc0' }
  ]);
  expect(first.isEnabled()).toBe(true);
  get.mockReturnValue('true');
  expect(first.isEnabled()).toBe(false);
  deviceSendMessage.mockResolvedValue({ ok: true, message: { ok: true } });
  await first.sendTask('vrf.replace', {});
  await last.sendTask('vrf.read', {});
  expect(deviceSendMessage.mock.calls.slice(2).map(call => call[1])).toEqual(['m-first', 'm-last']);
});
