/** @jest-environment node */
jest.mock('../configs', () => { throw new Error('Unexpected config import'); });
jest.mock('../utils/deviceQueue', () => { throw new Error('Unexpected queue import'); });
jest.mock('../mongoConns.js', () => { throw new Error('Unexpected database import'); });

const { ACCEPTED_BUILDS, parseAdvertisement, isAcceptedBuild } =
  require('../netflow/acceptedBuilds');
const {
  buildConfigurePayload, buildDisablePayload, jobPayload, readBackMatches, createNetflowReconciler
} = require('../netflow/reconcile');

const builds = { agentBuild: 'a', vppBuild: 'b' };
const tuple = { ...builds, version: 9 };
const allowlist = [tuple];
const advertisement = { ...builds, contract: 1, versions: [9, 10] };
const input = { orgId: 'org', deviceId: 'device', advertisement };
const settings = {
  revision: 2, enabled: true, collectorIp: '192.0.2.10', collectorPort: 2055, version: 9
};
const now = new Date('2026-01-01T00:00:00Z');
const options = { now, leaseMs: 60000, allowlist };
const sent = { ...settings, contract: 1, leaseUntil: '2026-01-01T00:01:00.000Z' };
const disabled = {
  contract: 1,
  revision: 2,
  enabled: false,
  collectorIp: null,
  collectorPort: null,
  version: null,
  leaseUntil: null
};
const reply = { contract: 1, revision: 2, ok: true, errorCode: null, actual: null };

test('require does not schedule work', () => {
  jest.useFakeTimers();
  try {
    const count = jest.getTimerCount();
    jest.isolateModules(() => require('../netflow/reconcile'));
    expect(jest.getTimerCount()).toBe(count);
  } finally {
    jest.useRealTimers();
  }
});

test('advertisements are immutable copies', () => {
  const ad = parseAdvertisement({ netflow: advertisement });
  expect(ad).toEqual(advertisement);
  expect(ad.versions).not.toBe(advertisement.versions);
  expect(Object.isFrozen(ad) && Object.isFrozen(ad.versions)).toBe(true);
  expect(parseAdvertisement({ netflow: ad, extra: true })).toBeNull();
});

test.each([
  { contract: 2 }, { contract: undefined }, { versions: [8] }, { versions: [] },
  { versions: [9, 9] }, { versions: ['9'] }, { agentBuild: '' }, { vppBuild: ' ' }, { extra: 1 }
])('reject malformed capability %j', patch => {
  expect(parseAdvertisement({ netflow: { ...advertisement, ...patch } })).toBeNull();
});

test('only exact injected tuples pass', () => {
  // The production allowlist carries the verified 6.6.7 / 26.02-rc0 / v10
  // tuple; this test uses its own synthetic tuple, so it must not match it.
  expect(ACCEPTED_BUILDS).toEqual([
    { agentBuild: '6.6.7', vppBuild: '26.02-rc0', version: 10 }
  ]);
  expect(Object.isFrozen(ACCEPTED_BUILDS)).toBe(true);
  expect(isAcceptedBuild(tuple)).toBe(false);
  expect(isAcceptedBuild(tuple, allowlist)).toBe(true);
  for (const patch of [{ version: 10 }, { agentBuild: 'A' }, { vppBuild: 'B' }, { extra: 1 }]) {
    expect(isAcceptedBuild({ ...tuple, ...patch }, allowlist)).toBe(false);
  }
  expect(isAcceptedBuild(null, allowlist)).toBe(false);
});

test('enable requires both advertised and accepted version', () => {
  expect(buildConfigurePayload(settings, advertisement, options)).toEqual(sent);
  const unsupported = { errorCode: 'UNSUPPORTED' };
  expect(buildConfigurePayload(settings, advertisement, { now, leaseMs: 1 })).toEqual(unsupported);
  expect(buildConfigurePayload(settings, { ...advertisement, versions: [5] }, options))
    .toEqual(unsupported);
});

test.each([{ collectorIp: '127.0.0.1' }, { collectorIp: 'bad' }, { collectorPort: 65536 },
  { collectorPort: 0 }, { collectorPort: 1.5 }])('reject invalid collector %j', patch => {
  expect(buildConfigurePayload({ ...settings, ...patch }, advertisement, options))
    .toEqual({ errorCode: 'INVALID_CONFIG' });
});

test.each([0, -1, 120001, NaN])('reject lease %s', leaseMs => {
  expect(buildConfigurePayload(settings, advertisement, { ...options, leaseMs }))
    .toEqual({ errorCode: 'INVALID_CONFIG' });
});

test('disable and queue bodies contain only contract fields', () => {
  expect(buildDisablePayload(settings)).toEqual(disabled);
  expect(jobPayload({ ...input, ...settings, secret: 'ignored' }))
    .toStrictEqual({ orgId: 'org', deviceId: 'device', revision: 2 });
});

test('enable checks every field and disable ignores only destination fields', () => {
  expect(readBackMatches(sent, sent)).toBe(true);
  for (const key of Object.keys(sent)) {
    expect(readBackMatches(sent, { ...sent, [key]: undefined })).toBe(false);
  }
  const minimal = { contract: 1, revision: 2, enabled: false, leaseUntil: null };
  expect(readBackMatches(disabled, minimal)).toBe(true);
  for (const key of Object.keys(minimal)) {
    expect(readBackMatches(disabled, { ...minimal, [key]: undefined })).toBe(false);
  }
});

function fixture (patch = {}, dependencies = {}) {
  const row = { ...settings, _id: 'id', state: 'pending', appliedRevision: 1, ...patch };
  const model = {
    findOne: jest.fn(async () => ({ ...row })),
    findOneAndUpdate: jest.fn(async (filter, update) => {
      if (filter._id !== row._id || filter.revision !== row.revision) return null;
      return Object.assign(row, update.$set);
    })
  };
  const enqueue = jest.fn();
  const sendTask = jest.fn(async name => name === 'netflow.configure'
    ? reply
    : { ...reply, actual: row.enabled ? sent : disabled });
  const { reconcileDevice } = createNetflowReconciler({
    model, enqueue, sendTask, now: () => now, allowlist, ...dependencies
  });
  return { row, model, enqueue, sendTask, run: args => reconcileDevice({ ...input, ...args }) };
}

test('no settings means no work', async () => {
  const { model, run, enqueue } = fixture();
  model.findOne.mockResolvedValue(null);
  expect(await run()).toEqual({ state: 'unconfigured', errorCode: null });
  expect(enqueue).not.toHaveBeenCalled();
});

test('disable bypasses destination and version checks, then skips confirmed disable', async () => {
  const { run, sendTask, row } = fixture({
    enabled: false, collectorIp: undefined, collectorPort: 0, version: 8
  });
  await run({ advertisement: { ...advertisement, versions: [5] } });
  expect(sendTask).toHaveBeenCalledWith('netflow.configure', disabled);
  expect(row).toMatchObject({ state: 'applied', appliedRevision: 2, leaseUntil: null });
  await run();
  expect(sendTask).toHaveBeenCalledTimes(2);
});

test.each([true, false])('compiled allowlist blocks enabled=%s', async enabled => {
  const { run, sendTask, row } = fixture({ enabled }, { allowlist: undefined });
  await run();
  expect(row).toMatchObject({ state: 'pending', errorCode: 'UNSUPPORTED' });
  expect(sendTask).not.toHaveBeenCalled();
});

test.each([{ advertisement: null }, { expiresAt: now }])('no live capability %j', async args => {
  const { run, sendTask } = fixture();
  expect(await run(args)).toEqual({ state: 'pending', errorCode: 'UNSUPPORTED' });
  expect(sendTask).not.toHaveBeenCalled();
});

test('guarded dispatch followed by verified read and identical serialized replay', async () => {
  const { run, row, enqueue, sendTask, model } = fixture();
  await Promise.all([run(), run()]);
  expect(model.findOne).toHaveBeenCalledWith({ org: 'org', device: 'device' });
  expect(enqueue).toHaveBeenCalledWith('netflow.reconcile', jobPayload({ ...input, ...settings }));
  const calls = [['netflow.configure', sent], ['netflow.read', { contract: 1, revision: 2 }]];
  expect(sendTask.mock.calls).toEqual([...calls, ...calls]);
  expect(row).toMatchObject({
    state: 'applied',
    appliedRevision: 2,
    checkedAt: now,
    leaseUntil: sent.leaseUntil,
    dispatched: settings,
    observed: settings
  });
  expect(row.observed).toEqual(row.dispatched);
});

test('later renewal is allowed', async () => {
  const { run, row } = fixture({ dispatched: { ...settings, leaseUntil: now } });
  await run();
  expect(row.state).toBe('applied');
});

test.each([{ revision: 3 }, { collectorPort: 1 }, { leaseUntil: '2026-01-01T00:01:01Z' }])(
  'reject stale or conflicting replay %j', async patch => {
    const dispatched = { ...settings, leaseUntil: sent.leaseUntil, ...patch };
    const { run, sendTask, row } = fixture({ dispatched });
    expect(await run()).toEqual({ state: 'error', errorCode: 'INVALID_CONFIG' });
    expect(sendTask).not.toHaveBeenCalled();
    expect(row.dispatched).toEqual(dispatched);
  });

test('mismatch clears lease and preserves prior applied revision', async () => {
  const { run, row, sendTask } = fixture({ leaseUntil: now });
  sendTask.mockResolvedValueOnce(reply).mockResolvedValueOnce({ ...reply, actual: disabled });
  await run();
  expect(row).toMatchObject({
    state: 'error', errorCode: 'MISMATCH', appliedRevision: 1, leaseUntil: null
  });
});

test('failed apply skips read', async () => {
  const { run, sendTask } = fixture();
  sendTask.mockResolvedValueOnce({ ...reply, ok: false, errorCode: 'APPLY_FAILED' });
  expect(await run()).toEqual({ state: 'error', errorCode: 'APPLY_FAILED' });
  expect(sendTask).toHaveBeenCalledTimes(1);
});

test('timeout clears lease', async () => {
  const { run, sendTask, row } = fixture({}, { taskTimeoutMs: 5 });
  sendTask.mockImplementationOnce(() => new Promise(() => {}));
  expect(await run()).toEqual({ state: 'error', errorCode: 'TIMEOUT' });
  expect(row.leaseUntil).toBeNull();
});

test('revision change during dispatch discards read-back', async () => {
  const { run, sendTask, row } = fixture();
  sendTask.mockImplementationOnce(async () => {
    row.revision++;
    return reply;
  });
  expect(await run()).toEqual({ state: 'stale', errorCode: null });
  expect(row.appliedRevision).toBe(1);
  expect(row.observed).toBeUndefined();
});

test('strict snapshots preserve wire values and cast lease timestamps without a database', () => {
  jest.isolateModules(() => {
    jest.doMock('../mongoConns.js', () => {
      const db = require('mongoose').createConnection();
      return () => ({ getMainDB: () => db });
    });
    const Settings = require('../models/netflowSettings');
    const row = new Settings({ ...settings, dispatched: sent, observed: disabled });
    expect(row.dispatched.validateSync()).toBeUndefined();
    expect(row.observed.validateSync()).toBeUndefined();
    expect(row.dispatched.toObject())
      .toEqual({ ...settings, leaseUntil: new Date(sent.leaseUntil) });
    const { contract, ...snapshot } = disabled;
    expect(row.observed.toObject()).toEqual(snapshot);
    expect(new Settings().observed).toBeNull();
  });
});
