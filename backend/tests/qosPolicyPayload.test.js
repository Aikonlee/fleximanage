/** @jest-environment node */
jest.mock('../models/qosPolicies', () => ({}));
jest.mock('../models/devices', () => ({ devices: {} }));
jest.mock('../deviceLogic/appIdentification', () => ({}));
jest.mock('../deviceLogic/qosTrafficMap', () => ({}));
jest.mock('../configs', () => () => ({ get: jest.fn() }));
jest.mock('../logging/logging', () => () => ({}));
jest.mock('../utils/deviceQueue', () => () => ({}));
jest.mock('../versioning', () => ({}));
jest.mock('../deviceLogic/validators', () => ({}));
jest.mock('../utils/helpers', () => ({ toCamelCase: require('lodash/camelCase') }));

const { convertParameters } = require('../deviceLogic/qosPolicy');

const policy = {
  name: 'WAN',
  advanced: true,
  outbound: {
    realtime: { bandwidthLimitPercent: 30, dscpRewrite: 'EF' },
    'best-effort': { weight: 5, dscpRewrite: 'CS1' }
  }
};

test('enables classification with custom thresholds and no interface-wide RX limit', () => {
  const inbound = { policerBandwidthLimitPercent: { high: 20, medium: 15, low: 10 } };
  expect(convertParameters({ ...policy, inbound }).inbound).toEqual({
    enabled: true,
    enforceRxBandwidthLimit: false,
    policerBandwidthLimitPercent: { high: 20, medium: 15, low: 10 }
  });
});

test('missing inbound settings enable classification with default thresholds', () => {
  expect(convertParameters(policy).inbound).toEqual({
    enabled: true,
    enforceRxBandwidthLimit: false,
    policerBandwidthLimitPercent: { high: 100, medium: 80, low: 65 }
  });
});

test('initializes interfaces and preserves outbound scheduling', () => {
  const params = convertParameters(policy);
  expect(params.interfaces).toEqual([]);
  expect(params.outbound.scheduling).toEqual({
    realtimeQueue: { bandwidthLimitPercent: 30, dscpRewrite: 'EF' },
    bestEffortQueue: { weight: 5, dscpRewrite: 'CS1' }
  });
});

test('non-advanced policies force CS0 for realtime and data queues', () => {
  const { scheduling } = convertParameters({ ...policy, advanced: false }).outbound;
  expect(scheduling.realtimeQueue.dscpRewrite).toBe('CS0');
  expect(scheduling.bestEffortQueue.dscpRewrite).toBe('CS0');
});
