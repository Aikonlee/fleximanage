// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2019-2020  flexiWAN Ltd.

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

jest.mock('../../configs', () => () => ({ get: jest.fn() }));
jest.mock('../../periodic/deviceStatus', () => {
  const status = { setDeviceState: jest.fn() };
  return () => status;
});
jest.mock('../DevSwVersionUpdateManager', () => {
  const updater = { getLatestDevSwVersion: jest.fn() };
  return { getSwVerUpdaterInstance: () => updater };
});
jest.mock('../../utils/deviceQueue', () => {
  const queue = { addJob: jest.fn().mockResolvedValue({ id: 1 }) };
  return () => queue;
});
jest.mock('../../models/devices', () => ({ devices: { updateMany: jest.fn() } }));
jest.mock('../../logging/logging', () => () => ({ info: jest.fn(), warn: jest.fn() }));

const { apply } = require('../applyUpgrade');
const { getLatestDevSwVersion } = require('../DevSwVersionUpdateManager')
  .getSwVerUpdaterInstance();
const { setDeviceState } = require('../../periodic/deviceStatus')();
const { addJob } = require('../../utils/deviceQueue')();
const { devices } = require('../../models/devices');

const makeDevice = (id, version) => ({
  _id: id,
  machineId: id,
  hostname: id,
  versions: { device: version, agent: '6.5.19' }
});
const user = { username: 'operator' };
const data = { org: 'org' };
const target = '6.5.19';

beforeEach(() => {
  jest.clearAllMocks();
  getLatestDevSwVersion.mockResolvedValue(target);
});

it.each([
  ['higher', '6.6.3', 'Downgrades are disabled'],
  ['equal', target, 'already at the target version'],
  ['invalid', '6.5', 'invalid or missing device version'],
  ['missing', undefined, 'invalid or missing device version']
])('skips a device with a %s installed version', async (label, version, reason) => {
  const result = await apply([makeDevice('edge', version)], user, data);

  expect(result).toEqual({
    ids: [],
    status: 'partially completed',
    message: expect.stringContaining(reason)
  });
  expect(addJob).not.toHaveBeenCalled();
  expect(setDeviceState).not.toHaveBeenCalled();
  expect(devices.updateMany).not.toHaveBeenCalled();
});

it.each(['6.5', undefined])('skips all devices for target %s', async version => {
  getLatestDevSwVersion.mockResolvedValue(version);

  const result = await apply([makeDevice('edge', '6.5.18')], user, data);

  expect(result).toEqual({
    ids: [],
    status: 'partially completed',
    message: expect.stringContaining('invalid or missing target version')
  });
  expect(addJob).not.toHaveBeenCalled();
  expect(setDeviceState).not.toHaveBeenCalled();
  expect(devices.updateMany).not.toHaveBeenCalled();
});

it('queues a lower installed version and preserves the successful response', async () => {
  const result = await apply([makeDevice('lower', '6.5.9')], user, data);

  expect(addJob).toHaveBeenCalledTimes(1);
  expect(addJob.mock.lastCall[3].tasks).toEqual([
    { entity: 'agent', message: 'upgrade-device-sw', params: { version: target } }
  ]);
  expect(result).toEqual({ ids: [1], status: 'completed', message: '' });
});

it('only queues and sets pending flags for eligible devices in a mixed request', async () => {
  const result = await apply([
    makeDevice('higher', '6.6.3'),
    makeDevice('lower', '6.5.9'),
    makeDevice('equal', target),
    { ...makeDevice('missing'), versions: undefined }
  ], user, data);

  expect(result).toEqual({
    ids: [1],
    status: 'partially completed',
    message: expect.stringContaining('Downgrades are disabled')
  });
  expect(addJob).toHaveBeenCalledTimes(1);
  expect(addJob.mock.lastCall.slice(0, 3)).toEqual(['lower', user.username, data.org]);
  expect(setDeviceState).toHaveBeenCalledTimes(1);
  expect(setDeviceState).toHaveBeenCalledWith('lower', 'pending');
  expect(devices.updateMany).toHaveBeenCalledTimes(1);
  expect(devices.updateMany).toHaveBeenCalledWith(
    { _id: { $in: ['lower'] }, org: data.org },
    { $set: { 'upgradeSchedule.jobQueued': true } },
    { upsert: false }
  );
});
