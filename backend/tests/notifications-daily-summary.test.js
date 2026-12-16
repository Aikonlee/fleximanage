/** @jest-environment node */
const mockLogger = { info: jest.fn(), warn: jest.fn() };
const mockSend = jest.fn();
jest.mock('../logging/logging', () => () => mockLogger);
jest.mock('../configs', () => () => ({ get: () => '' }));
jest.mock('../utils/mailer', () => () => ({ sendMailHTML: mockSend }));
jest.mock('../utils/webhooks', () => () => ({}));
jest.mock('../models/notifications', () => ({
  distinct: jest.fn(), find: jest.fn(), updateMany: jest.fn()
}));
jest.mock('../models/notificationsConf', () => ({
  findOne: () => ({ lean: () => ({ signedToDaily: ['user'] }) })
}));
jest.mock('../models/devices', () => ({}));
jest.mock('../models/organizations', () => ({}));
jest.mock('../models/tunnels', () => ({}));
jest.mock('../models/users', () => ({}));

const db = require('../models/notifications');
const manager = require('../notifications/notifications')();
manager.getUsersEmail = async () => ['private@example.com'];
manager.getInfoForEmail = async () => ({});

beforeEach(() => {
  jest.clearAllMocks();
  db.find.mockImplementation(({ org }) => ({
    sort: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    populate: jest.fn().mockReturnThis(),
    lean: () => [
      { _id: 'deleted', targets: {} },
      { _id: org, targets: { deviceId: { name: 'router' } }, time: new Date(), details: org }
    ]
  }));
});

test('failed enumeration stops without sending or updating', async () => {
  db.distinct.mockRejectedValueOnce(new Error('offline'));
  await manager.sendDailySummaryEmail();
  expect(mockSend).not.toHaveBeenCalled();
  expect(db.updateMany).not.toHaveBeenCalled();
});

test('only delivered rows are marked across send and update failures', async () => {
  db.distinct.mockResolvedValueOnce(['failed', 'first', 'second']);
  mockSend.mockRejectedValueOnce(new Error('send failed')).mockImplementationOnce(async () => {
    expect(db.updateMany).not.toHaveBeenCalled();
  });
  db.updateMany.mockRejectedValueOnce(new Error('write failed'));
  await manager.sendDailySummaryEmail();
  expect(mockSend).toHaveBeenCalledTimes(3);
  expect(db.updateMany.mock.calls).toEqual(['first', 'second'].map(org => [
    { org, status: 'unread', _id: { $in: [org] } }, { $set: { status: 'read' } }
  ]));
  expect(mockLogger.warn).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(mockLogger.info.mock.calls)).not.toContain('private@example.com');
});

test('a summary with no surviving devices is skipped', async () => {
  db.distinct.mockResolvedValueOnce(['org']);
  db.find.mockImplementationOnce(() => ({
    sort: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    populate: jest.fn().mockReturnThis(),
    lean: () => [{ _id: 'deleted', targets: {} }]
  }));
  await manager.sendDailySummaryEmail();
  expect(mockSend).not.toHaveBeenCalled();
  expect(db.updateMany).not.toHaveBeenCalled();
});
