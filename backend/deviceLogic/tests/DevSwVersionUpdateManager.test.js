// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2020  flexiWAN Ltd.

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

jest.mock('../../configs', () => () => ({ get: () => '6.0.0' }));
jest.mock('../../utils/fetchUtils', () => ({ fetchWithRetry: jest.fn() }));
jest.mock('../../logging/logging', () => {
  const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn() };
  return () => logger;
});
jest.mock('../../notifications/notifications', () => {
  const notifications = { sendNotifications: jest.fn() };
  return () => notifications;
});
jest.mock('../../models/deviceSwVersions', () => ({
  findOne: jest.fn(),
  lean: jest.fn(),
  findOneAndUpdate: jest.fn()
}));
jest.mock('../../models/devices', () => ({ devices: { aggregate: jest.fn() } }));

const { fetchWithRetry } = require('../../utils/fetchUtils');
const logger = require('../../logging/logging')();
const { sendNotifications } = require('../../notifications/notifications')();
const globalVersion = require('../../models/deviceSwVersions');
const { devices } = require('../../models/devices');
const manager = require('../DevSwVersionUpdateManager').getSwVerUpdaterInstance();

const now = new Date('2025-10-07T12:00:00Z');
const expired = new Date('2025-10-06T00:00:00Z');
const deadline = new Date('2025-11-01T00:00:00Z');
const current = {
  _id: 'target-id',
  versions: { device: '6.5.19', agent: '6.4.0', vpp: '19.01-rc0' },
  versionDeadline: expired
};
const release = (device, distributionDueDate = deadline.toISOString()) => ({
  device,
  components: { agent: { version: '6.4.0' }, vpp: { version: '19.01-rc0' } },
  distributionDueDate
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers().setSystemTime(now);
  globalVersion.findOne.mockReturnValue(globalVersion);
  globalVersion.lean.mockResolvedValue(current);
  globalVersion.findOneAndUpdate.mockResolvedValue({ _id: current._id });
  devices.aggregate.mockResolvedValue([]);
});

afterEach(() => {
  jest.useRealTimers();
});

describe('repository polling', () => {
  it.each(['6.5.18', '6.4.100', '6.5.19', '6.5.019', '6.6', '6.6.bad', undefined,
    ['6.6.2'], '7.0.0'])('ignores repository device version %p', async version => {
    fetchWithRetry.mockResolvedValue(release(version, expired.toISOString()));

    await manager.pollDevSwRepo();

    expect(globalVersion.findOneAndUpdate).not.toHaveBeenCalled();
    expect(devices.aggregate).not.toHaveBeenCalled();
  });

  it('keeps the global target when the repository moves back from a higher version', async () => {
    globalVersion.lean.mockResolvedValue({
      ...current, versions: { ...current.versions, device: '6.6.3' }
    });
    fetchWithRetry.mockResolvedValue(release('6.5.19'));

    await manager.pollDevSwRepo();

    expect(globalVersion.findOneAndUpdate).not.toHaveBeenCalled();
    expect(devices.aggregate).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(expect.stringMatching(/downgrade/i));
  });

  it('renews an expired deadline without notifying when versions are unchanged', async () => {
    fetchWithRetry.mockResolvedValue(release(current.versions.device));

    await manager.pollDevSwRepo();

    expect(globalVersion.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: current._id, 'versions.device': current.versions.device },
      { $set: { versions: current.versions, versionDeadline: deadline } },
      expect.objectContaining({ upsert: false })
    );
    expect(devices.aggregate).not.toHaveBeenCalled();
    expect(sendNotifications).not.toHaveBeenCalled();
  });

  it('updates component-only release without notifying a device upgrade', async () => {
    const body = release('6.5.19');
    body.components.agent.version = '6.6.2';
    fetchWithRetry.mockResolvedValue(body);

    await manager.pollDevSwRepo();

    expect(globalVersion.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ _id: current._id, 'versions.device': '6.5.19' }),
      {
        $set: {
          versions: { ...current.versions, agent: '6.6.2', device: '6.5.19' },
          versionDeadline: deadline
        }
      },
      expect.objectContaining({ upsert: false })
    );
    expect(devices.aggregate).not.toHaveBeenCalled();
    expect(sendNotifications).not.toHaveBeenCalled();
  });

  it.each([null, '', 'invalid deadline', false])('rejects deadline %p', async badDeadline => {
    fetchWithRetry.mockResolvedValue(release('6.6.2', badDeadline));

    await manager.pollDevSwRepo();

    expect(globalVersion.findOneAndUpdate).not.toHaveBeenCalled();
    expect(devices.aggregate).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/invalid.*deadline/i));
  });

  it.each([{}, { versions: {} }, { versions: { device: '6.6' } }])(
    'preserves an invalid stored target %p', async stored => {
      globalVersion.lean.mockResolvedValue(stored);
      fetchWithRetry.mockResolvedValue(release('6.6.2'));

      await manager.pollDevSwRepo();

      expect(globalVersion.findOneAndUpdate).not.toHaveBeenCalled();
      expect(devices.aggregate).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/invalid.*stored/i));
    }
  );

  it.each([
    [expired, deadline],
    [null, deadline],
    [new Date('2025-10-08T00:00:00Z'), new Date('2025-10-08T00:00:00Z')],
    [new Date('2025-12-01T00:00:00Z'), deadline]
  ])('updates a newer mixed-component release with the effective deadline', async (prior, due) => {
    globalVersion.lean.mockResolvedValue({ ...current, versionDeadline: prior });
    const body = release('6.6.2');
    body.components.device = { version: '6.4.0' };
    fetchWithRetry.mockResolvedValue(body);
    devices.aggregate.mockResolvedValue([
      { _id: 'org', devices: [{ _id: 'older', name: 'Older', version: '6.5.19' }] }
    ]);

    await manager.pollDevSwRepo();

    expect(globalVersion.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ _id: current._id, 'versions.device': '6.5.19' }),
      { $set: { versions: { ...current.versions, device: '6.6.2' }, versionDeadline: due } },
      expect.objectContaining({ upsert: false })
    );
    expect(sendNotifications).toHaveBeenCalledTimes(1);
  });

  it('takes a first target when no global document exists', async () => {
    globalVersion.lean.mockResolvedValue(null);
    globalVersion.findOneAndUpdate.mockResolvedValue(null);
    fetchWithRetry.mockResolvedValue(release('6.5.19'));

    await manager.pollDevSwRepo();

    expect(globalVersion.findOneAndUpdate).toHaveBeenCalledWith(
      {},
      {
        $setOnInsert: expect.objectContaining({
          versions: current.versions, versionDeadline: deadline
        })
      },
      expect.objectContaining({ upsert: true, new: false })
    );
    expect(devices.aggregate).toHaveBeenCalledTimes(1);
  });

  it('does not notify if another poll initializes the target first', async () => {
    globalVersion.lean.mockResolvedValue(null);
    globalVersion.findOneAndUpdate.mockResolvedValue(current);
    fetchWithRetry.mockResolvedValue(release('6.6.2'));

    await manager.pollDevSwRepo();

    expect(globalVersion.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(devices.aggregate).not.toHaveBeenCalled();
  });

  it('does not notify when a competing update wins', async () => {
    globalVersion.findOneAndUpdate.mockResolvedValue(null);
    fetchWithRetry.mockResolvedValue(release('6.6.2'));

    await manager.pollDevSwRepo();

    expect(globalVersion.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(devices.aggregate).not.toHaveBeenCalled();
  });
});

describe('upgrade notifications', () => {
  it('notifies only lower valid device versions across organizations', async () => {
    const candidate = (_id, version) => ({ _id, name: _id, version });
    devices.aggregate.mockResolvedValue([
      {
        _id: 'mixed-org',
        devices: [
          candidate('older', '6.5.9'), candidate('same', '6.5.019'),
          candidate('X-1', '6.6.2'), candidate('X-2', '6.6.2'), candidate('X-3', '6.6.3'),
          candidate('bad', '5.5.bad'), candidate('short', '6.4'),
          candidate('wrong-type', ['6.5.18']), candidate('missing', undefined)
        ]
      },
      { _id: 'other-org', devices: [candidate('previous-patch', '6.5.18')] }
    ]);

    await manager.notifyUsers(current.versions);

    expect(devices.aggregate).toHaveBeenCalledWith([
      { $match: { 'versions.device': { $ne: '6.5.19' } } },
      {
        $group: {
          _id: '$org',
          devices: { $push: { _id: '$_id', name: '$name', version: '$versions.device' } }
        }
      }
    ]);
    expect(sendNotifications).toHaveBeenCalledTimes(1);
    expect(sendNotifications.mock.lastCall[0].map(({ org, targets }) => [org, targets.deviceId]))
      .toEqual([['mixed-org', 'older'], ['other-org', 'previous-patch']]);
  });

  it('does not query devices for an invalid notification target', async () => {
    await manager.notifyUsers({ device: '6.5' });

    expect(devices.aggregate).not.toHaveBeenCalled();
    expect(sendNotifications).not.toHaveBeenCalled();
  });

  it('does not send an empty notification batch', async () => {
    devices.aggregate.mockResolvedValue([
      { _id: 'org', devices: [{ _id: 'newer', version: '6.6.2' }] }
    ]);

    await manager.notifyUsers(current.versions);

    expect(sendNotifications).not.toHaveBeenCalled();
  });
});
