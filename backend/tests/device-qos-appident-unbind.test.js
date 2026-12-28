/** @jest-environment node */
jest.mock('../models/devices', () => ({
  devices: { bulkWrite: jest.fn(), find: jest.fn() }
}));
jest.mock('../models/appIdentifications', () => ({ getAllAppIdentifications: jest.fn() }));
jest.mock('../configs', () => () => ({ get: jest.fn() }));
jest.mock('../utils/deviceQueue', () => () => ({}));
jest.mock('../logging/logging', () => () => ({ error: jest.fn() }));
jest.mock('../versioning', () => ({}));
jest.mock('../utils/compression', () => jest.fn());

const { devices } = require('../models/devices');
const { getAllAppIdentifications } = require('../models/appIdentifications');
const { getDevicesAppIdentificationJobInfo } = require('../deviceLogic/appIdentification.js');

beforeEach(() => jest.resetAllMocks());

test('install registers qos on all listed devices and targets eligible devices', async () => {
  const requestTime = new Date(2000);
  getAllAppIdentifications.mockResolvedValue({
    meta: { importedUpdatedAt: requestTime, customUpdatedAt: new Date(1000) },
    appIdentifications: []
  });
  devices.find.mockResolvedValue([{ _id: 'eligible' }]);
  const ids = ['eligible', 'current'];
  const result = await getDevicesAppIdentificationJobInfo('org', 'qos', ids, true);
  expect(devices.bulkWrite).toHaveBeenCalledWith([{
    updateMany: {
      filter: { _id: { $in: ids } },
      update: {
        $set: { 'appIdentification.lastRequestTime': requestTime },
        $addToSet: { 'appIdentification.clients': 'qos' }
      }
    }
  }]);
  expect(result.message).toBe('add-application');
  expect(result.installIds).toEqual({ eligible: true });
  expect(result.deviceJobResp).toEqual({ requestTime, message: 'add-application', client: 'qos' });
});

test('unbind selects only installed devices without remaining clients after the pull', async () => {
  const ids = ['empty', 'absent', 'shared', 'neverInstalled'];
  devices.find.mockImplementation(async filter => {
    expect(devices.bulkWrite).toHaveBeenCalledWith([{
      updateMany: {
        filter: { _id: { $in: ids } },
        update: { $pull: { 'appIdentification.clients': 'qos' } }
      }
    }]);
    expect(filter).toEqual({
      _id: { $in: ids },
      'appIdentification.clients.0': { $exists: false },
      'appIdentification.lastUpdateTime': { $ne: null }
    });
    return [{ _id: 'empty' }, { _id: 'absent' }];
  });
  const result = await getDevicesAppIdentificationJobInfo('org', 'qos', ids, false);
  expect(devices.bulkWrite).toHaveBeenCalledTimes(1);
  expect(result.message).toBe('remove-application');
  expect(result.params).toEqual({});
  expect(result.installIds).toEqual({ empty: true, absent: true });
  expect(result.deviceJobResp).toEqual({
    requestTime: null, message: 'remove-application', client: 'qos'
  });
});

test('repeated qos unbind preserves firewall and dispatches nothing', async () => {
  const clients = ['firewall'];
  devices.bulkWrite.mockImplementation(async ([{ updateMany }]) => {
    const client = updateMany.update.$pull['appIdentification.clients'];
    const index = clients.indexOf(client);
    if (index >= 0) clients.splice(index, 1);
  });
  devices.find.mockResolvedValue([]);
  const result = await getDevicesAppIdentificationJobInfo('org', 'qos', ['shared'], false);
  expect(clients).toEqual(['firewall']);
  expect(devices.find).toHaveBeenCalledTimes(1);
  expect(result.installIds).toEqual({});
});

test('null client skips uninstall entirely', async () => {
  const result = await getDevicesAppIdentificationJobInfo('org', null, ['device'], false);
  expect(devices.bulkWrite).not.toHaveBeenCalled();
  expect(devices.find).not.toHaveBeenCalled();
  expect(result.installIds).toEqual({});
  expect(result.deviceJobResp).toEqual({
    requestTime: null, message: 'remove-application', client: null
  });
});
