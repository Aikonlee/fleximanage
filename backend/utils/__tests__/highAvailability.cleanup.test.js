/** @jest-environment node */
const mockLogger = { info: jest.fn(), error: jest.fn() };
const mockQueue = { failedJobs: jest.fn(), removeJobs: jest.fn() };
jest.mock('../../configs', () => () => ({ get: () => 100 }));
jest.mock('../../logging/logging', () => () => mockLogger);
jest.mock('../../periodic/periodic', () => () => ({}));
jest.mock('../deviceQueue', () => () => mockQueue);
jest.mock('../httpUtils', () => ({ getRedisAuthUrl: () => ({}) }));
jest.mock('redis', () => ({ createClient: jest.fn() }));
jest.mock('../redis-leader', () => jest.fn(() => ({
  on: jest.fn(), elect: jest.fn(), isLeader: jest.fn()
})));

const ha = require('../highAvailability')();
const periodic = require('../../periodic/deviceQueue')();
beforeEach(() => {
  jest.clearAllMocks();
  ha.leader.isLeader.mockImplementation(cb => cb(null, true));
});

test('active scheduler catches thrown and rejected tasks', async () => {
  ha.runIfActive(() => { throw new Error('sync'); });
  ha.runIfActive(async () => { throw new Error('async'); });
  await new Promise(setImmediate);
  expect(mockLogger.error).toHaveBeenCalledTimes(2);
});

test('standby skips cleanup', () => {
  ha.leader.isLeader.mockImplementation(cb => cb(null, false));
  periodic.periodicCheckJobs();
  expect(mockQueue.failedJobs).not.toHaveBeenCalled();
  expect(mockQueue.removeJobs).not.toHaveBeenCalled();
});

test('startup attempts all states and logs each rejected scan', async () => {
  mockQueue.failedJobs.mockRejectedValueOnce(new Error('active failed'));
  mockQueue.removeJobs.mockRejectedValueOnce(new Error('complete failed'));
  periodic.periodicCheckJobs(true);
  await new Promise(setImmediate);
  expect(mockQueue.failedJobs).toHaveBeenCalledWith('active', 0);
  expect(mockQueue.removeJobs.mock.calls).toEqual([
    ['complete', 100], ['failed', 100], ['inactive', 100]
  ]);
  expect(mockLogger.error.mock.calls.map(([, log]) => log.params.state))
    .toEqual(['active', 'complete']);
});
