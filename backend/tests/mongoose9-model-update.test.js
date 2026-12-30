jest.mock('../models/analytics/applicationStats', () => ({
  updateOne: jest.fn().mockResolvedValue({}),
  update: jest.fn().mockResolvedValue({})
}));
jest.mock('../models/notificationsConf', () => ({
  updateOne: jest.fn().mockResolvedValue({}),
  update: jest.fn().mockResolvedValue({})
}));
jest.mock('../models/membership', () => ({ membership: { find: jest.fn() } }));
jest.mock('../utils/membershipUtils', () => ({
  getAccessTokenOrgList: jest.fn().mockResolvedValue(['org'])
}));
jest.mock('../models/validators', () => ({ validateNotificationsSettings: jest.fn() }));
jest.mock('../periodic/periodic', () => () => ({}));
jest.mock('../websocket/Connections', () => () => ({ registerStatusCallback: jest.fn() }));
jest.mock('../models/analytics/deviceStats', () => ({}));
jest.mock('../models/notifications', () => ({}));
jest.mock('../models/organizations', () => ({}));
jest.mock('../models/devices', () => ({}));
jest.mock('../models/users', () => ({}));
jest.mock('../models/tunnels', () => ({}));
jest.mock('../logging/logging', () => () => ({ debug: jest.fn() }));
jest.mock('../notifications/notifications', () => () => ({}));
jest.mock('../configs', () => () => ({
  get: key => (key === 'analyticsUpdateTime' ? 300 : undefined)
}));
jest.mock('../deviceLogic/IKEv2', () => ({}));
jest.mock('../deviceLogic/deviceNotifications', () => ({}));
jest.mock('../limiters/reconfigErrors', () => ({}));
jest.mock('../utils/deviceUtils', () => ({}));
jest.mock('../utils/httpUtils', () => ({ getRedisAuthUrl: () => ({}) }));
jest.mock('../mongoConns', () => () => ({}));
jest.mock('redis', () => ({ createClient: () => ({ on: jest.fn() }) }));

const deviceStatus = require('../periodic/deviceStatus')();
const NotificationsService = require('../services/NotificationsService');
const applicationStats = require('../models/analytics/applicationStats');
const notificationsConf = require('../models/notificationsConf');
const { membership } = require('../models/membership');

test('device status upserts one application stats record per time bucket', () => {
  const stats = { rx_bytes: 42 };
  deviceStatus.updateAnalyticsApplicationsStats('uuid', { org: 'org', deviceObj: 'device' }, [
    { utc: 625, application_stats: { chat: stats } }
  ]);

  expect(applicationStats.updateOne).toHaveBeenCalledTimes(1);
  expect(applicationStats.updateOne).toHaveBeenCalledWith(
    { org: 'org', device: 'device', app: 'chat', time: 600 },
    { $set: { stats } },
    { upsert: true }
  );
  expect(applicationStats.update).not.toHaveBeenCalled();
});

test('an account owner can upsert default notification rules', async () => {
  const account = 'account';
  const user = { _id: 'owner', defaultAccount: { _id: account } };
  const rules = [{ severity: 'critical' }];
  membership.find.mockResolvedValue([{ user: user._id }]);

  await NotificationsService.notificationsConfDefaultPUT({ account, rules }, { user });

  expect(notificationsConf.updateOne).toHaveBeenCalledTimes(1);
  expect(notificationsConf.updateOne).toHaveBeenCalledWith(
    { account }, { $set: { account, rules } }, { upsert: true }
  );
  expect(notificationsConf.update).not.toHaveBeenCalled();
});
