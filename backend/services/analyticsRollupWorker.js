function failure (code, cause) {
  return Object.assign(new Error(code, { cause }), { code });
}

function createAnalyticsRollupWorker (options = {}) {
  const { ObjectId } = require('mongoose').Types;
  const { randomUUID } = require('crypto');
  const { bucketStart, createRawReducer, createHourReducer } = require('./analyticsRollup');
  const {
    config = {}, clock = () => Date.now(), random = Math.random,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
    alert = () => {}, ownerId = 'analytics',
    checkpoints = require('../models/analytics/networkAnalyticsCheckpoint'),
    rollups = require('../models/analytics/networkAnalyticsRollup'),
    deviceStats = require('../models/analytics/deviceStats').deviceStats,
    applicationStats = require('../models/analytics/applicationStats')
  } = options;
  // Native cursors keep BSON identities and avoid automatic timestamp rewriting.
  const collection = model => model.collection || model;
  const output = collection(rollups);
  const sources = [collection(deviceStats), collection(applicationStats)];
  const limit = (name, cap, min = 1) => Number.isSafeInteger(config[name])
    ? Math.max(min, Math.min(cap, config[name]))
    : cap;
  const batchSize = limit('batchSize', 500);
  const bulkSize = limit('maxBulkWrites', 500);
  const memoryCap = limit('memoryCap', 50000, 1000);
  const concurrency = limit('concurrency', 2);
  const {
    leaseMs = 60000, retryBaseMs = 100, maxRetries = 3, replayWindowSeconds = 1800,
    lagAlertSeconds = 1800,
    rawRetentionSeconds = Number.isFinite(config.analyticsStatsKeepTime)
      ? config.analyticsStatsKeepTime
      : 7200
  } = config;
  const tenant = org => {
    if (org instanceof ObjectId) return org;
    if (typeof org !== 'string' || !ObjectId.isValid(org)) throw new TypeError('Invalid org');
    return new ObjectId(org);
  };
  const guard = ({ org, owner, fence }) => ({
    org, 'lease.owner': owner, 'lease.fence': fence
  });
  const live = token => ({ ...guard(token), 'lease.expiresAt': { $gt: new Date(clock()) } });

  async function acquireLease (org) {
    org = tenant(org);
    const owner = ownerId + '-' + randomUUID();
    const now = +clock();
    let doc;
    try {
      doc = await checkpoints.findOneAndUpdate({
        org,
        $or: [{ lease: { $exists: false } }, { 'lease.expiresAt': { $lte: new Date(now) } },
          { 'lease.owner': owner }]
      }, {
        $set: { 'lease.owner': owner, 'lease.expiresAt': new Date(now + leaseMs) },
        $inc: { 'lease.fence': 1 }
      }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    } catch (err) {
      if (err.code === 11000) throw failure('LEASE_BUSY', err);
      throw err;
    }
    if (!doc?.lease) throw failure('LEASE_BUSY');
    return { org, owner, fence: doc.lease.fence };
  }

  async function assertLease (token) {
    const doc = await checkpoints.findOne(live(token));
    if (!doc) throw failure('LEASE_LOST');
    return doc;
  }

  async function renewLease (token) {
    const result = await checkpoints.updateOne(live(token), {
      $set: { 'lease.expiresAt': new Date(+clock() + leaseMs) }
    });
    if (!result.matchedCount) throw failure('LEASE_LOST');
  }

  async function protect (token) {
    const doc = await assertLease(token);
    if (+doc.lease.expiresAt - +clock() <= leaseMs / 2) await renewLease(token);
  }

  async function releaseLease (token) {
    return checkpoints.updateOne(guard(token), { $unset: { lease: 1 } });
  }

  async function advanceCheckpoint (token, nextCheckpoint) {
    if (bucketStart(nextCheckpoint, 300) !== nextCheckpoint) throw new RangeError('Bad checkpoint');
    const result = await checkpoints.updateOne(live(token), {
      $set: { checkpoint: nextCheckpoint }, $unset: { lease: 1 }
    });
    return { leaseLost: !result.matchedCount };
  }

  async function assertSourceIndexes () {
    const expected = JSON.stringify({ org: 1, time: 1, _id: 1 });
    try {
      if (options.verifySourceIndexes) {
        if (await options.verifySourceIndexes()) return;
      } else {
        for (const source of sources) {
          const cursor = await source.listIndexes();
          const indexes = Array.isArray(cursor) ? cursor : await cursor.toArray();
          if (!indexes.some(i => JSON.stringify(i.key) === expected)) {
            throw failure('SOURCE_INDEX_MISSING');
          }
        }
        return;
      }
    } catch (err) {
      throw failure('SOURCE_INDEX_MISSING', err);
    }
    throw failure('SOURCE_INDEX_MISSING');
  }

  async function write (run, operation) {
    // Three attempts by default, including the initial write.
    for (let attempt = 0; ; attempt++) {
      await protect(run.token);
      try {
        return await operation();
      } catch (err) {
        if (attempt + 1 >= maxRetries) throw failure('WRITE_FAILED', err);
        run.report.retries++;
        await sleep(retryBaseMs * 2 ** attempt * (0.5 + random()));
      }
    }
  }

  async function replace (run, docs, interval, start) {
    const bucket = { org: run.token.org, interval, start };
    const keys = [];
    for (let i = 0; i < docs.length; i += bulkSize) {
      const ops = docs.slice(i, i + bulkSize).map(doc => {
        const { org, scope, device, subject, metric } = doc;
        const { sum, count, min, max, updatedAt, expiresAt } = doc;
        const update = { $set: { sum, count, min, max, updatedAt, expiresAt } };
        const key = { scope, device, subject, metric };
        keys.push(key);
        const filter = { org, ...key, interval, start };
        return { updateOne: { filter, update, upsert: true } };
      });
      await write(run, () => output.bulkWrite(ops));
      run.report.replaced += ops.length;
    }
    if (docs.rejected) return;
    if (keys.length) bucket.$nor = keys;
    const result = await write(run, () => output.deleteMany(bucket));
    run.report.deleted += result.deletedCount;
  }

  async function scan (run, source, filter, reducer, raw) {
    let count = 0;
    let time;
    const cursor = source.find(filter);
    if (raw) cursor.sort({ time: 1, _id: 1 });
    cursor.batchSize(batchSize);
    for await (const row of cursor) {
      if (raw) run.report.scanned++;
      if (raw && count && row.time !== time) reducer.flush();
      time = row.time;
      if (source === sources[1] && !Object.hasOwn(row, 'app')) {
        reducer.add({ ...row, app: null });
      } else reducer.add(row);
      if (++count % batchSize === 0) await protect(run.token);
    }
    if (raw) reducer.flush();
    return count;
  }

  async function processRange (run, now, backfill) {
    const { report, token } = run;
    const { org, from, to } = report;
    const missing = (from, length, reason) =>
      report.missingRanges.push({ from, to: from + length, reason });
    const hours = new Set();
    if (!backfill && from > 0 && from % 3600 === 0) hours.add(from - 3600);
    for (let start = from; start < to; start += 300) {
      if (start + 300 + rawRetentionSeconds <= run.seconds) {
        missing(start, 300, 'expired');
        continue;
      }
      await protect(token);
      const reducer = createRawReducer({ org, now, memoryCap });
      let scanned = 0;
      const filter = { org, time: { $gte: start, $lt: start + 300 } };
      for (const source of sources) scanned += await scan(run, source, filter, reducer, true);
      if (backfill && !scanned) {
        missing(start, 300, 'no-source-data');
        continue;
      }
      const docs = reducer.finish();
      report.rejected += docs.rejected;
      await replace(run, docs, 300, start);
      const hour = bucketStart(start, 3600);
      if (hour + 3600 <= run.closed) hours.add(hour);
    }
    for (const hourStart of hours) {
      await protect(token);
      const reducer = createHourReducer({ org, now, hourStart, group: true, memoryCap });
      const count = await scan(run, output, {
        org,
        interval: 300,
        start: { $gte: hourStart, $lt: hourStart + 3600 },
        expiresAt: { $gt: new Date(now) }
      }, reducer, false);
      if (!count) {
        if (hourStart >= from) missing(hourStart, 3600, 'no-children');
        continue;
      }
      const docs = reducer.finish();
      report.rejected += docs.rejected;
      await replace(run, docs, 3600, hourStart);
    }
  }

  async function execute ({ org, from, to, now = clock() }, backfill) {
    org = tenant(org);
    const started = +clock();
    const seconds = Math.floor(+now / 1000);
    const closed = bucketStart(seconds, 300);
    if (backfill && (bucketStart(from, 300) !== from || bucketStart(to, 300) !== to ||
        from >= to || to > closed)) throw new RangeError('Invalid backfill range');
    const report = {
      ok: false,
      org,
      from,
      to: backfill ? to : closed,
      scanned: 0,
      rejected: 0,
      replaced: 0,
      deleted: 0,
      missingRanges: [],
      retries: 0,
      lagSeconds: 0,
      leaseLost: false
    };
    const run = { report, seconds, closed };
    function failed (err) {
      report.ok = false;
      report.error = err.code || 'ROLLUP_FAILED';
      report.leaseLost = report.error === 'LEASE_LOST';
      alert('error', report.error, { org, err });
    }
    try {
      run.token = await acquireLease(org);
      const { checkpoint } = await assertLease(run.token);
      const valid = Number.isSafeInteger(checkpoint) && checkpoint >= 0 && checkpoint % 300 === 0;
      if (!backfill) {
        const replay = bucketStart(Math.max(0, closed - replayWindowSeconds), 300);
        report.from = valid ? Math.min(checkpoint, replay) : replay;
      }
      // Lag measures age of the durable checkpoint before replay, or first range start.
      report.lagSeconds = Math.max(0, seconds - (valid ? checkpoint : report.from));
      if (report.lagSeconds > lagAlertSeconds) {
        alert('warn', 'LAG_HIGH', { org, lagSeconds: report.lagSeconds });
      }
      if (!backfill && closed <= 300) report.skipped = 'no-closed-window';
      else if (report.from < report.to) {
        await assertSourceIndexes();
        await processRange(run, now, backfill);
        await protect(run.token);
        if (!backfill) {
          const result = await advanceCheckpoint(run.token, closed);
          if (result.leaseLost) throw failure('LEASE_LOST');
          run.token = null;
        }
      }
      report.ok = true;
    } catch (err) {
      failed(err);
    } finally {
      if (run.token) {
        try {
          await releaseLease(run.token);
        } catch (err) {
          failed(err);
        }
      }
      report.durationMs = +clock() - started;
    }
    return report;
  }

  const runOrg = args => execute(args, false);
  const backfillOrgRange = args => execute(args, true);
  async function runOrgs ({ orgs, now }) {
    const reports = [];
    let next = 0;
    async function consume () {
      while (next < orgs.length) {
        const i = next++;
        reports[i] = await runOrg({ org: orgs[i], now });
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, orgs.length) }, consume));
    return reports;
  }
  return {
    acquireLease,
    assertLease,
    renewLease,
    releaseLease,
    advanceCheckpoint,
    assertSourceIndexes,
    runOrg,
    backfillOrgRange,
    runOrgs
  };
}

module.exports = { createAnalyticsRollupWorker };
