/** @jest-environment node */
const { Types: { ObjectId } } = require('mongoose');

jest.mock('../mongoConns.js', () => {
  const analytics = require('mongoose').createConnection();
  return () => ({ getAnalyticsDB: () => analytics });
});
const fs = require('fs');
const path = require('path');
const Checkpoint = require('../models/analytics/networkAnalyticsCheckpoint');
const { createAnalyticsRollupWorker } = require('../services/analyticsRollupWorker');
const org = new ObjectId();
const device = new ObjectId();
const sample = (time = 3500, value = 2, tenant = org) => ({
  org: tenant, time, device, _id: new ObjectId(), stats: { eth: { rx_bps: value } }
});

function matches (doc, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === '$or') return expected.some(f => matches(doc, f));
    if (key === '$nor') return !expected.some(f => matches(doc, f));
    const v = key.split('.').reduce((obj, k) => obj?.[k], doc);
    if (expected instanceof ObjectId) return expected.equals(v);
    if (!expected || typeof expected !== 'object') return v === expected;
    return Object.entries(expected).every(([op, bound]) => ({
      $exists: (v !== undefined) === bound,
      $gte: v >= bound,
      $lt: v < bound,
      $gt: v > bound,
      $lte: v <= bound
    })[op]);
  });
}

function store (rows = []) {
  const batches = [];
  const findOne = filter => rows.find(r => matches(r, filter));
  return {
    rows,
    batches,
    findOne,
    listIndexes: () => ({ toArray: async () => [{ key: { org: 1, time: 1, _id: 1 } }] }),
    find: jest.fn(filter => {
      const result = rows.filter(r => matches(r, filter));
      return {
        sort: order => {
          expect(order).toEqual({ time: 1, _id: 1 });
          result.sort((a, b) => a.time - b.time || String(a._id).localeCompare(String(b._id)));
        },
        batchSize: n => batches.push(n),
        [Symbol.iterator]: () => result.values()
      };
    }),
    findOneAndUpdate: async (filter, update) => {
      let doc = findOne(filter);
      if (!doc) {
        if (findOne({ org: filter.org })) throw Object.assign(new Error(), { code: 11000 });
        doc = { org: filter.org, checkpoint: null };
        rows.push(doc);
      }
      doc.lease = {
        owner: update.$set['lease.owner'],
        expiresAt: update.$set['lease.expiresAt'],
        fence: (doc.lease?.fence || 0) + update.$inc['lease.fence']
      };
      return doc;
    },
    updateOne: jest.fn(async (filter, update) => {
      const doc = findOne(filter);
      if (!doc) return { matchedCount: 0 };
      if (update.$unset) delete doc.lease;
      if (update.$set?.checkpoint != null) doc.checkpoint = update.$set.checkpoint;
      if (update.$set?.['lease.expiresAt']) doc.lease.expiresAt = update.$set['lease.expiresAt'];
      return { matchedCount: 1 };
    }),
    bulkWrite: jest.fn(async ops => {
      for (const { updateOne: { filter, update, upsert } } of ops) {
        expect(Object.keys(filter))
          .toEqual(['org', 'scope', 'device', 'subject', 'metric', 'interval', 'start']);
        expect(filter.org).toBeInstanceOf(ObjectId);
        expect(upsert).toBe(true);
        const old = findOne(filter);
        if (old) Object.assign(old, update.$set);
        else rows.push({ ...filter, ...update.$set });
      }
    }),
    deleteMany: jest.fn(async filter => {
      let deletedCount = 0;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (matches(rows[i], filter)) {
          rows.splice(i, 1);
          deletedCount++;
        }
      }
      return { deletedCount };
    })
  };
}

function setup (config = {}) {
  const env = {
    now: 3600000,
    clock: () => env.now,
    sleep: jest.fn(),
    random: () => 0.5,
    config,
    ownerId: 'same',
    alert: jest.fn(),
    checkpoints: store(),
    deviceStats: store([sample(), sample(3600, 100)]),
    applicationStats: store(),
    rollups: store()
  };
  env.worker = createAnalyticsRollupWorker(env);
  return env;
}

test('checkpoint schema has a unique tenant, no TTL and aligned next start', async () => {
  expect(Checkpoint.LEASE_MS).toBe(60000);
  expect(Checkpoint.schema.indexes())
    .toEqual([[{ org: 1 }, expect.objectContaining({ unique: true })]]);
  expect(new Checkpoint({ org }).checkpoint).toBeNull();
  await expect(new Checkpoint({ org, checkpoint: 301 }).validate()).rejects.toThrow();
});

test('closed windows replay exactly and corrections replace both levels', async () => {
  const { worker, checkpoints, rollups, deviceStats, applicationStats } = setup();
  applicationStats.rows.push({ ...sample(), app: 'a' });
  expect(await worker.runOrg({ org }))
    .toMatchObject({ ok: true, scanned: 2, replaced: 8, to: 3600 });
  expect(checkpoints.rows[0]).toEqual({ org, checkpoint: 3600 });
  const before = JSON.stringify(rollups.rows);
  expect(rollups.rows.map(r => r.interval)).toEqual([300, 300, 300, 300, 3600, 3600, 3600, 3600]);
  await worker.runOrg({ org });
  expect(JSON.stringify(rollups.rows)).toBe(before);
  deviceStats.rows.push({ ...sample(3500, 8), updatedAt: new Date(2) });
  await worker.runOrg({ org });
  expect(rollups.rows.filter(r => r.scope === 'org').map(r => r.sum)).toEqual([8, 8]);
});

test('tenant isolation with bounded parallelism', async () => {
  const env = setup({ concurrency: 10 });
  const orgs = [org, new ObjectId(), new ObjectId()];
  env.deviceStats.rows.push(sample(3500, 7, orgs[1]), sample(3500, 9, orgs[2]));
  let peak = 0;
  const worker = createAnalyticsRollupWorker({
    ...env,
    verifySourceIndexes: async () => {
      peak = Math.max(peak, env.checkpoints.rows.filter(r => r.lease).length);
      return true;
    }
  });
  const reports = await worker.runOrgs({ orgs });
  expect(peak).toBe(2);
  expect(reports.map(r => r.scanned)).toEqual([1, 1, 1]);
  expect(orgs.map(org => env.rollups.findOne({ org }).sum)).toEqual([2, 7, 9]);
  const { deviceStats, applicationStats, rollups } = env;
  for (const fn of [deviceStats.find, applicationStats.find, rollups.find, rollups.deleteMany]) {
    for (const [filter] of fn.mock.calls) expect(orgs).toContain(filter.org);
  }
});

test('busy, renewal, expiry, takeover and stale release', async () => {
  const env = setup();
  const other = createAnalyticsRollupWorker(env);
  const token = await env.worker.acquireLease(org);
  env.now += 50000;
  await env.worker.renewLease(token);
  env.now += 20000;
  await expect(other.acquireLease(org)).rejects.toMatchObject({ code: 'LEASE_BUSY' });
  env.now += 60000;
  const next = await other.acquireLease(org);
  expect(next.owner).not.toBe(token.owner);
  expect(next.fence).toBe(2);
  await env.worker.releaseLease(token);
  expect(await env.worker.advanceCheckpoint(token, 300)).toEqual({ leaseLost: true });
  await other.assertLease(next);
});

test('loss between chunks stops further writes and cleanup', async () => {
  const env = setup({ maxBulkWrites: 1, replayWindowSeconds: 300 });
  const write = env.rollups.bulkWrite.getMockImplementation();
  env.rollups.bulkWrite.mockImplementationOnce(async ops => {
    await write(ops);
    env.now += 60001;
    await env.worker.acquireLease(org);
  });
  expect(await env.worker.runOrg({ org }))
    .toMatchObject({ ok: false, leaseLost: true });
  expect(env.rollups.rows).toHaveLength(1);
  expect(env.rollups.deleteMany).not.toHaveBeenCalled();
  expect(env.checkpoints.rows[0]).toMatchObject({ checkpoint: null, lease: { fence: 2 } });
});

test('final guarded checkpoint miss is reported as lease loss', async () => {
  const env = setup();
  env.checkpoints.updateOne.mockResolvedValueOnce({ matchedCount: 0 });
  expect(await env.worker.runOrg({ org }))
    .toMatchObject({ ok: false, leaseLost: true });
  expect(env.checkpoints.rows[0].checkpoint).toBeNull();
});

test('two transient failures recover with exponential backoff', async () => {
  const env = setup();
  env.rollups.bulkWrite.mockRejectedValueOnce(Error()).mockRejectedValueOnce(Error());
  expect(await env.worker.runOrg({ org }))
    .toMatchObject({ ok: true, retries: 2 });
  expect(env.sleep.mock.calls).toEqual([[100], [200]]);
});

test('third failure preserves prior summaries and checkpoint and releases lease', async () => {
  const env = setup({ replayWindowSeconds: 300 });
  env.rollups.rows.push({ org, start: 3300, interval: 300 });
  env.rollups.bulkWrite.mockRejectedValue(Error());
  expect(await env.worker.runOrg({ org }))
    .toMatchObject({ ok: false, error: 'WRITE_FAILED' });
  expect(env.rollups.bulkWrite).toHaveBeenCalledTimes(3);
  expect(env.rollups.rows).toHaveLength(1);
  expect(env.checkpoints.rows[0]).toEqual({ org, checkpoint: null });
  expect(env.alert).toHaveBeenCalledWith('error', 'WRITE_FAILED', expect.anything());
});

test('hour read crash leaves checkpoint for replay, obsolete key removed once', async () => {
  const env = setup();
  env.rollups.rows.push({ org, start: 3300, interval: 300, scope: 'old' });
  env.rollups.find.mockImplementationOnce(() => { throw Error('crash'); });
  expect(await env.worker.runOrg({ org }))
    .toMatchObject({ ok: false, deleted: 1, replaced: 3 });
  expect(env.checkpoints.rows[0].checkpoint).toBeNull();
  expect(await env.worker.runOrg({ org }))
    .toMatchObject({ ok: true, deleted: 0 });
  const clean = setup();
  await clean.worker.runOrg({ org });
  expect(env.rollups.rows).toEqual(clean.rollups.rows);
});

test('bounded reads and writes across page boundaries', async () => {
  const env = setup({ batchSize: 900, maxBulkWrites: 900 });
  for (let i = 0; i < 501; i++) env.applicationStats.rows.push({ ...sample(), app: String(i) });
  expect(await env.worker.runOrg({ org }))
    .toMatchObject({ ok: true, scanned: 502, replaced: 1008 });
  expect(env.rollups.bulkWrite.mock.calls.map(([ops]) => ops.length)).toEqual([500, 4, 500, 4]);
  for (const source of [env.deviceStats, env.applicationStats, env.rollups]) {
    expect(Math.max(...source.batches)).toBe(500);
  }
});

test('oversized accumulator aborts before writing or deleting', async () => {
  const env = setup({ memoryCap: 1000, replayWindowSeconds: 300 });
  for (let i = 0; i < 1001; i++) env.deviceStats.rows[0].stats[i] = { rx_bps: i };
  env.rollups.rows.push({ org, start: 3300, interval: 300 });
  expect(await env.worker.runOrg({ org }))
    .toMatchObject({ ok: false, error: 'MEMORY_CAP' });
  expect(env.rollups.rows).toHaveLength(1);
  expect(env.alert).toHaveBeenCalledWith('error', 'MEMORY_CAP', expect.anything());
});

test('backfill preserves expired and empty ranges and keeps checkpoint', async () => {
  const env = setup({ rawRetentionSeconds: 600 });
  env.checkpoints.rows.push({ org, checkpoint: 3000 });
  for (const start of [2700, 3000]) env.rollups.rows.push({ org, start, interval: 300 });
  const run = (from, to) => env.worker.backfillOrgRange({ org, from, to });
  await expect(run(1, 300)).rejects.toThrow(RangeError);
  await expect(run(0, 3900)).rejects.toThrow(RangeError);
  expect(await run(2700, 3600)).toMatchObject({
    ok: true,
    replaced: 6,
    missingRanges: [
      { from: 2700, to: 3000, reason: 'expired' },
      { from: 3000, to: 3300, reason: 'no-source-data' }
    ]
  });
  expect(env.rollups.rows).toHaveLength(8);
  expect(env.checkpoints.rows[0]).toEqual({ org, checkpoint: 3000 });
});

test('lag warns but does not block processing', async () => {
  const env = setup();
  env.checkpoints.rows.push({ org, checkpoint: 0 });
  expect(await env.worker.runOrg({ org }))
    .toMatchObject({ ok: true, lagSeconds: 3600 });
  expect(env.alert).toHaveBeenCalledWith('warn', 'LAG_HIGH', expect.anything());
});

test('missing ordered source index fails closed', async () => {
  const env = setup();
  env.applicationStats.listIndexes = () => [{ key: { time: 1, org: 1, _id: 1 } }];
  expect(await env.worker.runOrg({ org }))
    .toMatchObject({ ok: false, error: 'SOURCE_INDEX_MISSING' });
  expect(env.checkpoints.rows[0]).toEqual({ org, checkpoint: null });
  expect(env.rollups.bulkWrite).not.toHaveBeenCalled();
  expect(env.alert).toHaveBeenCalledWith('error', 'SOURCE_INDEX_MISSING', expect.anything());
});

test('no startup reference or timer on require', () => {
  const root = path.join(__dirname, '..');
  for (const file of ['expressserver.js', 'bin/www']) {
    expect(fs.readFileSync(path.join(root, file), 'utf8')).not.toMatch(/analyticsRollupWorker/i);
  }
  jest.useFakeTimers();
  try {
    jest.isolateModules(() => require('../services/analyticsRollupWorker'));
    expect(jest.getTimerCount()).toBe(0);
    // The periodic scheduler wires the worker lazily; require must not start a timer.
    jest.isolateModules(() => require('../periodic/networkAnalyticsRollup'));
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

test('duplicate observations across pages consume only one pending identity', async () => {
  const env = setup({ memoryCap: 1000, batchSize: 100 });
  for (let i = 1; i <= 1001; i++) {
    env.deviceStats.rows.push({ ...sample(3500, i), updatedAt: new Date(i) });
  }
  expect(await env.worker.runOrg({ org })).toMatchObject({ ok: true, scanned: 1002 });
  expect(env.rollups.findOne({ org, interval: 3600, scope: 'org' }))
    .toMatchObject({ sum: 1001, count: 1 });
});

test('hour-aligned replay rebuilds previous hour from retained children', async () => {
  const env = setup();
  await env.worker.runOrg({ org });
  env.rollups.findOne({ org, interval: 3600, scope: 'org' }).sum = 99;
  env.now = 5400000;
  expect(await env.worker.runOrg({ org })).toMatchObject({ ok: true, from: 3600 });
  expect(env.rollups.findOne({ org, interval: 3600, scope: 'org' }).sum).toBe(2);
});

test('automatic replay preserves expired buckets and advances past recent data', async () => {
  const env = setup({ rawRetentionSeconds: 600 });
  env.checkpoints.rows.push({ org, checkpoint: 0 });
  const prior = [
    { org, interval: 300, start: 2700, scope: 'org', sum: 42 },
    { org, interval: 300, start: 2700, scope: 'device', device, sum: 42 }
  ];
  env.rollups.rows.push(...prior.map(row => ({ ...row })));

  const report = await env.worker.runOrg({ org });
  expect(report).toMatchObject({ ok: true, from: 0, to: 3600 });
  expect(report.missingRanges).toEqual(Array.from({ length: 10 }, (_, i) => ({
    from: i * 300, to: (i + 1) * 300, reason: 'expired'
  })));
  for (const source of [env.deviceStats, env.applicationStats]) {
    expect(source.find.mock.calls.map(([filter]) => filter.time.$gte)).toEqual([3000, 3300]);
  }
  expect(env.rollups.rows.filter(row => row.start === 2700)).toEqual(prior);
  expect(env.rollups.findOne({ org, interval: 300, start: 3300, scope: 'org' }))
    .toMatchObject({ sum: 2 });
  expect(env.checkpoints.rows[0].checkpoint).toBe(3600);
});

test('an empty partial hour before the replay start is not reported missing', async () => {
  const env = setup();
  env.deviceStats.rows.length = 0;
  expect(await env.worker.runOrg({ org }))
    .toMatchObject({ ok: true, from: 1800, missingRanges: [] });
});

test('missing children leave the previous hour summary intact', async () => {
  const env = setup({ replayWindowSeconds: 3600 });
  env.deviceStats.rows.length = 0;
  const prior = { org, interval: 3600, start: 0, sum: 42 };
  env.rollups.rows.push(prior);
  expect(await env.worker.runOrg({ org })).toMatchObject({
    ok: true,
    missingRanges: [{ from: 0, to: 3600, reason: 'no-children' }]
  });
  expect(env.rollups.rows).toEqual([prior]);
});
