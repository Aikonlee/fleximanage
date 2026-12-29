/** @jest-environment node */
jest.mock('../models/netflowSettings', () => ({ isCollectorIp: () => true }));
jest.mock('../websocket/Connections', () => jest.fn());
jest.mock('../netflow/wiring', () => ({ createNetflowDeviceSender: jest.fn() }));

const Service = require('../services/NetflowService');
const getConnections = require('../websocket/Connections');
const { createNetflowDeviceSender } = require('../netflow/wiring');

beforeEach(() => jest.resetAllMocks());

test('enabled PUT obtains the advertisement through the default device sender', async () => {
  const connections = { deviceSendMessage: jest.fn() };
  getConnections.mockReturnValue(connections);
  const builds = { agentBuild: 'agent-1', vppBuild: 'vpp-1' };
  const fetchAdvertisement = jest.fn().mockResolvedValue({
    ...builds, contract: 1, versions: [10]
  });
  createNetflowDeviceSender.mockReturnValue({ fetchAdvertisement });
  const devices = { findOne: jest.fn().mockResolvedValue({ machineId: 'edge' }) };
  const model = { create: jest.fn(async data => ({ ...data, revision: 1, state: 'pending' })) };
  const service = new Service({ model, devices, allowlist: [{ ...builds, version: 10 }] });
  expect(getConnections).not.toHaveBeenCalled();
  const result = await service.settingsPUT(null, {
    user: { defaultOrg: { _id: 'org' } },
    params: { deviceId: 'device' },
    body: {
      enabled: true, version: 10, revision: 0, collectorIp: '192.0.2.10', collectorPort: 2055
    }
  });
  expect(createNetflowDeviceSender).toHaveBeenCalledWith({ connections });
  expect(fetchAdvertisement).toHaveBeenCalledWith('edge');
  expect(result.code).toBe(200);
});
