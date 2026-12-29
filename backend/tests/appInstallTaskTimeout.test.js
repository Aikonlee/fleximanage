/** @jest-environment node */
'use strict';

const mockDeviceSendMessage = jest.fn().mockResolvedValue({ ok: 1 });
jest.mock('../websocket/Connections', () => () => ({
  deviceSendMessage: mockDeviceSendMessage
}));
jest.mock('../logging/logging', () => () => ({ debug: jest.fn(), error: jest.fn() }));
jest.mock('../utils/filterUtils', () => ({}));
jest.mock('kue', () => ({
  createQueue: () => ({
    watchStuckJobs: jest.fn(),
    on: jest.fn(),
    create: () => ({
      ttl: jest.fn().mockReturnThis(),
      priority: jest.fn(),
      attempts: jest.fn(),
      removeOnComplete: jest.fn(),
      save: callback => callback(null)
    })
  })
}));

const { sendMsg } = require('../broker/utils');
const queue = require('../utils/deviceQueue')('test', 'redis://localhost:6379');
const install = { entity: 'agent', message: 'add-app-install' };
const uninstall = { entity: 'agent', message: 'remove-app-install' };
const aggregate = {
  entity: 'agent',
  message: 'aggregated',
  params: { requests: [{ message: 'add-app-install' }, { message: 'add-app-config' }] }
};
const sync = { entity: 'agent', message: 'sync-device' };
const other = { entity: 'other', message: 'add-app-install' };

test.each([
  ['install', install, 600000],
  ['uninstall', uninstall, 600000],
  ['aggregate', aggregate, 600000, { beforeSocketSend: jest.fn() }],
  ['sync', sync, undefined],
  ['non-agent', other, undefined]
])('sendMsg timeout for %s', async (name, task, timeout, options = null) => {
  const original = JSON.parse(JSON.stringify(task));
  const job = { id: 17, progress: jest.fn() };
  await new Promise((resolve, reject) => {
    sendMsg('org', 'device', task, job, 1, 1, options)(null, err => err ? reject(err) : resolve());
  });
  expect(mockDeviceSendMessage).toHaveBeenLastCalledWith(
    'org', 'device', original, timeout, 17, ...(options ? [undefined, options] : [])
  );
});

test.each([
  ['install', [install], 660000],
  ['aggregate', [aggregate], 660000],
  ['multiple tasks', [sync, uninstall], 660000],
  ['sync', [sync], 240000],
  ['non-agent', [other], 240000]
])('addJob TTL for %s', async (name, tasks, ttl) => {
  const job = await queue.addJob('device', 'user', 'org', { tasks });
  expect(job.ttl).toHaveBeenCalledWith(ttl);
});

test('nested aggregates use the longest configured request timeout', async () => {
  const configs = require('../configs')();
  const get = configs.get.bind(configs);
  const spy = jest.spyOn(configs, 'get').mockImplementation((key, type) =>
    key === 'jobTaskTimeouts' ? { ...get(key), 'remove-app-install': 720000 } : get(key, type)
  );
  try {
    const task = { ...aggregate, params: { requests: [aggregate, uninstall] } };
    expect(configs.jobTaskTimeout(task)).toBe(720000);
    const job = await queue.addJob('device', 'user', 'org', { tasks: [task] });
    expect(job.ttl).toHaveBeenCalledWith(780000);
  } finally {
    spy.mockRestore();
  }
});
