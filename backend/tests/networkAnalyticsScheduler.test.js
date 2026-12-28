'use strict';

const { NetworkAnalyticsRollupScheduler } = require('../periodic/networkAnalyticsRollup');

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.useRealTimers();
});

function setup (enabled, period, overrides = {}) {
  const get = jest.fn(key => key === 'networkAnalyticsEnabled' ? enabled : period);
  const runOrgs = jest.fn().mockResolvedValue([]);
  const createWorker = jest.fn(() => ({ runOrgs }));
  const lean = jest.fn().mockResolvedValue([{ _id: 1, secret: 'private' }, { _id: 'two' }]);
  const find = jest.fn(() => ({ lean }));
  const organizations = jest.fn(() => ({ organizations: { find } }));
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const alert = jest.fn();
  const scheduler = new NetworkAnalyticsRollupScheduler({
    configs: () => ({ get }),
    createWorker,
    organizations,
    logger,
    clock: () => 12345,
    alert,
    ...overrides
  });
  return { scheduler, get, runOrgs, createWorker, organizations, find, lean, logger, alert };
}

test.each([false, undefined, 'true'])('disabled for gate %p', enabled => {
  const { scheduler, get, createWorker, organizations, runOrgs, logger } = setup(enabled);
  expect(scheduler.start()).toBe(false);
  expect(get.mock.calls).toEqual([['networkAnalyticsEnabled', 'boolean']]);
  expect(logger.info.mock.calls).toEqual([['Network Analytics rollup scheduler disabled']]);
  expect(scheduler.handle).toBeNull();
  expect(jest.getTimerCount()).toBe(0);
  jest.advanceTimersByTime(120000);
  expect(createWorker).not.toHaveBeenCalled();
  expect(organizations).not.toHaveBeenCalled();
  expect(runOrgs).not.toHaveBeenCalled();
});

test.each([[undefined, 60000], ['bad', 60000], [2500, 2500]])(
  'starts lazily with configured period %p', async (period, intervalMs) => {
    const { scheduler, get, createWorker, runOrgs, find, lean, logger } = setup(true, period);
    expect(scheduler.start()).toBe(true);
    expect(get).toHaveBeenCalledWith('networkAnalyticsRollupPeriod', 'number');
    expect(logger.info.mock.calls).toEqual([
      ['Network Analytics rollup scheduler enabled', { params: { intervalMs } }]
    ]);
    expect(scheduler.start()).toBe(true);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);
    jest.advanceTimersByTime(intervalMs - 1);
    expect(find).not.toHaveBeenCalled();
    expect(createWorker).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(find).toHaveBeenCalledWith({}, { _id: 1 });
    expect(lean).toHaveBeenCalledTimes(1);
    expect(createWorker).toHaveBeenCalledTimes(1);
    expect(runOrgs.mock.calls).toEqual([[{ orgs: ['1', 'two'], now: 12345 }]]);
    scheduler.stop();
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(intervalMs);
    await Promise.resolve();
    expect(runOrgs).toHaveBeenCalledTimes(1);
  }
);

test('rejects a configured period below one second', () => {
  const { scheduler, logger } = setup(true, 500);
  scheduler.stop();
  expect(() => scheduler.start()).toThrow('Invalid analytics rollup interval');
  expect(logger.warn).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
});

test('skips overlapping ticks and reuses the worker', async () => {
  const { scheduler, runOrgs, createWorker } = setup(true);
  let finish;
  runOrgs.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const first = scheduler.runTick();
  await Promise.resolve();
  expect(await scheduler.runTick()).toEqual({ skipped: 'busy' });
  expect(runOrgs).toHaveBeenCalledTimes(1);
  finish([]);
  await first;
  await scheduler.runTick();
  expect(runOrgs).toHaveBeenCalledTimes(2);
  expect(createWorker).toHaveBeenCalledTimes(1);
});

test.each(['LEASE_LOST', 'ROLLUP_BAD_REPORT'])('contains %s and recovers', async code => {
  const { scheduler, runOrgs, alert, logger } = setup(true);
  if (code === 'LEASE_LOST') runOrgs.mockRejectedValueOnce({ code, raw: 'private' });
  else runOrgs.mockResolvedValueOnce({});
  expect(await scheduler.runTick()).toEqual({ failed: true, error: code });
  expect(alert).toHaveBeenCalledWith('error', code, {});
  expect(logger.error.mock.calls).toEqual([
    ['Network Analytics rollup tick failed', { params: { code } }]
  ]);
  await scheduler.runTick();
  expect(runOrgs).toHaveBeenCalledTimes(2);
});

test('logs counts only and forwards worker and report alerts', async () => {
  const { scheduler, runOrgs, createWorker, alert, logger } = setup(true);
  runOrgs.mockResolvedValueOnce([
    { ok: true, org: '1' },
    { ok: false, org: 'two', error: 'MISMATCH', raw: 'private' }
  ]);
  const summary = { total: 2, ok: 1, failed: 1, errors: { MISMATCH: 1 } };
  expect(await scheduler.runTick()).toEqual(summary);
  expect(logger.info.mock.calls).toEqual([
    ['Network Analytics rollup tick completed', { params: summary }]
  ]);
  expect(alert).toHaveBeenCalledWith('warn', 'MISMATCH', { org: 'two' });
  createWorker.mock.calls[0][0].alert('warn', 'LAG_HIGH', { lagSeconds: 42 });
  expect(alert).toHaveBeenCalledWith('warn', 'LAG_HIGH', { lagSeconds: 42 });
});

test('default alerts omit raw worker errors', async () => {
  const { scheduler, createWorker, logger } = setup(true, undefined, { alert: null });
  await scheduler.runTick();
  createWorker.mock.calls[0][0].alert('error', 'WRITE_FAILED', { err: new Error('private') });
  expect(logger.error.mock.calls).toEqual([
    ['Network Analytics rollup alert', { params: { code: 'WRITE_FAILED' } }]
  ]);
});

test('accepts a direct model and skips empty results', async () => {
  const { scheduler, find, createWorker } = setup(true);
  scheduler.organizations.mockReturnValue({ find });
  find.mockResolvedValueOnce([]);
  expect(await scheduler.runTick()).toEqual({ skipped: 'no-orgs' });
  expect(createWorker).not.toHaveBeenCalled();
});

test('import and singleton creation need no config, database or timers', () => {
  const unexpected = jest.fn(() => { throw new Error('Unexpected dependency load'); });
  jest.doMock('../configs', unexpected);
  jest.doMock('mongoose', unexpected);
  try {
    jest.isolateModules(() => {
      const getScheduler = require('../periodic/networkAnalyticsRollup');
      expect(getScheduler()).toBe(getScheduler());
    });
    expect(unexpected).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.dontMock('../configs');
    jest.dontMock('mongoose');
  }
});
