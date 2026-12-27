/** @jest-environment node */
const { Types: { ObjectId } } = require('mongoose');

jest.mock('../mongoConns.js', () => {
  const analytics = require('mongoose').createConnection();
  return () => ({ getAnalyticsDB: () => analytics });
});
const Model = require('../models/analytics/networkAnalyticsRollup');
const {
  bucketStart, bucketRange, accumulate, emptyAccumulator, finalizePoint, mergeAccumulators,
  reduceRawRows, mergeChildRollups, dedupeRawRows, METRICS_BY_SCOPE, RETENTION_SECONDS
} = require('../services/analyticsRollup');

const org = new ObjectId();
const device = new ObjectId();
const now = 7200000;
const row = (time, value, extra) => ({
  org, device, time, stats: { 'a.b': { rx_bps: value } }, ...extra
});
const reduce = rows => reduceRawRows({ org, rows, now });
const scope = (docs, name) => docs.filter(d => d.scope === name);

test('UTC edges, gaps, invalid ranges and open windows', () => {
  expect(bucketRange(0, 900, 300)).toEqual([0, 300, 600]);
  for (const t of [-1, 1.5, Infinity, 2 ** 53]) {
    expect(() => bucketStart(t, 300)).toThrow(RangeError);
  }
  expect(() => bucketRange(1, 600, 300)).toThrow(RangeError);
  expect(() => bucketStart(0, 60)).toThrow(RangeError);
  const docs = reduce([0, 299, 300, 901, 7200].map(t => row(t, 2)));
  expect(scope(docs, 'org').map(d => [d.start, d.count])).toEqual([[0, 2], [300, 1], [900, 1]]);
  expect(reduce([])).toEqual([]);
});

test('sample weights and extrema survive hourly merge, foreign children are rejected', () => {
  const docs = scope(reduce([0, 1, 300, 301, 302].map(t => row(t, t < 300 ? 1 : 6))), 'org');
  const copy = { ...docs[0] };
  const result = mergeChildRollups([...docs, ...[
    { org: new ObjectId() }, { metric: 'tx_bps' }, { interval: 3600 }, { start: 3600 },
    { scope: 'device', device }, { subject: 'bad' }
  ].map(change => ({ ...copy, ...change }))], { now });
  expect(result.rejected).toBe(6);
  expect(result[0]).toMatchObject({ sum: 20, count: 5, min: 1, max: 6, interval: 3600, start: 0 });
  expect(result[0].sum / result[0].count).toBe(4);
  expect(docs[0]).toEqual(copy);
  expect(mergeAccumulators([])).toBeNull();
  const a = emptyAccumulator();
  for (const v of [NaN, Infinity, '3', null]) accumulate(a, v);
  expect(finalizePoint(a)).toBeNull();
  expect(mergeAccumulators([a, ...docs]))
    .toEqual({ sum: 20, count: 5, min: 1, max: 6, rejected: 4 });
});

test('latest timestamp then greatest id wins, applications dedupe independently', () => {
  const low = new ObjectId('000000000000000000000001');
  const high = new ObjectId('000000000000000000000002');
  const old = row(1, 9, { updatedAt: new Date(1), _id: high });
  const corrected = row(1, 4, { updatedAt: new Date(2), _id: high });
  const rows = [corrected, old, row(1, 7, { updatedAt: new Date(2), _id: low })];
  expect(dedupeRawRows(rows, { scope: 'device' }).rows).toEqual([corrected]);
  expect(scope(reduce([old]), 'org')[0].sum).toBe(9);
  expect(scope(reduce(rows), 'org')[0]).toMatchObject({ sum: 4, count: 1 });
  const apps = ['a.b', 'a.b', 'b'].map(app => ({ ...old, app, stats: { x: 9, y: 8 } }));
  expect(scope(reduce(apps), 'application')).toMatchObject([
    { subject: 'a.b', count: 1, sum: 1 }, { subject: 'b', count: 1, sum: 1 }
  ]);
});

test('malformed identities, times, keys, application stats and values are counted', () => {
  const docs = reduce([
    ...[null, -1, 2 ** 53, 1.5].map(t => row(t, 1)),
    row(0, 1, { org: String(org) }), row(0, 1, { device: null }),
    row(1, 1, { app: 'é'.repeat(65) }), row(2, 1, { app: 'x', stats: null }),
    row(3, 1, {
      stats: { 'x\n': {}, '': {}, a: { rx_bps: NaN, tx_bps: Infinity, rx_pps: '1', tx_pps: null } }
    })
  ]);
  expect(docs).toHaveLength(0);
  expect(docs.rejected).toBe(14);
});

test('simultaneous totals, sparse metrics, literal tunnels and schema parity', async () => {
  const docs = reduce([
    row(1, 0, {
      stats: { 'a.b': { rx_bps: 2 }, b: { rx_bps: 3, tx_pps: 4 } },
      tunnels: { 1.2: { rtt: 7, drop_rate: 0 } },
      health: { cpu: 12, disk: 'no' }
    }), row(1, 6, { device: new ObjectId() }), row(2, 1), row(2, 1, { app: 'foo' })
  ]);
  expect(docs.rejected).toBe(1);
  expect(scope(docs, 'interface')[0].subject).toBe('a:b');
  expect(scope(docs, 'device')[0]).toMatchObject({ sum: 6, count: 2, max: 5 });
  expect(scope(docs, 'org')).toMatchObject([
    { sum: 12, count: 2, max: 11 }, { sum: 4, count: 1 }
  ]);
  expect(scope(docs, 'tunnel')).toMatchObject([
    { subject: '1.2', metric: 'rtt', sum: 7 }, { metric: 'drop_rate', sum: 0 }
  ]);
  expect(scope(docs, 'health')).toMatchObject([{ metric: 'cpu', sum: 12 }]);
  expect(METRICS_BY_SCOPE).toEqual(Model.METRICS_BY_SCOPE);
  expect(RETENTION_SECONDS).toEqual(Model.RETENTION_SECONDS);
  for (const d of [...docs, ...mergeChildRollups(docs, { now, group: true })]) {
    expect(d.org).toBeInstanceOf(ObjectId);
    if (d.scope === 'org') expect(d.device).toBeNull();
    else expect(d.device).toBeInstanceOf(ObjectId);
    expect(d.updatedAt).toEqual(new Date(now));
    expect(d.expiresAt).toEqual(Model.expiresAtFor(d.interval, d.start));
    await new Model(d).validate();
  }
});
