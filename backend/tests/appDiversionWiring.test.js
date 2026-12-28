/** @jest-environment node */
jest.mock('../configs', () => { throw new Error('Unexpected config import'); });
jest.mock('../utils/deviceQueue', () => { throw new Error('Unexpected queue import'); });
jest.mock('../mongoConns.js', () => { throw new Error('Unexpected database import'); });

const {
  createAppDiversionDeviceSender,
  createAppDiversionReconcileRecorder
} = require('../appDiversion/wiring');
const { ERROR_CODES } = require('../appDiversion/reconcile');

const ad = {
  contract: 1,
  agentBuild: 'agent-build',
  linuxBuild: 'linux-build',
  vppBuild: 'vpp-build',
  identityKinds: ['app']
};

function transport (implementation) {
  return { deviceSendMessage: jest.fn(implementation) };
}

test('sender requires deviceSendMessage', () => {
  expect(() => createAppDiversionDeviceSender()).toThrow(
    new TypeError('connections.deviceSendMessage is required')
  );
  expect(() => createAppDiversionDeviceSender({ connections: {} })).toThrow(TypeError);
});

test('fetchAdvertisement parses valid app diversion advertisements', async () => {
  const connections = transport(async () => ({
    ok: 1, message: { appDiversion: ad }
  }));
  const sender = createAppDiversionDeviceSender({ connections });
  const parsed = await sender.fetchAdvertisement('machine');
  expect(parsed).toEqual(ad);
  expect(parsed).not.toBe(ad);
  expect(connections.deviceSendMessage).toHaveBeenCalledWith(
    null, 'machine',
    { entity: 'agent', message: 'get-device-info', params: {} },
    10000
  );
});

test.each([
  ['machine', { ok: true, message: {} }],
  ['machine', { ok: true, message: { appDiversion: { ...ad, contract: 2 } } }],
  ['machine', { ok: true, message: { appDiversion: { ...ad, identityKinds: ['user'] } } }],
  ['machine', { ok: false, message: { appDiversion: ad } }],
  ['machine', { ok: true, message: 'not an object' }]
])('fetchAdvertisement returns null for invalid reply or ad', async (machineId, reply) => {
  const sender = createAppDiversionDeviceSender({
    connections: transport(async () => reply)
  });
  await expect(sender.fetchAdvertisement(machineId)).resolves.toBeNull();
});

test('fetchAdvertisement handles transport errors and empty machine ids', async () => {
  const connections = transport(async () => { throw new Error('offline'); });
  const sender = createAppDiversionDeviceSender({ connections });
  await expect(sender.fetchAdvertisement('machine')).resolves.toBeNull();
  await expect(sender.fetchAdvertisement('')).resolves.toBeNull();
  expect(connections.deviceSendMessage).toHaveBeenCalledTimes(1);
});

test.each(['app-diversion.replace', 'app-diversion.read'])(
  'sendTask allows %s and returns the contract reply', async name => {
    const reply = { contract: 1, generation: 3, ok: true, errorCode: null, actual: {} };
    const connections = transport(async () => ({ ok: true, message: reply }));
    const sender = createAppDiversionDeviceSender({ connections });
    await expect(sender.sendTask('machine', name, { generation: 3 })).resolves.toBe(reply);
    expect(connections.deviceSendMessage).toHaveBeenCalledWith(
      null, 'machine',
      { entity: 'agent', message: name, params: { generation: 3 } },
      10000
    );
  }
);

test('sendTask rejects unsupported names without transport', async () => {
  const connections = transport();
  const sender = createAppDiversionDeviceSender({ connections });
  await expect(sender.sendTask('machine', 'get-device-info', {}))
    .rejects.toMatchObject({ errorCode: 'UNSUPPORTED' });
  expect(connections.deviceSendMessage).not.toHaveBeenCalled();
});

test.each([
  [async () => { throw new Error('offline'); }, 'APPLY_FAILED'],
  [async () => { throw Object.assign(new Error('offline'), { errorCode: 'TIMEOUT' }); }, 'TIMEOUT']
])('sendTask maps transport errors to %s', async (implementation, errorCode) => {
  const sender = createAppDiversionDeviceSender({ connections: transport(implementation) });
  await expect(sender.sendTask('machine', 'app-diversion.replace', {}))
    .rejects.toMatchObject({ errorCode });
});

const contractErrorCodes = Object.values(ERROR_CODES);
test.each(contractErrorCodes)(
  'sendTask preserves contract error code %s',
  async errorCode => {
    const sender = createAppDiversionDeviceSender({
      connections: transport(async () => ({
        ok: 1,
        message: { contract: 1, generation: 1, ok: false, errorCode }
      }))
    });
    await expect(sender.sendTask('machine', 'app-diversion.read', {}))
      .rejects.toMatchObject({ errorCode });
  }
);

test.each([
  [{ ok: false, message: { errorCode: 'INVALID_CONFIG' } }, 'INVALID_CONFIG'],
  [{ ok: true, message: { ok: false, errorCode: 'UNKNOWN' } }, 'APPLY_FAILED'],
  [{ ok: true, message: null }, 'APPLY_FAILED']
])('sendTask validates the transport and contract reply', async (reply, errorCode) => {
  const sender = createAppDiversionDeviceSender({
    connections: transport(async () => reply)
  });
  await expect(sender.sendTask('machine', 'app-diversion.read', {}))
    .rejects.toMatchObject({ errorCode });
});

test('reconcile recorder accepts the exact scalar payload and rejects invalid jobs', () => {
  const logger = { debug: jest.fn() };
  const enqueue = createAppDiversionReconcileRecorder({ logger });
  expect(enqueue('app-diversion.reconcile', {
    orgId: 'org', deviceId: 7, generation: 1
  })).toBeUndefined();
  expect(logger.debug).toHaveBeenCalledWith('App diversion reconcile intent recorded');
  const invalid = (name, payload) => {
    let thrown;
    try {
      enqueue(name, payload);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: 'INVALID_JOB' });
  };
  invalid('other', { orgId: 'org', deviceId: 'device', generation: 1 });
  invalid('app-diversion.reconcile', {
    orgId: 'org', deviceId: 'device', generation: 1, extra: true
  });
  invalid('app-diversion.reconcile', { orgId: 'org', deviceId: 'device', generation: 0 });
  invalid('app-diversion.reconcile', { orgId: 'org', deviceId: 'device', generation: 1.5 });
  invalid('app-diversion.reconcile', {
    orgId: 'org', deviceId: 'device', generation: Number.MAX_SAFE_INTEGER + 1
  });
  invalid('app-diversion.reconcile', {
    orgId: 'org', deviceId: 'device', generation: 1, ['__proto__']: 'polluted'
  });
  invalid('app-diversion.reconcile', Object.assign(Object.create({ extra: true }), {
    orgId: 'org', deviceId: 'device', generation: 1
  }));
});

test('requiring wiring creates no timers', () => {
  jest.useFakeTimers();
  try {
    const timerCount = jest.getTimerCount();
    jest.isolateModules(() => require('../appDiversion/wiring'));
    expect(jest.getTimerCount()).toBe(timerCount);
  } finally {
    jest.useRealTimers();
  }
});
