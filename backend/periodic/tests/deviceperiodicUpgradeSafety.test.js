// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2019  flexiWAN Ltd.

// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.

// You should have received a copy of the GNU Affero General Public License

jest.mock('../periodic', () => {
  const periodic = { registerTask: jest.fn(), startTask: jest.fn() };
  return () => periodic;
});
jest.mock('../../deviceLogic/DevSwVersionUpdateManager', () => ({
  getSwVerUpdaterInstance: jest.fn()
}));
jest.mock('../../deviceLogic/applyUpgrade', () => ({ queueUpgradeJobs: jest.fn() }));
jest.mock('../../logging/logging', () => () => ({ info: jest.fn(), error: jest.fn() }));
jest.mock('../../utils/highAvailability', () => {
  const ha = { runIfActive: jest.fn() };
  return () => ha;
});
jest.mock('../../models/devices', () => ({
  devices: { aggregate: jest.fn(), updateMany: jest.fn() }
}));

describe('scheduled device upgrade safety gate', () => {
  const originalEnv = process.env;

  const now = new Date('2025-10-07T12:00:00Z');
  const expired = new Date('2025-10-06T00:00:00Z');
  const future = new Date('2025-10-08T00:00:00Z');

  beforeEach(() => {
    jest.resetModules();
    jest.useFakeTimers().setSystemTime(now);
    jest.spyOn(console, 'log').mockImplementation(() => {});
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    jest.useRealTimers();
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  const runTask = async (setting, versionDeadline, time = now) => {
    delete process.env.AUTOMATIC_DEVICE_UPGRADE_ENABLED;
    if (setting !== undefined) process.env.AUTOMATIC_DEVICE_UPGRADE_ENABLED = setting;

    const configs = require('../../configs')('testing');
    const periodic = require('../periodic')();
    const ha = require('../../utils/highAvailability')();
    const updater = require('../../deviceLogic/DevSwVersionUpdateManager');
    const { queueUpgradeJobs } = require('../../deviceLogic/applyUpgrade');
    const { devices } = require('../../models/devices');
    const task = require('../deviceperiodicUpgrade')();

    const getLatestSwVersions = jest.fn().mockResolvedValue({
      versions: { device: '6.5.19' },
      versionDeadline
    });
    updater.getSwVerUpdaterInstance.mockReturnValue({ getLatestSwVersions });
    const ordinarySchedule = {
      _id: 'device',
      versions: { device: '6.5.18' },
      upgradeSchedule: { time, jobQueued: false }
    };
    devices.aggregate.mockImplementation(async ([{ $match }]) => {
      const manualFilter = $match.$and.find(filter => 'upgradeSchedule.manual' in filter);
      const matches = !manualFilter ||
        ordinarySchedule.upgradeSchedule.manual === manualFilter['upgradeSchedule.manual'];
      return matches ? [{ _id: 'org', devices: [ordinarySchedule] }] : [];
    });

    queueUpgradeJobs.mockResolvedValue([{ id: 1 }]);
    devices.updateMany.mockResolvedValue({ nModified: 1 });
    task.start();
    const [, run] = periodic.registerTask.mock.lastCall;
    run();
    expect(ha.runIfActive).toHaveBeenCalledTimes(1);
    const [runAsLeader] = ha.runIfActive.mock.lastCall;
    await runAsLeader();

    expect(getLatestSwVersions).toHaveBeenCalledTimes(1);
    expect(devices.aggregate).toHaveBeenCalledTimes(1);
    const filters = devices.aggregate.mock.lastCall[0][0].$match.$and;
    expect(filters).toEqual(expect.arrayContaining([
      { 'upgradeSchedule.jobQueued': { $ne: true } },
      {
        $or: [
          { 'upgradeSchedule.latestTry': { $exists: false } },
          { 'upgradeSchedule.latestTry': null },
          { 'upgradeSchedule.latestTry': { $lte: new Date('2025-10-06T12:00:00Z') } }
        ]
      }
    ]));
    return { configs, filters, queueUpgradeJobs, devices, ordinarySchedule };
  };

  it.each([
    ['default', undefined],
    ['explicit false', 'false'],
    ['invalid value', 'TRUE']
  ])('restricts %s to due manual schedules even after the deadline', async (_label, setting) => {
    const { configs, filters, queueUpgradeJobs, devices } = await runTask(setting, expired);
    expect(configs.get('automaticDeviceUpgradeEnabled')).toBe(false);
    expect(filters).toEqual(expect.arrayContaining([
      { 'upgradeSchedule.manual': true },
      { 'upgradeSchedule.time': { $lte: now } }
    ]));
    expect(queueUpgradeJobs).not.toHaveBeenCalled();
    expect(devices.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ['queues a due automatic schedule before the deadline', future, now],
    ['bypasses a future schedule after the deadline', expired, future]
  ])('explicit true %s', async (_label, deadline, time) => {
    const { configs, filters, queueUpgradeJobs, devices, ordinarySchedule } =
      await runTask('true', deadline, time);
    expect(configs.get('automaticDeviceUpgradeEnabled')).toBe(true);
    expect(filters.some(filter => 'upgradeSchedule.manual' in filter)).toBe(false);
    if (deadline === expired) {
      expect(filters.some(filter => 'upgradeSchedule.time' in filter)).toBe(false);
    } else {
      expect(filters).toContainEqual({ 'upgradeSchedule.time': { $lte: now } });
    }
    expect(queueUpgradeJobs).toHaveBeenCalledWith([ordinarySchedule], 'system', 'org', '6.5.19');
    expect(devices.updateMany).toHaveBeenCalledTimes(1);
  });
});
