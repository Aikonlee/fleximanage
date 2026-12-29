/** @jest-environment node */
jest.mock('../mongoConns.js', () => { throw new Error('Unexpected database import'); });
jest.mock('../utils/deviceQueue', () => { throw new Error('Unexpected queue import'); });

const { ACCEPTED_BUILDS, parseAdvertisement, isAcceptedBuild } = require('../vrf/acceptedBuilds');
const { buildReplacePayload, readBackMatches, createVrfReconciler } = require('../vrf/reconcile');

const tuple = { agentBuild: 'a', linuxBuild: 'l', vppBuild: 'v' };
const advertisement = { vrf: { contract: 1, ...tuple } };
const input = { orgId: 'org', deviceId: 'device', advertisement };
const prefix = '192.0.2.0/24';
const blue = { _id: 'b', name: 'blue', vrfId: 1001, revision: 1 };
const red = {
  _id: 'a',
  name: 'red',
  vrfId: 1002,
  revision: 2,
  interfaces: ['lan1'],
  subInterfaces: ['lan0:20'],
  routes: [{ destination: prefix, gateway: '10.0.0.1', interface: 'lan1', metric: 2 }],
  exports: [{ to: 'b', prefix }]
};
const rows = [blue, red];
const sent = buildReplacePayload({ rows, generation: 7 });
const actual = payload => ({
  ...payload,
  vrfs: payload.vrfs.map(v => ({
    ...v, members: [...v.members].reverse(), linuxTableId: null, vppTableId: v.vrfId
  })).reverse()
});

test('only exact approved builds pass', () => {
  const ad = parseAdvertisement(advertisement);
  expect(ad).toEqual(advertisement.vrf);
  expect(Object.isFrozen(ad)).toBe(true);
  expect(Object.isFrozen(ACCEPTED_BUILDS)).toBe(true);
  expect(isAcceptedBuild(tuple)).toBe(false);
  expect(isAcceptedBuild(tuple, [tuple])).toBe(true);
  const extra = { ...tuple, extra: true };
  expect(isAcceptedBuild(extra, [tuple])).toBe(false);
  expect(isAcceptedBuild(tuple, [extra])).toBe(false);
  expect(parseAdvertisement({ ...advertisement, extra: true })).toBeNull();
});

test.each([{ extra: 1 }, { contract: 2 }, { linuxBuild: '' }, { agentBuild: ' ' },
  { vppBuild: ' v' }])('rejects malformed advertisement %j', changes => {
  expect(parseAdvertisement({ vrf: { ...advertisement.vrf, ...changes } })).toBeNull();
});

test('deterministic wire mapping', () => {
  expect(sent).toEqual(buildReplacePayload({ rows: [red, blue], generation: 7 }));
  expect(sent.vrfs[0]).toEqual({
    name: 'red',
    vrfId: 1002,
    revision: 2,
    members: [{ devId: 'lan1' }, { devId: 'lan0:20', parentDevId: 'lan0', vlanTag: '20' }],
    routes: [{ destination: prefix, gateway: '10.0.0.1', devId: 'lan1', metric: 2 }],
    exports: [{ to: 1001, prefix }],
    tunnels: [],
    policies: []
  });
});

test.each([{ vrfId: 999 }, { vrfId: 65536 }, { vrfId: 1001 }, { name: ' ' },
  { tunnels: [1] }, { policies: [1] }, { exports: [{ to: 'missing', prefix }] },
  { subInterfaces: ['bad'] }])('rejects invalid row %j', changes => {
  expect(buildReplacePayload({ rows: [blue, { ...red, ...changes }], generation: 1 }))
    .toEqual({ errorCode: 'INVALID_CONFIG' });
});

test('empty replacement requires a positive generation', () => {
  expect(buildReplacePayload({ rows: [], generation: 0 })).toEqual({ errorCode: 'INVALID_CONFIG' });
  expect(buildReplacePayload({ rows: [], generation: 8 }))
    .toEqual({ contract: 1, generation: 8, vrfs: [] });
});

test('read-back ignores order but detects stale artifacts and missing table fields', () => {
  const read = actual(sent);
  expect(readBackMatches(sent, read)).toBe(true);
  expect(readBackMatches(sent, { ...read, vrfs: [...read.vrfs, read.vrfs[0]] })).toBe(false);
  expect(readBackMatches(sent, { ...read, generation: 6 })).toBe(false);
  delete read.vrfs[0].linuxTableId;
  expect(readBackMatches(sent, read)).toBe(false);
});

test('read-back requires a null Linux table and the matching VPP table', () => {
  const read = actual(sent);
  const domain = read.vrfs[0];
  domain.linuxTableId = domain.vrfId;
  expect(readBackMatches(sent, read)).toBe(false);
  domain.linuxTableId = null;
  expect(readBackMatches(sent, read)).toBe(true);
  domain.vppTableId = domain.vrfId + 1;
  expect(readBackMatches(sent, read)).toBe(false);
});

function setup (options = {}) {
  const record = { _id: 'fence', generation: 7 };
  const generationModel = {
    findOne: jest.fn(async () => record),
    findOneAndUpdate: jest.fn(async (filter, update) => {
      if (filter.generation !== record.generation) return null;
      return Object.assign(record, update.$set);
    })
  };
  let payload;
  const sendTask = jest.fn(async (name, body) => {
    if (name === 'vrf.replace') payload = body;
    return {
      contract: 1,
      generation: body.generation,
      ok: true,
      errorCode: null,
      actual: name === 'vrf.read' ? actual(payload) : null
    };
  });
  const enqueue = jest.fn();
  const { reconcileDevice } = createVrfReconciler({
    generationModel,
    vrfModel: { find: () => ({ sort: () => ({ lean: () => rows }) }) },
    sendTask,
    enqueue,
    isEnabled: () => true,
    allowlist: [tuple],
    ...options
  });
  return { record, generationModel, enqueue, sendTask, run: () => reconcileDevice(input) };
}

test('default off', async () => {
  const { run, enqueue, sendTask } = setup({ isEnabled: undefined });
  expect(await run()).toEqual({ state: 'disabled', errorCode: null });
  expect(enqueue).not.toHaveBeenCalled();
  expect(sendTask).not.toHaveBeenCalled();
});

test('unsupported stays pending', async () => {
  const { run, record, sendTask } = setup({ allowlist: [] });
  await run();
  expect(record).toMatchObject({ state: 'pending', errorCode: 'UNSUPPORTED' });
  expect(sendTask).not.toHaveBeenCalled();
});

test('timeout is persisted', async () => {
  const { run, record, sendTask } = setup({ taskTimeoutMs: 5 });
  sendTask.mockImplementationOnce(() => new Promise(() => {}));
  await run();
  expect(record).toMatchObject({ state: 'error', errorCode: 'TIMEOUT' });
});

test('mismatch restores and verifies the last snapshot without claiming applied', async () => {
  const { run, record, sendTask } = setup();
  record.lastVerified = { rows: [blue] };
  const reply = { contract: 1, generation: 7, ok: true, errorCode: null };
  sendTask.mockResolvedValueOnce(reply).mockResolvedValueOnce({ ...reply, actual: null });
  expect(await run()).toEqual({ state: 'error', errorCode: 'MISMATCH', rolledBack: true });
  expect(sendTask.mock.calls.slice(2)).toEqual([
    ['vrf.replace', buildReplacePayload({ rows: [blue], generation: 8 })],
    ['vrf.read', { contract: 1, generation: 8 }]
  ]);
  expect(record).toMatchObject({ generation: 9, state: 'error', rolledBack: true });
});

test('generation advance during enqueue prevents dispatch', async () => {
  const { run, enqueue, record, sendTask } = setup();
  enqueue.mockImplementation(() => { record.generation++; });
  expect(await run()).toEqual({ state: 'stale', errorCode: null });
  expect(sendTask).not.toHaveBeenCalled();
});

test('lost final fence returns stale', async () => {
  const { run, generationModel } = setup();
  generationModel.findOneAndUpdate.mockResolvedValue(null);
  expect(await run()).toEqual({ state: 'stale', errorCode: null });
});

test('serializes device jobs and enqueues only scalar metadata', async () => {
  const { run, enqueue, sendTask, record } = setup();
  await Promise.all([run(), run()]);
  expect(enqueue).toHaveBeenCalledWith('vrf.reconcile', {
    orgId: 'org', deviceId: 'device', generation: 7
  });
  const [first, second] = enqueue.mock.invocationCallOrder;
  expect(first).toBeLessThan(sendTask.mock.invocationCallOrder[0]);
  expect(second).toBeGreaterThan(sendTask.mock.invocationCallOrder[1]);
  expect(record).toMatchObject({
    state: 'applied',
    observed: { generation: 7, tables: [1001, 1002], checkedAt: expect.any(Date) },
    lastVerified: { sent, rows }
  });
});

test('wrong reply generation fails before read', async () => {
  const { run, sendTask } = setup();
  sendTask.mockResolvedValueOnce({ contract: 1, generation: 6, ok: true, errorCode: null });
  expect(await run()).toEqual({ state: 'error', errorCode: 'APPLY_FAILED' });
  expect(sendTask).toHaveBeenCalledTimes(1);
});

test('failed rollback preserves the initial failure', async () => {
  const { run, record, sendTask } = setup();
  record.lastVerified = { rows: [blue] };
  sendTask.mockRejectedValueOnce(Object.assign(new Error('Timeout'), { errorCode: 'TIMEOUT' }))
    .mockRejectedValueOnce(new Error('Failed restore'));
  expect(await run()).toEqual({ state: 'error', errorCode: 'TIMEOUT', rolledBack: false });
  expect(record.rolledBack).toBe(false);
});
