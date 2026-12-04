'use strict';

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const realSetImmediate = setImmediate;

jest.mock('../../logging/logging', () => jest.fn(() => mockLogger));
jest.mock('../../deviceLogic/ComponentReleasePoller', () => ({ pollOnce: jest.fn() }));

const createLogger = require('../../logging/logging');
const { pollOnce } = require('../../deviceLogic/ComponentReleasePoller');
const getComponentReleasePoller = require('../componentReleasePoller');
const { ComponentReleasePoller } = getComponentReleasePoller;

describe('component release polling scheduler', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, NODE_ENV: 'production' });
    process.env.COMPONENT_RELEASE_POLL_ENABLED = 'true';
    createLogger.mockClear();
    pollOnce.mockReset().mockResolvedValue({ key: 'test', discovered: true });
    jest.useFakeTimers();
  });

  afterEach(() => {
    getComponentReleasePoller().stop();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('remains disabled by default and performs no work', () => {
    delete process.env.COMPONENT_RELEASE_POLL_ENABLED;
    expect(getComponentReleasePoller().start()).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
    expect(createLogger).not.toHaveBeenCalled();

    jest.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(pollOnce).not.toHaveBeenCalled();
  });

  test('uses one 24-hour timer and passes the pinned verifier paths', async () => {
    const poller = getComponentReleasePoller();
    const dayMs = 24 * 60 * 60 * 1000;

    expect(getComponentReleasePoller()).toBe(poller);
    expect(poller.start()).toBe(true);
    expect(poller.start()).toBe(true);
    expect(jest.getTimerCount()).toBe(1);

    await jest.advanceTimersByTimeAsync(dayMs - 1);
    expect(pollOnce).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(pollOnce).toHaveBeenCalledTimes(1);
    expect(pollOnce).toHaveBeenCalledWith({
      verifierPath: require.resolve('../../deviceLogic/component-release/verify_component.py'),
      keyringPath: require.resolve('../../deviceLogic/component-release/pinned-release-key.gpg'),
      pythonPath: '/usr/bin/python3'
    });
  });

  test('starts with explicit opt-in, runs every interval and stops cleanly', async () => {
    const poll = jest.fn(pollOnce);
    const poller = new ComponentReleasePoller({
      poll,
      intervalMs: 1000,
      logger: mockLogger
    });

    expect(poller.start()).toBe(true);
    expect(poll).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1000);
    await Promise.resolve();
    expect(poll).toHaveBeenCalledTimes(1);

    poller.stop();
    jest.advanceTimersByTime(10000);
    expect(poll).toHaveBeenCalledTimes(1);
  });

  test('does not overlap an in-flight poll', async () => {
    let resolvePoll;
    const poll = jest.fn(() => new Promise(resolve => { resolvePoll = resolve; }));
    const poller = new ComponentReleasePoller({ poll, intervalMs: 1000, logger: mockLogger });

    poller.start();
    jest.advanceTimersByTime(1000);
    jest.advanceTimersByTime(1000);
    expect(poll).toHaveBeenCalledTimes(1);

    resolvePoll({ key: 'test', discovered: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(poll).toHaveBeenCalledTimes(1);
  });

  test('keeps its timer after a verifier failure', async () => {
    const poll = jest.fn()
      .mockRejectedValueOnce(new Error('verification failed'))
      .mockResolvedValue({ key: 'test', discovered: false });
    const poller = new ComponentReleasePoller({ poll, intervalMs: 1000, logger: mockLogger });

    poller.start();
    jest.advanceTimersByTime(1000);
    await new Promise(resolve => realSetImmediate(resolve));
    expect(poll).toHaveBeenCalledTimes(1);

    await new Promise(resolve => realSetImmediate(resolve));
    expect(poll).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1000);
    await new Promise(resolve => realSetImmediate(resolve));

    expect(poll).toHaveBeenCalledTimes(2);
    expect(poll.mock.calls[0][0]).toMatchObject({
      verifierPath: expect.stringContaining('verify_component.py'),
      keyringPath: expect.stringContaining('pinned-release-key.gpg')
    });
  });
});
