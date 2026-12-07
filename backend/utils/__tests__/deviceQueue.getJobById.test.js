/** @jest-environment node */
'use strict';

const mockKueJobGet = jest.fn();

jest.mock('kue', () => ({
  createQueue: jest.fn(() => ({
    watchStuckJobs: jest.fn(),
    on: jest.fn(),
    shutdown: jest.fn((cb) => cb && cb())
  })),
  Job: {
    get: mockKueJobGet
  }
}));

jest.mock('../../configs', () => () => ({
  get: (key) => ({
    redisTotalRetryTime: 1000,
    redisTotalAttempts: 1,
    jobTimeout: 60000
  })[key]
}));

jest.mock('../../logging/logging', () => () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}));

const createDeviceQueues = require('../deviceQueue');

describe('DeviceQueues.getJobById strict vs legacy error handling', () => {
  let deviceQueues;

  beforeAll(() => {
    deviceQueues = createDeviceQueues('testq', 'redis://127.0.0.1:6379');
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('R4: resolves null on confirmed Kue missing-job error in strict mode', async () => {
    mockKueJobGet.mockImplementation((id, cb) => {
      cb(new Error(`job "${id}" doesnt exist`));
    });

    await expect(deviceQueues.getJobById('42', true)).resolves.toBeNull();
  });

  it('R4: rejects on Redis/queue failure in strict mode instead of resolving null', async () => {
    const redisErr = new Error('ECONNREFUSED 127.0.0.1:6379');
    mockKueJobGet.mockImplementation((id, cb) => {
      cb(redisErr);
    });

    await expect(deviceQueues.getJobById('42', true)).rejects.toBe(redisErr);
  });

  it('preserves legacy non-strict behavior when strict is false', async () => {
    mockKueJobGet.mockImplementation((id, cb) => {
      cb(new Error('ECONNREFUSED 127.0.0.1:6379'));
    });

    await expect(deviceQueues.getJobById('42')).resolves.toBeNull();
  });

  it('returns the job when present in both strict and legacy modes', async () => {
    const fakeJob = { id: '42', _state: 'active' };
    mockKueJobGet.mockImplementation((id, cb) => {
      cb(null, fakeJob);
    });

    await expect(deviceQueues.getJobById('42', true)).resolves.toBe(fakeJob);
    await expect(deviceQueues.getJobById('42')).resolves.toBe(fakeJob);
  });
});
