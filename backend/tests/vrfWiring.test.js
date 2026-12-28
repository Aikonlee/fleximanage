/** @jest-environment node */
jest.mock('../configs', () => { throw new Error('Unexpected config import'); });
jest.mock('../utils/deviceQueue', () => { throw new Error('Unexpected queue import'); });
jest.mock('../mongoConns.js', () => { throw new Error('Unexpected database import'); });

const {
  createVrfDeviceSender,
  createVrfReconcileRecorder
} = require('../vrf/wiring');

const ad = {
  contract: 1,
  linuxBuild: 'linux-build',
  agentBuild: 'agent-build',
  vppBuild: 'vpp-build'
};

function transport (implementation) {
  return { deviceSendMessage: jest.fn(implementation) };
}

test('sender validates connections', () => {
  expect(() => createVrfDeviceSender()).toThrow(TypeError);
  expect(() => createVrfDeviceSender({ connections: {} })).toThrow(TypeError);
});

test.each([
  ['', { ok: true, message: { vrf: ad } }],
  ['machine', { ok: false, message: { vrf: ad } }],
  ['machine', { ok: true, message: 'not an object' }],
  ['machine', { ok: true, message: {} }],
  ['machine', { ok: true, message: { vrf: { ...ad, contract: 2 } } }],
  ['machine', { ok: true, message: { vrf: { ...ad, linuxBuild: '' } } }]
])('fetchAdvertisement returns null for invalid reply or id', async (machineId, reply) => {
  const connections = transport(async () => reply);
  const sender = createVrfDeviceSender({ connections });
  expect(await sender.fetchAdvertisement(machineId)).toBeNull();
  if (machineId) {
    expect(connections.deviceSendMessage).toHaveBeenCalledWith(
      null, machineId,
      { entity: 'agent', message: 'get-device-info', params: {} },
      10000
    );
  } else {
    expect(connections.deviceSendMessage).not.toHaveBeenCalled();
  }
});

test('fetchAdvertisement returns an immutable parsed advertisement', async () => {
  const connections = transport(async () => ({ ok: 1, message: { vrf: ad } }));
  const sender = createVrfDeviceSender({ connections });
  const parsed = await sender.fetchAdvertisement('machine');
  expect(parsed).toEqual(ad);
  expect(parsed).not.toBe(ad);
  expect(Object.isFrozen(parsed)).toBe(true);
});

test('fetchAdvertisement converts transport errors to null', async () => {
  const sender = createVrfDeviceSender({
    connections: transport(async () => { throw new Error('offline'); })
  });
  await expect(sender.fetchAdvertisement('machine')).resolves.toBeNull();
});

test('sendTask rejects unsupported request names', async () => {
  const connections = transport();
  const sender = createVrfDeviceSender({ connections });
  await expect(sender.sendTask('machine', 'get-device-info', {}))
    .rejects.toMatchObject({ errorCode: 'UNSUPPORTED' });
  expect(connections.deviceSendMessage).not.toHaveBeenCalled();
});

test.each(['UNSUPPORTED', 'INVALID_CONFIG', 'APPLY_FAILED', 'TIMEOUT', 'MISMATCH'])(
  'sendTask preserves agent error code %s', async errorCode => {
    const connections = transport(async () => ({
      ok: true,
      message: { contract: 1, generation: 3, ok: false, errorCode }
    }));
    const sender = createVrfDeviceSender({ connections });
    await expect(sender.sendTask('machine', 'vrf.replace', { generation: 3 }))
      .rejects.toMatchObject({ errorCode });
  }
);

test.each([
  [async () => { throw Object.assign(new Error('offline'), { errorCode: 'TIMEOUT' }); }, 'TIMEOUT'],
  [async () => { throw new Error('offline'); }, 'APPLY_FAILED'],
  [async () => ({ ok: false, message: { errorCode: 'INVALID_CONFIG' } }), 'INVALID_CONFIG'],
  [async () => ({ ok: true, message: { ok: false, errorCode: 'not-allowed' } }), 'APPLY_FAILED'],
  [async () => ({ ok: true, message: { ok: 1 } }), 'APPLY_FAILED'],
  [async () => ({ ok: true, message: null }), 'APPLY_FAILED']
])('sendTask maps failures to %s', async (implementation, errorCode) => {
  const sender = createVrfDeviceSender({ connections: transport(implementation) });
  await expect(sender.sendTask('machine', 'vrf.read', {})).rejects.toMatchObject({
    errorCode
  });
});

test('sendTask forwards exact request and resolves the contract reply', async () => {
  const reply = { contract: 1, generation: 3, ok: true, errorCode: null, actual: {} };
  const connections = transport(async () => ({ ok: 1, message: reply }));
  const sender = createVrfDeviceSender({ connections });
  await expect(sender.sendTask('machine', 'vrf.read', { contract: 1, generation: 3 }))
    .resolves.toBe(reply);
  expect(connections.deviceSendMessage).toHaveBeenCalledWith(
    null, 'machine',
    { entity: 'agent', message: 'vrf.read', params: { contract: 1, generation: 3 } },
    10000
  );
});

test('reconcile recorder accepts only the exact primitive payload', () => {
  const enqueue = createVrfReconcileRecorder();
  expect(enqueue('vrf.reconcile', { orgId: 'org', deviceId: 7, generation: 1 }))
    .toBeUndefined();
  const invalid = (name, payload) => {
    let thrown;
    try {
      enqueue(name, payload);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: 'INVALID_JOB' });
  };
  for (const [name, payload] of [
    ['other', { orgId: 'org', deviceId: 'device', generation: 1 }],
    ['vrf.reconcile', { orgId: 'org', deviceId: 'device', generation: 1, extra: true }],
    ['vrf.reconcile', { orgId: {}, deviceId: 'device', generation: 1 }],
    ['vrf.reconcile', { orgId: 'org', deviceId: ['device'], generation: 1 }],
    ['vrf.reconcile', { orgId: 'org', deviceId: 'device', generation: 0 }],
    ['vrf.reconcile', {
      orgId: 'org', deviceId: 'device', generation: Number.MAX_SAFE_INTEGER + 1
    }],
    ['vrf.reconcile', { orgId: 'org', deviceId: 'device', generation: 1.5 }],
    ['vrf.reconcile', null]
  ]) {
    invalid(name, payload);
  }
});

test('requiring wiring creates no timers or config/database access', () => {
  jest.useFakeTimers();
  try {
    const timerCount = jest.getTimerCount();
    jest.isolateModules(() => require('../vrf/wiring'));
    expect(jest.getTimerCount()).toBe(timerCount);
  } finally {
    jest.useRealTimers();
  }
});
