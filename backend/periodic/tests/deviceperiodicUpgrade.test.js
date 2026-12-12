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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

jest.mock('../../configs', () => {
  const configs = { get: jest.fn() };
  return () => configs;
});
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

const configs = require('../../configs')();
const periodic = require('../periodic')();
const ha = require('../../utils/highAvailability')();
const updater = require('../../deviceLogic/DevSwVersionUpdateManager');
const { queueUpgradeJobs } = require('../../deviceLogic/applyUpgrade');
const { devices } = require('../../models/devices');
const task = require('../deviceperiodicUpgrade')();

const now = new Date('2025-10-07T12:00:00Z');
const expiredDeadline = new Date('2025-10-06T00:00:00Z');
const target = '6.5.19';
const getLatestSwVersions = jest.fn();

const runTask = async (
  versionDeadline = expiredDeadline,
  version = target,
  document = { versions: { device: version }, versionDeadline }
) => {
  getLatestSwVersions.mockResolvedValue(document);
  updater.getSwVerUpdaterInstance.mockReturnValue({ getLatestSwVersions });
  task.start();
  const [, run] = periodic.registerTask.mock.lastCall;
  run();
  const [runAsLeader] = ha.runIfActive.mock.lastCall;
  await runAsLeader();
};

describe('scheduled device upgrades', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    configs.get.mockImplementation(key => key === 'automaticDeviceUpgradeEnabled');
    jest.useFakeTimers().setSystemTime(now);
    devices.aggregate.mockResolvedValue([]);
    devices.updateMany.mockResolvedValue({ nModified: 2 });
    queueUpgradeJobs.mockResolvedValue([{ id: 1 }, { id: 2 }]);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('keeps retry and pending filters and applies the schedule before the deadline', async () => {
    const filters = [
      { 'versions.device': { $ne: target } },
      { 'upgradeSchedule.jobQueued': { $ne: true } },
      {
        $or: [
          { 'upgradeSchedule.latestTry': { $exists: false } },
          { 'upgradeSchedule.latestTry': null },
          { 'upgradeSchedule.latestTry': { $lte: new Date('2025-10-06T12:00:00Z') } }
        ]
      }
    ];
    const group = { $group: { _id: '$org', devices: { $push: '$$ROOT' } } };

    await runTask();
    expect(devices.aggregate).toHaveBeenLastCalledWith([{ $match: { $and: filters } }, group]);

    await runTask(new Date('2025-10-08T00:00:00Z'));
    expect(devices.aggregate).toHaveBeenLastCalledWith([
      { $match: { $and: [...filters, { 'upgradeSchedule.time': { $lte: now } }] } },
      group
    ]);
  });

  it('dispatches and marks pending only devices with a lower valid version', async () => {
    const older = [
      { _id: 'older-patch', versions: { device: '6.5.9' } },
      { _id: 'previous-patch', versions: { device: '6.5.18', vpp: '19.01-rc0' } }
    ];
    const skipped = [
      { _id: 'X-1', versions: { device: '6.6.2' } },
      { _id: 'X-2', versions: { device: '6.6.2' } },
      { _id: 'X-3', versions: { device: '6.6.3' } },
      { _id: 'same', versions: { device: target } },
      { _id: 'same-numeric', versions: { device: '6.5.019' } },
      { _id: 'newer-patch', versions: { device: '6.5.100' } },
      { _id: 'malformed', versions: { device: '5.5.bad' } },
      { _id: 'suffixed', versions: { device: '6.5.18-rc0' } },
      { _id: 'missing-patch', versions: { device: '6.4' } },
      { _id: 'empty-patch', versions: { device: '6.5.' } },
      { _id: 'wrong-type', versions: { device: ['6.5.18'] } },
      { _id: 'missing-device', versions: {} },
      { _id: 'missing-versions' }
    ];
    devices.aggregate.mockResolvedValue([
      { _id: 'mixed-org', devices: [...older, ...skipped] },
      { _id: 'skipped-org', devices: skipped }
    ]);

    await runTask();

    expect(queueUpgradeJobs).toHaveBeenCalledTimes(1);
    expect(queueUpgradeJobs).toHaveBeenCalledWith(older, 'system', 'mixed-org', target);
    expect(devices.updateMany).toHaveBeenCalledTimes(1);
    expect(devices.updateMany).toHaveBeenCalledWith(
      { _id: { $in: ['older-patch', 'previous-patch'] }, org: 'mixed-org' },
      { $set: { 'upgradeSchedule.jobQueued': true, 'upgradeSchedule.latestTry': now } }
    );
  });

  it('queues a due manual schedule with automatic upgrades disabled after the deadline', async () => {
    configs.get.mockReturnValue(false);
    const device = {
      _id: 'manual-device',
      versions: { device: '6.5.18' },
      upgradeSchedule: { manual: true, time: now, jobQueued: false, latestTry: null }
    };
    devices.aggregate.mockResolvedValue([{ _id: 'org', devices: [device] }]);
    devices.updateMany.mockResolvedValue({ nModified: 1 });
    queueUpgradeJobs.mockResolvedValue([{ id: 1 }]);

    await runTask();

    expect(devices.aggregate).toHaveBeenCalledWith([
      {
        $match: {
          $and: [
            { 'versions.device': { $ne: target } },
            { 'upgradeSchedule.jobQueued': { $ne: true } },
            {
              $or: [
                { 'upgradeSchedule.latestTry': { $exists: false } },
                { 'upgradeSchedule.latestTry': null },
                { 'upgradeSchedule.latestTry': { $lte: new Date('2025-10-06T12:00:00Z') } }
              ]
            },
            { 'upgradeSchedule.manual': true },
            { 'upgradeSchedule.time': { $lte: now } }
          ]
        }
      },
      { $group: { _id: '$org', devices: { $push: '$$ROOT' } } }
    ]);
    expect(queueUpgradeJobs).toHaveBeenCalledTimes(1);
    expect(queueUpgradeJobs).toHaveBeenCalledWith([device], 'system', 'org', target);
    expect(devices.updateMany).toHaveBeenCalledWith(
      { _id: { $in: [device._id] }, org: 'org' },
      { $set: { 'upgradeSchedule.jobQueued': true, 'upgradeSchedule.latestTry': now } }
    );
  });

  it.each([null, '6.6.bad'])(
    'does not query manual schedules with an invalid target %p', async version => {
      configs.get.mockReturnValue(false);
      await runTask(expiredDeadline, version);

      expect(devices.aggregate).not.toHaveBeenCalled();
      expect(queueUpgradeJobs).not.toHaveBeenCalled();
    }
  );

  it.each([null, { versions: {}, versionDeadline: expiredDeadline }])(
    'does not query devices without a valid global target %p', async document => {
      await runTask(expiredDeadline, target, document);

      expect(devices.aggregate).not.toHaveBeenCalled();
      expect(queueUpgradeJobs).not.toHaveBeenCalled();
    }
  );

  it.each([null, new Date(NaN)])('does not treat invalid deadline %p as expired', async due => {
    await runTask(due);

    expect(devices.aggregate).not.toHaveBeenCalled();
    expect(queueUpgradeJobs).not.toHaveBeenCalled();
  });

  it('does not dispatch jobs when the target version is invalid', async () => {
    devices.aggregate.mockResolvedValue([
      { _id: 'org', devices: [{ _id: 'device', versions: { device: '6.5.18' } }] }
    ]);

    await runTask(expiredDeadline, '6.6.bad');

    expect(queueUpgradeJobs).not.toHaveBeenCalled();
    expect(devices.updateMany).not.toHaveBeenCalled();
  });
});
