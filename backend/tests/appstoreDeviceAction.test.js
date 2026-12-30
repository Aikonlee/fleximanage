/** @jest-environment node */
'use strict';

const mockLogic = {
  validateDeviceConfigurationRequest: jest.fn(),
  validateInstallRequest: jest.fn(),
  validateUninstallRequest: jest.fn(),
  performApplicationAction: jest.fn(),
  selectConfigurationParams: jest.fn()
};
jest.mock('../models/applications', () => ({ findOne: jest.fn() }));
jest.mock('../models/devices', () => ({ devices: { findOne: jest.fn() } }));
jest.mock('../models/applicationStore', () => ({}));
jest.mock('../utils/membershipUtils', () => ({ getAccessTokenOrgList: jest.fn() }));
jest.mock('../deviceLogic/dispatcher', () => ({ apply: jest.fn() }));
jest.mock('../applicationLogic/applications', () => () => mockLogic);
jest.mock('../periodic/deviceStatus', () => () => ({}));
jest.mock('../utils/applicationSecrets', () => ({ stripExposedConfigurationSecrets: app => app }));
jest.mock('../logging/logging', () => () => ({}));
jest.mock('../utils/filterUtils', () => ({}));

const { Types: { ObjectId } } = require('mongoose');
const applications = require('../models/applications');
const { devices } = require('../models/devices');
const { getAccessTokenOrgList } = require('../utils/membershipUtils');
const dispatcher = require('../deviceLogic/dispatcher');
const { appstorePurchasedIdActionPOST } = require('../services/ApplicationsService');

const id = String(new ObjectId());
const deviceId = String(new ObjectId());
const org = String(new ObjectId());
const user = { name: 'tester' };
const identifier = 'com.flexiwan.monitorntop';
const interfaces = ['eth0'];
const result = { ids: [1749], status: 'completed', message: '' };
let app, device;

beforeEach(() => {
  jest.resetAllMocks();
  app = {
    _id: new ObjectId(id),
    appStoreApp: { _id: new ObjectId(), identifier, versions: [] },
    configuration: { serverPort: 3000, keys: ['secret'], adminPassword: 'secret' }
  };
  device = { _id: deviceId, applications: [] };
  getAccessTokenOrgList.mockResolvedValue([org]);
  applications.findOne.mockReturnValue({ populate: jest.fn().mockReturnThis(), lean: () => app });
  devices.findOne.mockResolvedValue(device);
  mockLogic.validateDeviceConfigurationRequest.mockResolvedValue({ valid: true });
  mockLogic.validateInstallRequest.mockResolvedValue({ valid: true });
  mockLogic.validateUninstallRequest.mockResolvedValue({ valid: true });
  dispatcher.apply.mockResolvedValue({ ...result, configuration: app.configuration });
});

function request (action, params = { deviceId, interfaces }) {
  return appstorePurchasedIdActionPOST({ id, org, action, params }, { user });
}

async function expectFailure (action, params, code, error) {
  expect(await request(action, params)).toMatchObject({ code, error });
  expect(dispatcher.apply).not.toHaveBeenCalled();
  expect(mockLogic.performApplicationAction).not.toHaveBeenCalled();
}

test('install scopes both lookups and returns only queue details', async () => {
  expect(await request('install')).toEqual({ code: 202, payload: result });
  expect(getAccessTokenOrgList).toHaveBeenCalledWith(user, org, true);
  expect(applications.findOne).toHaveBeenCalledWith({ _id: id, org: { $in: [org] } });
  expect(devices.findOne).toHaveBeenCalledWith({ _id: deviceId, org: { $in: [org] } });
  expect(mockLogic.validateDeviceConfigurationRequest).toHaveBeenCalledWith(
    identifier, app, { interfaces }, [device]);
  expect(mockLogic.validateInstallRequest).toHaveBeenCalledWith(identifier, app, device);
  expect(dispatcher.apply).toHaveBeenCalledTimes(1);
  expect(dispatcher.apply).toHaveBeenCalledWith([device], 'application', user, {
    org, meta: { op: 'install', id, deviceConfiguration: { interfaces } }
  });
});

test('foreign or unknown device', async () => {
  devices.findOne.mockResolvedValue(null);
  await expectFailure('install', undefined, 404, 'Device not found');
});

test.each([null, {}, { deviceId: '123456789012' }, { deviceId: 'z'.repeat(24) }])(
  'invalid params %j', async params => {
    await expectFailure('install', params, 400, 'Invalid device id');
    expect(devices.findOne).not.toHaveBeenCalled();
  });

test.each([{ deviceId }, { deviceId, interfaces: [] }])('missing interfaces %j', async params => {
  await expectFailure('install', params, 400, 'At least one interface is required');
});

test.each([['unknown'], ['eth0', 'eth0']])('invalid interface %s', async (...names) => {
  const err = 'Invalid interface selection';
  mockLogic.validateDeviceConfigurationRequest.mockResolvedValue({ valid: false, err });
  await expectFailure('install', { deviceId, interfaces: names }, 400, err);
});

test('missing server port', async () => {
  delete app.configuration.serverPort;
  const err = 'NTOP-NG server port is not configured';
  mockLogic.validateInstallRequest.mockResolvedValue({ valid: false, err });
  await expectFailure('install', undefined, 400, err);
});

test.each(['installed', 'installing'])('install conflict when %s', async status => {
  device.applications.push({ app: id, status });
  await expectFailure('install', undefined, 409, 'Application is already installed on this device');
});

test('uninstall queues without configuration', async () => {
  device.applications.push({ app: id, status: 'installed' });
  expect(await request('uninstall', { deviceId })).toEqual({ code: 202, payload: result });
  expect(mockLogic.validateUninstallRequest).toHaveBeenCalledWith(identifier, app, [device]);
  expect(dispatcher.apply).toHaveBeenCalledTimes(1);
  expect(dispatcher.apply).toHaveBeenCalledWith([device], 'application', user, {
    org, meta: { op: 'uninstall', id }
  });
});

test('uninstall requires a matching app', async () => {
  device.applications.push({ app: new ObjectId(), status: 'installed' });
  await expectFailure('uninstall', { deviceId }, 400,
    'Application is not installed on this device');
});

test('uninstall in progress', async () => {
  device.applications.push({ app: id, status: 'uninstalling' });
  await expectFailure('uninstall', { deviceId }, 409,
    'Application is already being uninstalled from this device');
});

test('uninstall validation error', async () => {
  device.applications.push({ app: id, status: 'installed' });
  mockLogic.validateUninstallRequest.mockResolvedValue({ valid: false, err: 'blocked' });
  await expectFailure('uninstall', { deviceId }, 400, 'blocked');
});

test('unsupported action', async () => {
  await expectFailure('config', {}, 400, 'The action config is not supported');
});

test('dispatcher error preserves status', async () => {
  dispatcher.apply.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }));
  expect(await request('install')).toMatchObject({ code: 503, error: 'unavailable' });
});

test('remote VPN delegates certificate creation', async () => {
  app.appStoreApp.identifier = 'com.flexiwan.remotevpn';
  mockLogic.performApplicationAction.mockResolvedValue({ err: '' });
  expect((await request('createCertificates', {})).code).toBe(200);
  expect(mockLogic.performApplicationAction).toHaveBeenCalledWith(
    'com.flexiwan.remotevpn', app, 'createCertificates', {});
  expect(dispatcher.apply).not.toHaveBeenCalled();
});
