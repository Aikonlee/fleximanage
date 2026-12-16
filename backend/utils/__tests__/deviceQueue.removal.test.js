/** @jest-environment node */
jest.mock('kue', () => ({
  createQueue: () => ({ watchStuckJobs: jest.fn(), on: jest.fn() }),
  Job: { get: jest.fn(), range: jest.fn(), rangeByState: jest.fn() }
}));
jest.mock('../../configs', () => () => ({ get: () => 'redis://localhost:6379' }));
jest.mock('../../logging/logging', () => () => ({ info: jest.fn(), warn: jest.fn() }));
jest.mock('../membershipUtils', () => ({ getAccessTokenOrgList: async () => ['org'] }));
jest.mock('../../models/devices', () => ({ devices: {} }));

const { Job } = require('kue');
const service = require('../../services/JobsService');
const queue = require('../deviceQueue')();
const flush = () => new Promise(setImmediate);
let job;
beforeEach(() => {
  job = {
    id: 1,
    created_at: 0,
    data: { metadata: { org: 'org' }, response: { method: 'test' } },
    remove: jest.fn().mockReturnThis(),
    failed: jest.fn().mockReturnThis(),
    error: jest.fn()
  };
  Job.get.mockImplementation((id, cb) => cb(null, job));
  Job.range.mockImplementation((from, to, dir, cb) => cb(null, [job]));
  Job.rangeByState.mockImplementation((state, from, to, dir, cb) => cb(null, [job]));
  queue.getCount = async () => 1;
  queue.callRemoveRegisteredCallback = jest.fn();
  queue.callErrorRegisteredCallback = jest.fn();
});

const requests = [
  ['single', () => service.jobsIdDELETE({ id: 1 }, {})],
  ['ids', () => service.jobsDELETE({ ids: [1] }, {})],
  ['filters', () => service.jobsDELETE({ filters: [] }, {})]
];

test.each(requests)('%s waits for Redis before callbacks and 204', async (_, request) => {
  const done = jest.fn();
  const response = request().then(done);
  await flush();
  await flush();
  expect(done).not.toHaveBeenCalled();
  expect(queue.callRemoveRegisteredCallback).not.toHaveBeenCalled();
  job.remove.mock.calls[0][0](null);
  await response;
  expect(queue.callRemoveRegisteredCallback).toHaveBeenCalledWith('test', job);
  expect(done).toHaveBeenCalledWith({ payload: null, code: 204 });
});

test.each(requests)('%s reports Redis failure', async (_, request) => {
  const response = request();
  await flush();
  job.remove.mock.calls[0][0](new Error('offline'));
  expect(await response).toMatchObject({ code: 500, error: expect.stringContaining('offline') });
  expect(queue.callRemoveRegisteredCallback).not.toHaveBeenCalled();
});

test('foreign jobs are never removed', async () => {
  job.data.metadata.org = 'other';
  await expect(queue.removeJobIdsByOrg('org', [1])).rejects.toThrow('not found in org');
  await queue.removeJobsByOrgAndFilters('org', []);
  expect(job.remove).not.toHaveBeenCalled();
});

test('ID iteration handles synchronous and rejecting asynchronous callbacks', async () => {
  await expect(queue.getOneJob(1, () => {})).resolves.toBe(job);
  await expect(queue.iterateJobsIdsByOrg('org', [1], async () => {
    await flush();
    throw new Error('lookup failed');
  })).rejects.toThrow('lookup failed');
});

test('cleanup confirms the failed transition before recording the error', async () => {
  const result = queue.failedJobs('active', 0);
  await flush();
  expect(job.error).not.toHaveBeenCalled();
  job.failed.mock.calls[0][0](null);
  await result;
  expect(job.error).toHaveBeenCalledWith('Error: Dangle Waiting');
  expect(queue.callErrorRegisteredCallback).toHaveBeenCalledWith('test', job);
});

test('failed transition rejects cleanup without firing the error callback', async () => {
  const result = queue.failedJobs('active', 0);
  await flush();
  job.failed.mock.calls[0][0](new Error('transition failed'));
  await expect(result).rejects.toThrow('transition failed');
  expect(job.error).not.toHaveBeenCalled();
  expect(queue.callErrorRegisteredCallback).not.toHaveBeenCalled();
});

test('partial bulk deletion reports failure and only calls back for removed jobs', async () => {
  const other = { ...job, id: 2, remove: jest.fn() };
  Job.get.mockImplementation((id, cb) => cb(null, id === 1 ? job : other));
  const result = service.jobsDELETE({ ids: [1, 2] }, {});
  await flush();
  job.remove.mock.calls[0][0](null);
  other.remove.mock.calls[0][0](new Error('offline'));
  expect(await result).toMatchObject({ code: 500, error: 'offline' });
  expect(queue.callRemoveRegisteredCallback.mock.calls).toEqual([['test', job]]);
});
