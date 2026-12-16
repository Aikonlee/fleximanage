/** @jest-environment node */
const mockError = jest.fn();
const mockSend = jest.fn();
let mockProvider;
jest.mock('../../logging/logging', () => () => ({ error: mockError }));
jest.mock('../../configs', () => () => ({ get: () => mockProvider }));
jest.mock('nodemailer', () => ({
  createTransport: () => ({ sendMail: mockSend, close: jest.fn() })
}));
jest.mock('fetch-with-proxy', () => ({}));

test.each(['smtp', 'wecom'])('%s logs only safe failure metadata', async provider => {
  jest.resetModules();
  mockError.mockClear();
  mockProvider = provider;
  const mailer = require('../mailer')();
  const error = Object.assign(new Error('rejected private@example.com'), {
    code: 'EREJECTED', envelope: 'secret'
  });
  mockSend.mockImplementation((options, cb) => cb(error));
  mailer.sendMailWecom = jest.fn().mockRejectedValue(error);
  await expect(mailer.sendMailHTML('envelope', 'sender', 'private@example.com,b@example.com',
    'private subject', 'private html')).rejects.toBe(error);
  expect(mockError.mock.calls).toEqual([['Send mail error', {
    params: { provider, recipientCount: 2, code: 'EREJECTED' }
  }]]);
});
