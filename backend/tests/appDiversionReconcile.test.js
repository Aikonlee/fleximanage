/** @jest-environment node */
jest.mock('../mongoConns.js', () => { throw new Error('Unexpected database import'); });
jest.mock('../utils/deviceQueue', () => { throw new Error('Unexpected queue import'); });

const { ACCEPTED_BUILDS, parseAdvertisement, isAcceptedBuild } =
  require('../appDiversion/acceptedBuilds');
const { buildReplacePayload, readBackMatches, createAppDiversionReconciler } =
  require('../appDiversion/reconcile');

const builds = { agentBuild: 'a', linuxBuild: 'l', vppBuild: 'v' };
const tuple = { ...builds, identityKind: 'app' };
const advertisement = { appDiversion: { contract: 1, ...builds, identityKinds: ['app'] } };
const input = { orgId: 'org', deviceId: 'device', advertisement };
const wireSubject = { kind: 'app', identifier: 'com.example.test' };
const blue = {
  _id: 'b',
  device: 'device',
  enabled: true,
  revision: 1,
  subject: { ...wireSubject, application: '0123456789abcdef01234567' },
  match: { source: '192.0.2.0/24', protocol: 'tcp', ports: { from: 1, to: 65535 } },
  egress: { kind: 'interface', key: 'wan0:20', devId: 'wan0.20' }
};
const red = { ...blue, _id: 'a', revision: 2, egress: { kind: 'underlay' } };
const rows = [blue, red];
const sent = buildReplacePayload({ rows, generation: 7 });
const actual = payload => ({ ...payload, policies: [...payload.policies].reverse() });

test('import opens no handles or timers', () => {
  jest.useFakeTimers();
  try {
    const handles = process._getActiveHandles();
    jest.isolateModules(() => require('../appDiversion/reconcile'));
    expect(jest.getTimerCount()).toBe(0);
    expect(process._getActiveHandles()).toEqual(handles);
  } finally {
    jest.useRealTimers();
  }
});

test('only exact approved builds pass', () => {
  const ad = parseAdvertisement(advertisement);
  expect(ad).toEqual(advertisement.appDiversion);
  expect(Object.isFrozen(ad)).toBe(true);
  expect(Object.isFrozen(ad.identityKinds)).toBe(true);
  expect(ad.identityKinds).not.toBe(advertisement.appDiversion.identityKinds);
  expect(isAcceptedBuild(builds, [builds])).toBe(false);
  expect(Object.isFrozen(ACCEPTED_BUILDS)).toBe(true);
  expect(isAcceptedBuild(tuple)).toBe(false);
  expect(isAcceptedBuild(tuple, [tuple])).toBe(true);
  const extra = { ...tuple, extra: true };
  expect(isAcceptedBuild(extra, [tuple])).toBe(false);
  expect(isAcceptedBuild(tuple, [extra])).toBe(false);
  expect(parseAdvertisement({ ...advertisement, extra: true })).toBeNull();
});

test.each([{ extra: 1 }, { contract: 2 }, { linuxBuild: '' }, { agentBuild: ' ' },
  { vppBuild: ' v' }, { identityKinds: [] }, { identityKinds: 'app' },
  { identityKinds: ['app', 'app'] }, { identityKinds: ['process'] }, { identityKinds: [' '] }])(
  'rejects malformed advertisement %j', changes => {
    const appDiversion = { ...advertisement.appDiversion, ...changes };
    expect(parseAdvertisement({ appDiversion })).toBeNull();
  });

test('deterministic wire mapping', () => {
  expect(sent).toEqual(buildReplacePayload({ rows: [red, blue], generation: 7 }));
  expect(sent.policies).toStrictEqual([
    { id: 'a', revision: 2, subject: wireSubject, match: red.match, egress: red.egress },
    {
      id: 'b',
      revision: 1,
      subject: wireSubject,
      match: blue.match,
      egress: { kind: 'interface', devId: 'wan0.20' }
    }
  ]);
});

const invalid = { errorCode: 'INVALID_CONFIG' };
test.each([{ _id: 'b' }, { enabled: false }, { revision: 1.1 },
  { subject: wireSubject }, { subject: { ...red.subject, application: 'bad' } },
  { egress: { ...blue.egress, key: 'wan0.20' } }, { egress: { ...blue.egress, extra: 1 } },
  { subject: { ...red.subject, extra: true } }, { egress: { kind: 'underlay', key: 'bad' } }])(
  'rejects invalid row %j', changes => {
    expect(buildReplacePayload({ rows: [blue, { ...red, ...changes }], generation: 1 }))
      .toEqual(invalid);
  });

test.each([{ protocol: 'icmp' }, { source: '' }, { destination: null }, { ports: null },
  { ports: { from: 0, to: 1 } }, { ports: { from: 2, to: 1 } },
  { ports: { from: 1, to: 65536 } }, { interfaceMark: 0 },
  { interfaceMark: 4294967296 }, { interfaceMark: 1.2 }])('invalid match %j', changes => {
  const match = { ...blue.match, ...changes };
  expect(buildReplacePayload({ rows: [{ ...blue, match }], generation: 1 })).toEqual(invalid);
});

const egress = { kind: 'tunnel', tunnel: 't', side: 'A' };
const doc = { _id: 't', deviceA: 'device', interfaceA: 'local', deviceB: 'other', num: 42 };
const tunnel = { ...doc, devIdA: 'wan' };
const routed = { ...blue, egress };
test('rejects a devId stored on tunnel egress even with a resolved endpoint', () => {
  const row = { ...routed, egress: { ...egress, devId: 'wan' } };
  expect(buildReplacePayload({ rows: [row], generation: 1, tunnels: { t: tunnel } }))
    .toEqual(invalid);
});

test('translates local tunnel and preserves mark', () => {
  const match = { ...blue.match, interfaceMark: 4294967295 };
  const payload = buildReplacePayload({
    rows: [{ ...routed, match }], generation: 2, tunnels: new Map([['t', tunnel]])
  });
  expect(payload.policies[0]).toMatchObject({ match });
  expect(payload.policies[0].egress).toEqual({ kind: 'tunnel', num: 42, side: 'A', devId: 'wan' });
});

test.each([['C', tunnel], ['B', tunnel], ['A', null], ['A', { ...tunnel, deviceA: 'other' }],
  ['A', { ...tunnel, num: 1.1 }]])('invalid tunnel %s %j', (side, t) => {
  const row = { ...blue, egress: { ...egress, side } };
  expect(buildReplacePayload({ rows: [row], generation: 1, tunnels: { t } })).toEqual(invalid);
});

test('empty replacement requires a positive generation', () => {
  expect(buildReplacePayload({ rows: [], generation: 0 })).toEqual({ errorCode: 'INVALID_CONFIG' });
  expect(buildReplacePayload({ rows: [], generation: 8 }))
    .toEqual({ contract: 1, generation: 8, policies: [] });
});

test('read-back ignores ordering and detects stale, malformed or extra artifacts', () => {
  const read = actual(sent);
  const [first, second] = read.policies;
  expect(readBackMatches(sent, read)).toBe(true);
  expect(readBackMatches(sent, { ...read, generation: 6 })).toBe(false);
  for (const policies of [[first], [first, first], [null], [1], [...read.policies, { id: 'c' }],
    [first, { ...second, match: { ...second.match, extra: true } }]]) {
    expect(readBackMatches(sent, { ...read, policies })).toBe(false);
  }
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
    if (name === 'app-diversion.replace') payload = body;
    return {
      contract: 1,
      generation: body.generation,
      ok: true,
      errorCode: null,
      actual: name === 'app-diversion.read' ? actual(payload) : null
    };
  });
  const enqueue = jest.fn();
  const { reconcileDevice } = createAppDiversionReconciler({
    generationModel,
    diversionModel: { find: () => ({ sort: () => ({ lean: () => rows }) }) },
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
    ['app-diversion.replace', buildReplacePayload({ rows: [blue], generation: 8 })],
    ['app-diversion.read', { contract: 1, generation: 8 }]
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
  expect(enqueue).toHaveBeenCalledWith('app-diversion.reconcile', {
    orgId: 'org', deviceId: 'device', generation: 7
  });
  const [first, second] = enqueue.mock.invocationCallOrder;
  expect(first).toBeLessThan(sendTask.mock.invocationCallOrder[0]);
  expect(second).toBeGreaterThan(sendTask.mock.invocationCallOrder[1]);
  expect(record).toMatchObject({
    state: 'applied',
    observed: {
      generation: 7,
      policies: [{ id: 'a', revision: 2 }, { id: 'b', revision: 1 }],
      checkedAt: expect.any(Date)
    },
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

const diversionModel = rows => ({ find: () => ({ sort: () => ({ lean: () => rows }) }) });
test.each([true, false])('missing generation with rows=%s', async populated => {
  const { generationModel, run, enqueue } = setup({
    diversionModel: diversionModel(populated ? rows : [])
  });
  generationModel.findOne.mockResolvedValue(null);
  expect(await run()).toEqual(populated
    ? { state: 'error', ...invalid }
    : { state: 'unconfigured', errorCode: null });
  expect(enqueue).not.toHaveBeenCalled();
});

test.each([[[blue, blue]], [[routed]]])('invalid config blocks enqueue %j', async policies => {
  const { run, enqueue } = setup({ diversionModel: diversionModel(policies) });
  expect(await run()).toEqual({ state: 'error', ...invalid });
  expect(enqueue).not.toHaveBeenCalled();
});

test('normalizes a lean ObjectId before validating the persisted subject', async () => {
  const { Types } = require('mongoose');
  const subject = { ...blue.subject, application: new Types.ObjectId(blue.subject.application) };
  const { run, sendTask } = setup({ diversionModel: diversionModel([{ ...blue, subject }]) });
  expect(await run()).toEqual({ state: 'applied', errorCode: null });
  expect(sendTask.mock.calls[0][1].policies[0].subject).toStrictEqual(wireSubject);
});

const device = devId => ({
  interfaces: [
    { _id: 'other', devId: 'wrong' }, { _id: 'local', devId }
  ]
});
test.each([
  [undefined, doc], [null, doc], [{ interfaces: [] }, doc], [device(''), doc],
  [device('wan'), { ...doc, interfaceA: undefined }],
  [device('wan'), { ...doc, deviceA: 'other', deviceB: 'device', interfaceB: 'local' }]
])('blocks unresolved local endpoint %j %j', async (local, tunnelDoc) => {
  const { run, enqueue, sendTask } = setup({
    diversionModel: diversionModel([routed]),
    tunnelModel: { find: () => ({ lean: () => [tunnelDoc] }) },
    deviceModel: local === undefined ? undefined : { findOne: () => ({ lean: () => local }) }
  });
  expect(await run()).toEqual({ state: 'error', ...invalid });
  expect(enqueue).not.toHaveBeenCalled();
  expect(sendTask).not.toHaveBeenCalled();
});

test('rollback resolves tunnel again after reserving the next generation', async () => {
  const find = jest.fn().mockReturnValueOnce({ lean: () => [doc] })
    .mockReturnValueOnce({ lean: () => [{ ...doc, num: 43 }] });
  const findOne = jest.fn().mockReturnValueOnce({ lean: () => device('wan') })
    .mockReturnValueOnce({ lean: () => device('backup') });
  const { run, record, sendTask } = setup({
    diversionModel: diversionModel([routed]), tunnelModel: { find }, deviceModel: { findOne }
  });
  record.lastVerified = { rows: [routed] };
  sendTask.mockRejectedValueOnce(new Error());
  expect(await run()).toEqual({ state: 'error', errorCode: 'APPLY_FAILED', rolledBack: true });
  expect(find).toHaveBeenCalledWith({ _id: { $in: ['t'] }, org: 'org' });
  expect(findOne).toHaveBeenCalledWith({ _id: 'device', org: 'org' },
    'interfaces._id interfaces.devId');
  expect(sendTask.mock.calls[0][1].policies[0].egress)
    .toStrictEqual({ kind: 'tunnel', num: 42, side: 'A', devId: 'wan' });
  expect(sendTask.mock.calls[1][1].policies[0].egress)
    .toStrictEqual({ kind: 'tunnel', num: 43, side: 'A', devId: 'backup' });
  expect(record.generation).toBe(9);
});
