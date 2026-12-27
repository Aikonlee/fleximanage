const { Types: { ObjectId } } = require('mongoose');

// Keep the reducer independent of connection setup. Parity is checked against the schema.
const INTERVALS = [300, 3600];
const rates = ['rx_bps', 'tx_bps', 'rx_pps', 'tx_pps'];
const METRICS_BY_SCOPE = {
  org: rates,
  device: rates,
  interface: rates,
  tunnel: [...rates, 'rtt', 'drop_rate'],
  health: ['cpu', 'mem', 'disk', 'temp'],
  application: ['reported']
};
const SCOPES = Object.keys(METRICS_BY_SCOPE);
const RETENTION_SECONDS = { 300: 8 * 86400, 3600: 35 * 86400 };
const validTime = t => Number.isSafeInteger(t) && t >= 0;
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const validKey = s => typeof s === 'string' && s.length > 0 && Buffer.byteLength(s) <= 128 &&
  !/\p{Cc}/u.test(s);

function bucketStart (time, interval) {
  if (!validTime(time) || !INTERVALS.includes(interval)) throw new RangeError('Invalid bucket');
  return Math.floor(time / interval) * interval;
}

function bucketRange (from, to, interval) {
  if (bucketStart(from, interval) !== from || bucketStart(to, interval) !== to || from >= to) {
    throw new RangeError('Invalid range');
  }
  return Array.from({ length: (to - from) / interval }, (_, i) => from + i * interval);
}

function expiresAtFor (interval, start) {
  bucketStart(start, interval);
  return new Date((start + interval + RETENTION_SECONDS[interval]) * 1000);
}

function emptyAccumulator () {
  return { sum: 0, count: 0, min: Infinity, max: -Infinity, rejected: 0 };
}

function accumulate (acc, value) {
  if (!Number.isFinite(value)) {
    acc.rejected++;
  } else {
    acc.sum += value;
    acc.count++;
    acc.min = Math.min(acc.min, value);
    acc.max = Math.max(acc.max, value);
  }
  return acc;
}

function mergeAccumulators (list) {
  if (!list.length) return null;
  const result = emptyAccumulator();
  for (const a of list) {
    result.sum += a.sum;
    result.count += a.count;
    result.rejected += a.rejected || 0;
    if (a.count) {
      result.min = Math.min(result.min, a.min);
      result.max = Math.max(result.max, a.max);
    }
  }
  return result;
}

function finalizePoint ({ sum, count, min, max }) {
  if (!count) return null;
  if (!Number.isFinite(sum) || !Number.isSafeInteger(count)) throw new RangeError('Overflow');
  return { sum, count, min, max };
}

function createDeduper ({ scope, org, memoryCap }) {
  const winners = new Map();
  let rejected = 0;
  const timestamp = row => +new Date(row.updatedAt || 0) || 0;
  function add (row) {
    const app = scope === 'application' || (!scope && row && Object.hasOwn(row, 'app'));
    if (!(row?.org instanceof ObjectId) || !(row.device instanceof ObjectId) ||
        (org && !row.org.equals(org)) || !validTime(row.time) || (app && !validKey(row.app))) {
      rejected++;
      return;
    }
    const key = JSON.stringify([row.org, row.device, row.time, app ? row.app : null]);
    const old = winners.get(key);
    if (!old || timestamp(row) > timestamp(old) ||
        (timestamp(row) === timestamp(old) && String(row._id) > String(old._id))) {
      winners.set(key, row);
      checkSize(winners.size, memoryCap);
    }
  }
  return { add, finish: () => ({ rows: [...winners.values()], rejected }) };
}

function dedupeRawRows (rows, options = {}) {
  const deduper = createDeduper(options);
  for (const row of rows) deduper.add(row);
  return deduper.finish();
}

function checkSize (size, cap) {
  if (size > cap) throw Object.assign(new Error('Memory cap'), { code: 'MEMORY_CAP' });
}

function seriesMap (interval, now, memoryCap) {
  const points = new Map();
  const updatedAt = new Date(now);
  if (!Number.isFinite(+updatedAt)) throw new RangeError('Invalid now');
  function add (org, scope, device, subject, metric, start, value) {
    const key = JSON.stringify([org, scope, device, subject, metric, start]);
    if (!points.has(key)) {
      checkSize(points.size + 1, memoryCap);
      const expiresAt = expiresAtFor(interval, start);
      points.set(key, {
        fields: { org, scope, device, subject, metric, interval, start, updatedAt, expiresAt },
        acc: emptyAccumulator()
      });
    }
    const point = points.get(key);
    if (typeof value === 'number') accumulate(point.acc, value);
    else point.acc = mergeAccumulators([point.acc, value]);
  }
  function finish (rejected) {
    const docs = Array.from(points.values(), p => ({ ...p.fields, ...finalizePoint(p.acc) }));
    Object.defineProperty(docs, 'rejected', { value: rejected });
    return docs;
  }
  return { add, finish };
}

function createRawReducer ({ org, interval = 300, now, memoryCap }) {
  if (!(org instanceof ObjectId)) throw new TypeError('Invalid org');
  const closed = bucketStart(Math.floor(+now / 1000), interval);
  const series = seriesMap(interval, now, memoryCap);
  let rejected = 0;
  let pending = createDeduper({ org, memoryCap });
  function metrics (scope, data, emit) {
    if (data === undefined) return;
    if (!record(data)) {
      rejected++;
      return;
    }
    for (const metric of METRICS_BY_SCOPE[scope]) {
      if (!Object.hasOwn(data, metric)) continue;
      if (Number.isFinite(data[metric])) emit(metric, data[metric]);
      else rejected++;
    }
  }
  // Flush only at timestamp boundaries so device totals span cursor pages.
  function flush () {
    const unique = pending.finish();
    pending = createDeduper({ org, memoryCap });
    rejected += unique.rejected;
    const totals = new Map();
    for (const { time, device, stats, tunnels, health, app } of unique.rows) {
      if (time >= closed) continue;
      const start = bucketStart(time, interval);
      const emit = (scope, subject) => (metric, value) =>
        series.add(org, scope, device, subject, metric, start, value);
      if (app !== undefined) {
        if (record(stats)) emit('application', app)('reported', 1);
        else rejected++;
        continue;
      }
      const sums = {};
      for (const [scope, data] of [['interface', stats], ['tunnel', tunnels]]) {
        if (data === undefined) continue;
        if (!record(data)) {
          rejected++;
          continue;
        }
        const seen = new Set();
        for (const key in data) {
          if (!Object.hasOwn(data, key)) continue;
          const subject = scope === 'interface' ? key.replaceAll('.', ':') : key;
          if (!validKey(subject) || seen.has(subject)) {
            rejected++;
            continue;
          }
          seen.add(subject);
          metrics(scope, data[key], (metric, value) => {
            emit(scope, subject)(metric, value);
            if (scope === 'interface') sums[metric] = (sums[metric] ?? 0) + value;
          });
        }
      }
      metrics('health', health, emit('health', ''));
      if (!totals.has(time)) totals.set(time, {});
      const total = totals.get(time);
      for (const [metric, value] of Object.entries(sums)) {
        if (!Number.isFinite(value)) throw new RangeError('Overflow');
        emit('device', '')(metric, value);
        total[metric] = (total[metric] ?? 0) + value;
      }
    }
    for (const [time, total] of totals) {
      for (const [metric, value] of Object.entries(total)) {
        if (!Number.isFinite(value)) throw new RangeError('Overflow');
        series.add(org, 'org', null, '', metric, bucketStart(time, interval), value);
      }
    }
  }
  function finish () {
    flush();
    return series.finish(rejected);
  }
  return { add: row => pending.add(row), flush, finish };
}

function reduceRawRows ({ rows, ...options }) {
  const reducer = createRawReducer(options);
  for (const row of rows) reducer.add(row);
  return reducer.finish();
}

// A standalone call expects one series. The worker explicitly groups a whole tenant hour.
function createHourReducer ({ now, org, hourStart, group = false, memoryCap }) {
  const series = seriesMap(3600, now, memoryCap);
  let rejected = 0;
  let first;
  function add (child) {
    const { scope, device, subject, metric, start, count, sum, min, max } = child;
    const identity = JSON.stringify([scope, device, subject, metric]);
    if (child.interval !== 300 || !validTime(start) || start % 300 ||
        !(child.org instanceof ObjectId) || (org && !child.org.equals(org)) ||
        !SCOPES.includes(scope) || !METRICS_BY_SCOPE[scope].includes(metric) ||
        (scope === 'org' ? device !== null : !(device instanceof ObjectId)) ||
        (['org', 'device', 'health'].includes(scope) ? subject !== '' : !validKey(subject)) ||
        !Number.isSafeInteger(count) || count < 1 || ![sum, min, max].every(Number.isFinite) ||
        (hourStart != null && bucketStart(start, 3600) !== hourStart) ||
        (!group && first && first !== identity)) {
      rejected++;
      return;
    }
    first = identity;
    org = child.org;
    hourStart = bucketStart(start, 3600);
    series.add(org, scope, device, subject, metric, hourStart, child);
  }
  return { add, finish: () => series.finish(rejected) };
}

function mergeChildRollups (children, options) {
  const reducer = createHourReducer(options);
  for (const child of children) reducer.add(child);
  return reducer.finish();
}

module.exports = {
  INTERVALS,
  SCOPES,
  METRICS_BY_SCOPE,
  RETENTION_SECONDS,
  expiresAtFor,
  bucketStart,
  bucketRange,
  emptyAccumulator,
  accumulate,
  mergeAccumulators,
  finalizePoint,
  createRawReducer,
  createHourReducer,
  dedupeRawRows,
  reduceRawRows,
  mergeChildRollups
};
