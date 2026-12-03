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

  beforeEach(() => {
    jest.resetModules();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  it.each([
    ['default', undefined],
    ['explicit false', 'false'],
    ['explicit true without release verification', 'true']
  ])('blocks %s before any upgrade work on the HA leader', async (_label, setting) => {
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
      versionDeadline: new Date('2025-10-06T00:00:00Z')
    });
    updater.getSwVerUpdaterInstance.mockReturnValue({ getLatestSwVersions });
    devices.aggregate.mockResolvedValue([
      { _id: 'org', devices: [{ _id: 'device', versions: { device: '6.5.18' } }] }
    ]);
    queueUpgradeJobs.mockResolvedValue([{ id: 1 }]);
    devices.updateMany.mockResolvedValue({ nModified: 1 });

    task.start();
    const [, run] = periodic.registerTask.mock.lastCall;
    run();
    expect(ha.runIfActive).toHaveBeenCalledTimes(1);
    const [runAsLeader] = ha.runIfActive.mock.lastCall;
    await runAsLeader();

    expect(getLatestSwVersions).not.toHaveBeenCalled();
    expect(updater.getSwVerUpdaterInstance).not.toHaveBeenCalled();
    expect(devices.aggregate).not.toHaveBeenCalled();
    expect(queueUpgradeJobs).not.toHaveBeenCalled();
    expect(devices.updateMany).not.toHaveBeenCalled();
    expect(configs.get('automaticDeviceUpgradeEnabled')).toBe(false);
  });
});
