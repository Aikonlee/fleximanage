// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

'use strict';

const crypto = require('crypto');
const {
  EnqueueFailedError,
  enqueueFromOutbox
} = require('./dispatchOutbox');

const DEFAULT_RELAY_INTERVAL_MS = 5000;
const DEFAULT_RELAY_LEASE_MS = 30000;
const DEFAULT_RELAY_BATCH_SIZE = 50;
const DEFAULT_RECOVERY_BATCH_SIZE = 50;
const DEFAULT_COMPLETION_BATCH_SIZE = 50;
const DEFAULT_ENQUEUE_BASE_BACKOFF_MS = 1000;
const DEFAULT_ENQUEUE_MAX_BACKOFF_MS = 60000;
const DEFAULT_FALLBACK_DISPATCH_LEASE_MS = 60000;
const DEFAULT_STOP_DRAIN_TIMEOUT_MS = 10000;

function getPreDispatchFence () {
  return require('./preDispatchFence');
}

function getCutoverGuard () {
  return require('./cutoverGuard');
}

function assertRelayHealthy ({
  healthGate = null,
  configs = null,
  operation = 'outbox relay'
} = {}) {
  try {
    if (typeof healthGate === 'function') {
      return healthGate({ operation });
    }
    if (configs) {
      return getCutoverGuard().assertWorkerHeartbeatHealthy({
        configs,
        operation
      });
    }
    return { checked: false, healthy: true };
  } catch (err) {
    if (err && typeof err === 'object') {
      err.healthGateBlocked = true;
    }
    throw err;
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const PRODUCTION_DATABASE_NAMES = new Set([
  'flexiwan',
  'flexiwanAnalytics',
  'flexibilling',
  'flexivpn',
  'admin',
  'local',
  'config'
]);
const PRODUCTION_MONGO_PORTS = new Set([27017, 27018, 27019]);
const PRODUCTION_REDIS_PORTS = new Set([6379]);
const INVALID_DB_NAME_PATTERN = /[\s/. "$*<>:|?]/;
const DEFAULT_ISOLATED_DB_NAME_PATTERN = /(test|scratch|isolated)/i;

class ExplicitMongoTargetError extends Error {
  constructor (message) {
    super(message);
    this.name = 'ExplicitMongoTargetError';
  }
}

function isOutboxRelayEnabled (configsObj) {
  if (!configsObj || typeof configsObj.get !== 'function') return false;
  return (
    configsObj.get('brokerPreDispatchFenceEnabled', 'boolean') === true &&
    configsObj.get('brokerOutboxRelayEnabled', 'boolean') === true
  );
}

function parseHostPort (authorityItem) {
  const trimmed = authorityItem.trim();
  if (!trimmed) {
    return { host: '', port: null };
  }
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return { host: '', port: null };
    const host = trimmed.slice(0, closeIdx + 1).toLowerCase();
    const rest = trimmed.slice(closeIdx + 1);
    if (!rest) return { host, port: null };
    if (!rest.startsWith(':')) return { host: '', port: null };
    const port = Number.parseInt(rest.slice(1), 10);
    return { host, port: Number.isInteger(port) ? port : NaN };
  }
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx === -1) {
    return { host: trimmed.toLowerCase(), port: null };
  }
  const host = trimmed.slice(0, colonIdx).toLowerCase();
  const portRaw = trimmed.slice(colonIdx + 1);
  if (!/^\d+$/.test(portRaw)) {
    return { host, port: NaN };
  }
  return { host, port: Number.parseInt(portRaw, 10) };
}

function extractMongoDatabaseName (mongoUrl) {
  if (typeof mongoUrl !== 'string' || !/^mongodb(\+srv)?:\/\//.test(mongoUrl.trim())) {
    return '';
  }
  const withoutScheme = mongoUrl.trim().replace(/^mongodb(\+srv)?:\/\//, '');
  const withoutQuery = withoutScheme.split('?')[0];
  const slashIndex = withoutQuery.indexOf('/');
  if (slashIndex === -1) {
    return '';
  }
  return withoutQuery.slice(slashIndex + 1).trim();
}

function assertExplicitMongoTarget (mongoUrl, options = {}) {
  const {
    requireIsolatedLoopback = false,
    expectedDatabaseName = null,
    forbiddenDatabaseNames = null,
    allowedDatabaseNamePattern = DEFAULT_ISOLATED_DB_NAME_PATTERN
  } = options;

  if (typeof mongoUrl !== 'string' || !mongoUrl.trim()) {
    throw new ExplicitMongoTargetError(
      'Refusing to start outbox relay: explicit MongoDB URI is required'
    );
  }
  const trimmed = mongoUrl.trim();
  const isSrv = /^mongodb\+srv:\/\//.test(trimmed);
  if (!/^mongodb(\+srv)?:\/\//.test(trimmed)) {
    throw new ExplicitMongoTargetError(
      'Refusing to start outbox relay: MongoDB URI must use mongodb:// or mongodb+srv:// scheme'
    );
  }
  if (requireIsolatedLoopback && isSrv) {
    throw new ExplicitMongoTargetError(
      'Refusing to start isolated test against mongodb+srv:// target'
    );
  }

  const withoutScheme = trimmed.replace(/^mongodb(\+srv)?:\/\//, '');
  const withoutQuery = withoutScheme.split('?')[0];
  const slashIndex = withoutQuery.indexOf('/');
  if (slashIndex === -1) {
    throw new ExplicitMongoTargetError(
      'Refusing to start outbox relay: MongoDB URI must specify an explicit database name'
    );
  }

  const authorityRaw = withoutQuery.slice(0, slashIndex);
  const atIndex = authorityRaw.lastIndexOf('@');
  const hostsRaw = atIndex === -1 ? authorityRaw : authorityRaw.slice(atIndex + 1);
  const hosts = hostsRaw.split(',').map((h) => h.trim()).filter(Boolean);
  if (hosts.length === 0) {
    throw new ExplicitMongoTargetError(
      'Refusing to start outbox relay: MongoDB URI must include at least one host'
    );
  }

  const dbName = withoutQuery.slice(slashIndex + 1).trim();
  if (!dbName || INVALID_DB_NAME_PATTERN.test(dbName)) {
    throw new ExplicitMongoTargetError(
      'Refusing to start outbox relay: MongoDB URI must specify a valid explicit database name'
    );
  }

  if (expectedDatabaseName && dbName !== expectedDatabaseName) {
    throw new ExplicitMongoTargetError(
      `Refusing to start outbox relay: expected database "${expectedDatabaseName}", got "${dbName}"`
    );
  }

  if (forbiddenDatabaseNames) {
    const forbidden = forbiddenDatabaseNames instanceof Set
      ? forbiddenDatabaseNames
      : new Set(forbiddenDatabaseNames);
    if (forbidden.has(dbName)) {
      throw new ExplicitMongoTargetError(
        `Refusing to start outbox relay: database "${dbName}" is forbidden`
      );
    }
  }

  for (const item of hosts) {
    const { host, port } = parseHostPort(item);
    if (!host || Number.isNaN(port) || (port !== null && (port < 1 || port > 65535))) {
      throw new ExplicitMongoTargetError(
        'Refusing to start outbox relay: MongoDB URI contains invalid host or port'
      );
    }
    if (requireIsolatedLoopback) {
      if (!LOOPBACK_HOSTS.has(host)) {
        throw new ExplicitMongoTargetError(
          `Refusing isolated MongoDB connection to non-loopback host "${host}"`
        );
      }
      const effectivePort = port === null ? 27017 : port;
      if (PRODUCTION_MONGO_PORTS.has(effectivePort)) {
        throw new ExplicitMongoTargetError(
          `Refusing isolated MongoDB connection on default port ${effectivePort}`
        );
      }
    }
  }

  if (requireIsolatedLoopback) {
    if (PRODUCTION_DATABASE_NAMES.has(dbName)) {
      throw new ExplicitMongoTargetError(
        `Refusing isolated MongoDB connection to protected database "${dbName}"`
      );
    }
    if (allowedDatabaseNamePattern && !allowedDatabaseNamePattern.test(dbName)) {
      throw new ExplicitMongoTargetError(
        `Refusing isolated MongoDB connection: database "${dbName}" must indicate test/scratch`
      );
    }
  }

  return { dbName, hosts };
}

function assertExplicitRedisTarget (redisUrl, { requireIsolatedLoopback = false } = {}) {
  if (typeof redisUrl !== 'string' || !redisUrl.trim()) {
    throw new Error('Explicit Redis URI is required');
  }
  const trimmed = redisUrl.trim();
  if (!/^rediss?:\/\//.test(trimmed)) {
    throw new Error('Redis URI must use redis:// or rediss:// scheme');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_err) {
    throw new Error('Redis URI is malformed');
  }
  const host = (parsed.hostname || '').toLowerCase();
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 6379;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Redis URI must specify a valid host and port');
  }
  if (requireIsolatedLoopback) {
    if (!LOOPBACK_HOSTS.has(host)) {
      throw new Error(`Refusing isolated Redis connection to non-loopback host "${host}"`);
    }
    if (PRODUCTION_REDIS_PORTS.has(port)) {
      throw new Error(`Refusing isolated Redis connection on default port ${port}`);
    }
  }
  return { host, port };
}

function computeEnqueueBackoffMs (
  attempts,
  {
    baseBackoffMs = DEFAULT_ENQUEUE_BASE_BACKOFF_MS,
    maxBackoffMs = DEFAULT_ENQUEUE_MAX_BACKOFF_MS
  } = {}
) {
  const safeAttempts = Number.isInteger(attempts) && attempts > 0 ? attempts : 1;
  const exponent = Math.min(safeAttempts - 1, 20);
  return Math.min(maxBackoffMs, baseBackoffMs * Math.pow(2, exponent));
}

async function queryStoreDocs (store, filter, sortSpec, limit) {
  if (!store || typeof store.find !== 'function') {
    throw new Error('Durable outbox store with find() is required');
  }
  let cursor = store.find(filter);
  if (cursor && typeof cursor.sort === 'function') {
    cursor = cursor.sort(sortSpec);
  }
  if (cursor && typeof cursor.limit === 'function') {
    cursor = cursor.limit(limit);
  }
  if (cursor && typeof cursor.lean === 'function') {
    cursor = cursor.lean();
  }
  const rows = await cursor;
  return Array.isArray(rows) ? rows : [];
}

async function hasHigherRevision (store, record) {
  const newer = await store.findOne({
    entityType: record.entityType,
    entityId: record.entityId,
    machineId: record.machineId,
    revision: { $gt: record.revision }
  });
  return Boolean(newer);
}

async function hasUnresolvedSyncBarrier (store, record) {
  const barrier = await store.findOne({
    entityType: record.entityType,
    entityId: record.entityId,
    machineId: record.machineId,
    status: 'ambiguous',
    requiresSyncBarrier: true
  });
  return Boolean(barrier);
}

async function hasInFlightDispatch (store, record) {
  const inFlight = await store.findOne({
    entityType: record.entityType,
    entityId: record.entityId,
    machineId: record.machineId,
    status: 'dispatching',
    opId: { $ne: record.opId }
  });
  return Boolean(inFlight);
}

async function matchesAuthoritativeRevision (authoritativeRevisionProvider, record) {
  if (typeof authoritativeRevisionProvider !== 'function') {
    return true;
  }
  const auth = await authoritativeRevisionProvider({
    opId: record.opId,
    revision: record.revision,
    entityType: record.entityType,
    entityId: record.entityId,
    machineId: record.machineId,
    side: record.side || 'single',
    action: record.action
  });
  if (!auth) return false;
  if (auth.revision !== record.revision) return false;
  if (auth.opId !== undefined && auth.opId !== record.opId) return false;
  return true;
}

function buildExpiredLeaseError (doc, now) {
  const expIso = doc.dispatchLeaseExpiresAt
    ? new Date(doc.dispatchLeaseExpiresAt).toISOString()
    : 'missing-lease-timestamp';
  return (
    `Dispatch lease expired at ${expIso} (detected ${now.toISOString()}); ` +
    'possible socket send — marked ambiguous, sync barrier required'
  );
}

/**
 * Recovers expired `dispatching` leases safely via token-guarded single-document MongoDB CAS.
 *
 * REPLAY SAFETY INVARIANT:
 * Once a record entered `dispatching`, bytes may have crossed the WebSocket boundary before
 * broker crash/stall. Recovery NEVER resets an expired `dispatching` record back to
 * `pending_enqueue` or `queued` and NEVER re-enqueues a Kue job for it. Instead, it marks
 * the record `ambiguous` with `requiresSyncBarrier: true`, blocking subsequent revisions
 * for `(entityType, entityId, machineId)` until explicit reconciliation clears the barrier.
 */
async function recoverExpiredDispatchLeases ({
  store,
  now = new Date(),
  batchSize = DEFAULT_RECOVERY_BATCH_SIZE,
  fallbackDispatchLeaseMs = DEFAULT_FALLBACK_DISPATCH_LEASE_MS,
  shouldStop = null,
  logger = null
} = {}) {
  if (!store || typeof store.findOneAndUpdate !== 'function') {
    throw new Error('Durable outbox store with findOneAndUpdate() is required');
  }
  const fallbackCutoff = new Date(now.getTime() - fallbackDispatchLeaseMs);
  const candidates = await queryStoreDocs(
    store,
    {
      status: 'dispatching',
      $or: [
        { dispatchLeaseExpiresAt: { $lte: now } },
        {
          dispatchLeaseExpiresAt: null,
          updatedAt: { $lte: fallbackCutoff }
        }
      ]
    },
    { dispatchLeaseExpiresAt: 1, updatedAt: 1 },
    batchSize
  );

  const stats = {
    scanned: candidates.length,
    recoveredAmbiguous: 0,
    casMissed: 0,
    recoveredOps: []
  };

  for (const doc of candidates) {
    if (typeof shouldStop === 'function' && shouldStop()) {
      break;
    }
    const casFilter = {
      opId: doc.opId,
      machineId: doc.machineId,
      status: 'dispatching',
      dispatchToken: doc.dispatchToken
    };
    if (doc.dispatchLeaseExpiresAt !== null && doc.dispatchLeaseExpiresAt !== undefined) {
      casFilter.dispatchLeaseExpiresAt = { $lte: now };
    } else {
      casFilter.dispatchLeaseExpiresAt = null;
      casFilter.updatedAt = { $lte: fallbackCutoff };
    }

    const updated = await store.findOneAndUpdate(
      casFilter,
      {
        $set: {
          status: 'ambiguous',
          requiresSyncBarrier: true,
          dispatchToken: null,
          dispatchLeaseExpiresAt: null,
          leaseRecoveredAt: now,
          lastError: buildExpiredLeaseError(doc, now),
          updatedAt: now
        }
      },
      { new: true }
    );

    if (!updated) {
      stats.casMissed += 1;
      continue;
    }

    stats.recoveredAmbiguous += 1;
    stats.recoveredOps.push({
      opId: doc.opId,
      machineId: doc.machineId,
      revision: doc.revision,
      entityType: doc.entityType,
      entityId: doc.entityId
    });
    if (logger && typeof logger.warn === 'function') {
      logger.warn('Recovered expired dispatching lease as ambiguous with sync barrier', {
        params: {
          opId: doc.opId,
          machineId: doc.machineId,
          revision: doc.revision,
          entityType: doc.entityType,
          entityId: doc.entityId
        }
      });
    }
  }

  return stats;
}

/**
 * Optionally inspects `queued` records using a caller-supplied `queuedJobStateResolver`
 * (e.g., querying Kue job state). ONLY records in `status: 'queued'` (which mathematically
 * never had a socket send attempted) whose Kue job is proven `'failed'` or `'missing'`
 * are transitioned back to `pending_enqueue` via CAS on `{ opId, machineId, status: 'queued',
 * kueJobId }`. Active/inactive Kue jobs are untouched; `dispatching`/`ambiguous` are untouched.
 */
async function recoverOrphanedQueuedJobs ({
  store,
  queuedJobStateResolver = null,
  now = new Date(),
  batchSize = DEFAULT_RECOVERY_BATCH_SIZE,
  shouldStop = null,
  logger = null
} = {}) {
  if (typeof queuedJobStateResolver !== 'function') {
    return { scanned: 0, requeuedToPending: 0, casMissed: 0, stillActiveInQueue: 0 };
  }
  if (!store || typeof store.findOneAndUpdate !== 'function') {
    throw new Error('Durable outbox store with findOneAndUpdate() is required');
  }

  const candidates = await queryStoreDocs(
    store,
    { status: 'queued' },
    { updatedAt: 1 },
    batchSize
  );

  const stats = {
    scanned: candidates.length,
    requeuedToPending: 0,
    casMissed: 0,
    stillActiveInQueue: 0
  };

  for (const doc of candidates) {
    if (typeof shouldStop === 'function' && shouldStop()) {
      break;
    }
    if (await hasHigherRevision(store, doc)) {
      continue;
    }
    if (await hasUnresolvedSyncBarrier(store, doc)) {
      continue;
    }
    if (await hasInFlightDispatch(store, doc)) {
      continue;
    }

    const jobState = await queuedJobStateResolver(doc.kueJobId, doc);
    if (jobState !== 'failed' && jobState !== 'missing') {
      stats.stillActiveInQueue += 1;
      continue;
    }

    const updated = await store.findOneAndUpdate(
      {
        opId: doc.opId,
        machineId: doc.machineId,
        status: 'queued',
        kueJobId: doc.kueJobId
      },
      {
        $set: {
          status: 'pending_enqueue',
          kueJobId: null,
          relayToken: null,
          relayLeaseExpiresAt: null,
          nextEnqueueAt: null,
          updatedAt: now
        }
      },
      { new: true }
    );

    if (!updated) {
      stats.casMissed += 1;
      continue;
    }

    stats.requeuedToPending += 1;
    if (logger && typeof logger.info === 'function') {
      logger.info('Returned orphaned queued outbox intent to pending_enqueue for relay', {
        params: {
          opId: doc.opId,
          machineId: doc.machineId,
          revision: doc.revision,
          priorJobState: jobState
        }
      });
    }
  }

  return stats;
}

/**
 * Relays eligible `pending_enqueue` intents from authoritative MongoDB outbox to metadata-only
 * Kue jobs using atomic single-document relay-lease CAS and bounded exponential backoff.
 */
async function relayPendingEnqueues ({
  store,
  queue,
  configs = null,
  healthGate = null,
  authoritativeRevisionProvider = null,
  now = new Date(),
  batchSize = DEFAULT_RELAY_BATCH_SIZE,
  relayLeaseMs = DEFAULT_RELAY_LEASE_MS,
  baseBackoffMs = DEFAULT_ENQUEUE_BASE_BACKOFF_MS,
  maxBackoffMs = DEFAULT_ENQUEUE_MAX_BACKOFF_MS,
  username = 'outbox-relay',
  queueOptions = { priority: 'high', attempts: 1, removeOnComplete: true },
  shouldStop = null,
  logger = null
} = {}) {
  if (!store || typeof store.findOneAndUpdate !== 'function') {
    throw new Error('Durable outbox store with findOneAndUpdate() is required');
  }
  if (!queue || typeof queue.addJob !== 'function') {
    throw new Error('Device queue adapter with addJob() is required');
  }

  assertRelayHealthy({ healthGate, configs, operation: 'outbox relay pending enqueues' });

  const eligibilityFilter = {
    status: 'pending_enqueue',
    $and: [
      { $or: [{ nextEnqueueAt: null }, { nextEnqueueAt: { $lte: now } }] },
      { $or: [{ relayLeaseExpiresAt: null }, { relayLeaseExpiresAt: { $lte: now } }] }
    ]
  };

  const candidates = await queryStoreDocs(
    store,
    eligibilityFilter,
    { createdAt: 1, revision: 1 },
    batchSize
  );

  const stats = {
    scanned: candidates.length,
    enqueued: 0,
    enqueueFailed: 0,
    superseded: 0,
    blockedBySyncBarrier: 0,
    deferredByInFlightDispatch: 0,
    casMissed: 0
  };

  for (const doc of candidates) {
    if (typeof shouldStop === 'function' && shouldStop()) {
      break;
    }
    assertRelayHealthy({ healthGate, configs, operation: 'outbox relay claim' });
    const relayToken = crypto.randomBytes(16).toString('hex');
    const relayLeaseExpiresAt = new Date(now.getTime() + relayLeaseMs);

    const claimed = await store.findOneAndUpdate(
      {
        opId: doc.opId,
        machineId: doc.machineId,
        revision: doc.revision,
        ...eligibilityFilter
      },
      {
        $set: {
          relayToken,
          relayLeaseExpiresAt,
          lastRelayAt: now,
          updatedAt: now
        }
      },
      { new: true }
    );

    if (!claimed) {
      stats.casMissed += 1;
      continue;
    }

    const isStale = (await hasHigherRevision(store, claimed)) ||
      !(await matchesAuthoritativeRevision(authoritativeRevisionProvider, claimed));
    if (isStale) {
      await store.updateOne(
        {
          opId: claimed.opId,
          machineId: claimed.machineId,
          revision: claimed.revision,
          status: 'pending_enqueue',
          relayToken
        },
        {
          $set: {
            status: 'superseded',
            relayToken: null,
            relayLeaseExpiresAt: null,
            nextEnqueueAt: null,
            updatedAt: now
          }
        }
      );
      stats.superseded += 1;
      continue;
    }

    if (await hasUnresolvedSyncBarrier(store, claimed)) {
      await store.updateOne(
        {
          opId: claimed.opId,
          machineId: claimed.machineId,
          status: 'pending_enqueue',
          relayToken
        },
        {
          $set: {
            relayToken: null,
            relayLeaseExpiresAt: null,
            updatedAt: now
          }
        }
      );
      stats.blockedBySyncBarrier += 1;
      continue;
    }

    if (await hasInFlightDispatch(store, claimed)) {
      await store.updateOne(
        {
          opId: claimed.opId,
          machineId: claimed.machineId,
          status: 'pending_enqueue',
          relayToken
        },
        {
          $set: {
            relayToken: null,
            relayLeaseExpiresAt: null,
            updatedAt: now
          }
        }
      );
      stats.deferredByInFlightDispatch += 1;
      continue;
    }

    const nextAttemptNum = (claimed.enqueueAttempts || 0) + 1;
    const backoffMs = computeEnqueueBackoffMs(nextAttemptNum, { baseBackoffMs, maxBackoffMs });
    const nextEnqueueAtOnFailure = new Date(now.getTime() + backoffMs);

    const preEnqueueHealthGate = () => assertRelayHealthy({
      healthGate,
      configs,
      operation: 'outbox relay enqueue'
    });
    const releaseRelayLeaseOnHealthFailure = async () => {
      try {
        await store.updateOne(
          {
            opId: claimed.opId,
            machineId: claimed.machineId,
            status: 'pending_enqueue',
            relayToken
          },
          {
            $set: {
              relayToken: null,
              relayLeaseExpiresAt: null,
              updatedAt: now
            }
          }
        );
      } catch (_releaseErr) {
        // Bounded relayLeaseExpiresAt guarantees safe recovery even if lease release fails.
      }
    };

    try {
      preEnqueueHealthGate();
    } catch (healthErr) {
      await releaseRelayLeaseOnHealthFailure();
      throw healthErr;
    }

    try {
      await enqueueFromOutbox({
        store,
        queue,
        opId: claimed.opId,
        machineId: claimed.machineId,
        org: claimed.org,
        username,
        response: { method: 'fencedOutbox', data: {} },
        queueOptions,
        now,
        expectedRelayToken: relayToken,
        nextEnqueueAtOnFailure,
        healthGate: preEnqueueHealthGate
      });
      stats.enqueued += 1;
    } catch (err) {
      if (err && err.healthGateBlocked === true) {
        await releaseRelayLeaseOnHealthFailure();
        throw err;
      }
      stats.enqueueFailed += 1;
      if (!(err instanceof EnqueueFailedError)) {
        const errMsg = err && err.message ? String(err.message) : String(err);
        await store.updateOne(
          {
            opId: claimed.opId,
            machineId: claimed.machineId,
            status: 'pending_enqueue',
            relayToken
          },
          {
            $inc: { enqueueAttempts: 1 },
            $set: {
              lastEnqueueError: errMsg,
              relayToken: null,
              relayLeaseExpiresAt: null,
              nextEnqueueAt: nextEnqueueAtOnFailure,
              updatedAt: now
            }
          }
        );
      }
      if (logger && typeof logger.warn === 'function') {
        logger.warn('Outbox relay enqueue attempt failed; intent preserved for retry', {
          params: {
            opId: claimed.opId,
            machineId: claimed.machineId,
            revision: claimed.revision,
            err: err && err.message ? err.message : String(err)
          }
        });
      }
    }
  }

  return stats;
}

/**
 * Runs one full outbox recovery + completion-retry + relay sweep.
 * Lease recovery ALWAYS runs before pending_enqueue relay so an expired dispatching lease
 * opens its sync barrier before any newer revision for the same entity+device is enqueued.
 * Due completion projection retries (and expired completion lease recovery/escalation) run
 * durably in the same cycle without requiring duplicate Kue deliveries.
 */
async function runOutboxRelayCycle ({
  store,
  queue,
  configs = null,
  healthGate = null,
  authoritativeRevisionProvider = null,
  queuedJobStateResolver = null,
  completionHandlerResolver = null,
  now = new Date(),
  batchSize = DEFAULT_RELAY_BATCH_SIZE,
  recoveryBatchSize = DEFAULT_RECOVERY_BATCH_SIZE,
  completionBatchSize = DEFAULT_COMPLETION_BATCH_SIZE,
  relayLeaseMs = DEFAULT_RELAY_LEASE_MS,
  baseBackoffMs = DEFAULT_ENQUEUE_BASE_BACKOFF_MS,
  maxBackoffMs = DEFAULT_ENQUEUE_MAX_BACKOFF_MS,
  fallbackDispatchLeaseMs = DEFAULT_FALLBACK_DISPATCH_LEASE_MS,
  completionLeaseMs = null,
  fallbackCompletionLeaseMs = null,
  completionRetryBaseMs = null,
  completionRetryMaxMs = null,
  maxCompletionAttempts = null,
  username = 'outbox-relay',
  queueOptions = { priority: 'high', attempts: 1, removeOnComplete: true },
  shouldStop = null,
  logger = null
} = {}) {
  const stopRequested = () => typeof shouldStop === 'function' && shouldStop();

  assertRelayHealthy({ healthGate, configs, operation: 'outbox relay cycle' });

  const recovery = await recoverExpiredDispatchLeases({
    store,
    now,
    batchSize: recoveryBatchSize,
    fallbackDispatchLeaseMs,
    shouldStop,
    logger
  });
  if (stopRequested()) {
    return {
      recovery,
      completionRetries: {
        scanned: 0,
        leaseRecovery: { scanned: 0, recovered: 0, escalated: 0, casMissed: 0 },
        applied: 0,
        alreadyConverged: 0,
        retried: 0,
        escalated: 0,
        casMissed: 0,
        noHandler: 0,
        throttled: 0
      },
      orphanedQueued: { scanned: 0, requeuedToPending: 0, casMissed: 0, stillActiveInQueue: 0 },
      relay: {
        scanned: 0,
        enqueued: 0,
        enqueueFailed: 0,
        superseded: 0,
        blockedBySyncBarrier: 0,
        deferredByInFlightDispatch: 0,
        casMissed: 0
      },
      stoppedEarly: true
    };
  }

  assertRelayHealthy({ healthGate, configs, operation: 'outbox relay completion retries' });

  const { processDueCompletionRetries } = getPreDispatchFence();
  const completionRetries = await processDueCompletionRetries({
    outboxStore: store,
    now,
    batchSize: completionBatchSize,
    completionLeaseMs,
    fallbackCompletionLeaseMs,
    completionRetryBaseMs,
    completionRetryMaxMs,
    maxCompletionAttempts,
    completionHandlerResolver,
    logger
  });
  if (stopRequested()) {
    return {
      recovery,
      completionRetries,
      orphanedQueued: { scanned: 0, requeuedToPending: 0, casMissed: 0, stillActiveInQueue: 0 },
      relay: {
        scanned: 0,
        enqueued: 0,
        enqueueFailed: 0,
        superseded: 0,
        blockedBySyncBarrier: 0,
        deferredByInFlightDispatch: 0,
        casMissed: 0
      },
      stoppedEarly: true
    };
  }

  assertRelayHealthy({ healthGate, configs, operation: 'outbox relay orphan recovery' });

  const orphanedQueued = await recoverOrphanedQueuedJobs({
    store,
    queuedJobStateResolver,
    now,
    batchSize: recoveryBatchSize,
    shouldStop,
    logger
  });
  if (stopRequested()) {
    return {
      recovery,
      completionRetries,
      orphanedQueued,
      relay: {
        scanned: 0,
        enqueued: 0,
        enqueueFailed: 0,
        superseded: 0,
        blockedBySyncBarrier: 0,
        deferredByInFlightDispatch: 0,
        casMissed: 0
      },
      stoppedEarly: true
    };
  }

  assertRelayHealthy({ healthGate, configs, operation: 'outbox relay enqueue phase' });

  const relay = await relayPendingEnqueues({
    store,
    queue,
    configs,
    healthGate,
    authoritativeRevisionProvider,
    now,
    batchSize,
    relayLeaseMs,
    baseBackoffMs,
    maxBackoffMs,
    username,
    queueOptions,
    shouldStop,
    logger
  });
  return { recovery, completionRetries, orphanedQueued, relay };
}

class OutboxRelayWorker {
  constructor ({
    configs = null,
    store = null,
    queue = null,
    mongoUrl = null,
    requireIsolatedLoopback = false,
    expectedDatabaseName = null,
    authoritativeRevisionProvider = null,
    queuedJobStateResolver = null,
    completionHandlerResolver = null,
    intervalMs = DEFAULT_RELAY_INTERVAL_MS,
    relayLeaseMs = DEFAULT_RELAY_LEASE_MS,
    batchSize = DEFAULT_RELAY_BATCH_SIZE,
    recoveryBatchSize = DEFAULT_RECOVERY_BATCH_SIZE,
    completionBatchSize = DEFAULT_COMPLETION_BATCH_SIZE,
    baseBackoffMs = DEFAULT_ENQUEUE_BASE_BACKOFF_MS,
    maxBackoffMs = DEFAULT_ENQUEUE_MAX_BACKOFF_MS,
    fallbackDispatchLeaseMs = DEFAULT_FALLBACK_DISPATCH_LEASE_MS,
    completionLeaseMs = null,
    fallbackCompletionLeaseMs = null,
    completionRetryBaseMs = null,
    completionRetryMaxMs = null,
    maxCompletionAttempts = null,
    stopDrainTimeoutMs = DEFAULT_STOP_DRAIN_TIMEOUT_MS,
    username = 'outbox-relay',
    healthGate = null,
    logger = null
  } = {}) {
    this.configs = configs;
    this.store = store;
    this.queue = queue;
    this.mongoUrl = mongoUrl;
    this.requireIsolatedLoopback = Boolean(requireIsolatedLoopback);
    this.expectedDatabaseName = expectedDatabaseName;
    this.authoritativeRevisionProvider = authoritativeRevisionProvider;
    this.queuedJobStateResolver = queuedJobStateResolver;
    this.completionHandlerResolver = completionHandlerResolver;
    this.intervalMs = intervalMs;
    this.relayLeaseMs = relayLeaseMs;
    this.batchSize = batchSize;
    this.recoveryBatchSize = recoveryBatchSize;
    this.completionBatchSize = completionBatchSize;
    this.baseBackoffMs = baseBackoffMs;
    this.maxBackoffMs = maxBackoffMs;
    this.fallbackDispatchLeaseMs = fallbackDispatchLeaseMs;
    this.completionLeaseMs = completionLeaseMs;
    this.fallbackCompletionLeaseMs = fallbackCompletionLeaseMs;
    this.completionRetryBaseMs = completionRetryBaseMs;
    this.completionRetryMaxMs = completionRetryMaxMs;
    this.maxCompletionAttempts = maxCompletionAttempts;
    this.stopDrainTimeoutMs = stopDrainTimeoutMs;
    this.username = username;
    this.healthGate = healthGate;
    this.logger = logger;
    this.handle = null;
    this.running = false;
    this.stopping = false;
    this.inFlightCycle = null;
    this.activeDrainPromise = null;
  }

  resolveAndGuardMongoTarget () {
    const targetUrl = this.mongoUrl !== null && this.mongoUrl !== undefined
      ? this.mongoUrl
      : (this.configs && typeof this.configs.get === 'function'
          ? this.configs.get('mongoUrl')
          : '');
    return assertExplicitMongoTarget(targetUrl, {
      requireIsolatedLoopback: this.requireIsolatedLoopback,
      expectedDatabaseName: this.expectedDatabaseName
    });
  }

  isStopped () {
    return this.handle === null && !this.running && this.inFlightCycle === null;
  }

  start () {
    if (!isOutboxRelayEnabled(this.configs)) {
      return false;
    }
    this.resolveAndGuardMongoTarget();

    if (!Number.isSafeInteger(this.intervalMs) || this.intervalMs < 100) {
      throw new Error('Invalid outbox relay intervalMs');
    }
    if (!Number.isSafeInteger(this.relayLeaseMs) || this.relayLeaseMs < 1000) {
      throw new Error('Invalid outbox relay relayLeaseMs');
    }
    if (!Number.isSafeInteger(this.batchSize) || this.batchSize < 1) {
      throw new Error('Invalid outbox relay batchSize');
    }
    if (!Number.isFinite(this.stopDrainTimeoutMs) || this.stopDrainTimeoutMs < 0) {
      throw new Error('Invalid outbox relay stopDrainTimeoutMs');
    }
    if (!this.store || !this.queue) {
      throw new Error('OutboxRelayWorker requires explicit store and queue');
    }
    if (
      this.stopping &&
      (this.running || this.inFlightCycle !== null || this.activeDrainPromise !== null)
    ) {
      return false;
    }
    if (this.handle !== null) {
      return true;
    }

    this.stopping = false;
    this.handle = setInterval(() => {
      if (this.stopping) {
        return;
      }
      this.runOnce().catch((err) => {
        if (this.logger && typeof this.logger.error === 'function') {
          this.logger.error('Outbox relay cycle failed', {
            params: { err: err && err.message ? err.message : String(err) }
          });
        }
      });
    }, this.intervalMs);
    if (typeof this.handle.unref === 'function') {
      this.handle.unref();
    }
    return true;
  }

  async runOnce ({ now = new Date() } = {}) {
    if (this.stopping) {
      return { skipped: true, reason: 'stopping' };
    }
    if (!isOutboxRelayEnabled(this.configs)) {
      return { skipped: true, reason: 'feature_flag_disabled' };
    }
    this.resolveAndGuardMongoTarget();

    assertRelayHealthy({
      healthGate: this.healthGate,
      configs: this.configs,
      operation: 'outbox relay cycle'
    });

    if (this.running || this.inFlightCycle !== null) {
      return { skipped: true, reason: 'already_running' };
    }

    this.running = true;
    let cycleResult;
    let cycleError = null;
    let hasError = false;

    const trackedCycle = (async () => {
      try {
        cycleResult = await runOutboxRelayCycle({
          store: this.store,
          queue: this.queue,
          configs: this.configs,
          healthGate: this.healthGate,
          authoritativeRevisionProvider: this.authoritativeRevisionProvider,
          queuedJobStateResolver: this.queuedJobStateResolver,
          completionHandlerResolver: this.completionHandlerResolver,
          now,
          batchSize: this.batchSize,
          recoveryBatchSize: this.recoveryBatchSize,
          completionBatchSize: this.completionBatchSize,
          relayLeaseMs: this.relayLeaseMs,
          baseBackoffMs: this.baseBackoffMs,
          maxBackoffMs: this.maxBackoffMs,
          fallbackDispatchLeaseMs: this.fallbackDispatchLeaseMs,
          completionLeaseMs: this.completionLeaseMs,
          fallbackCompletionLeaseMs: this.fallbackCompletionLeaseMs,
          completionRetryBaseMs: this.completionRetryBaseMs,
          completionRetryMaxMs: this.completionRetryMaxMs,
          maxCompletionAttempts: this.maxCompletionAttempts,
          username: this.username,
          shouldStop: () => this.stopping,
          logger: this.logger
        });
      } catch (err) {
        cycleError = err;
        hasError = true;
      } finally {
        this.running = false;
        if (this.inFlightCycle === trackedCycle) {
          this.inFlightCycle = null;
        }
      }
      return { error: cycleError };
    })();

    this.inFlightCycle = trackedCycle;
    await trackedCycle;
    if (hasError) {
      throw cycleError;
    }
    return cycleResult;
  }

  stop ({ drainTimeoutMs = this.stopDrainTimeoutMs } = {}) {
    if (!Number.isFinite(drainTimeoutMs) || drainTimeoutMs < 0) {
      throw new Error('Invalid outbox relay drainTimeoutMs');
    }

    this.stopping = true;
    if (this.handle !== null) {
      clearInterval(this.handle);
      this.handle = null;
    }

    if (this.activeDrainPromise !== null) {
      return this.activeDrainPromise;
    }

    const inFlight = this.inFlightCycle;
    if (!inFlight) {
      return Promise.resolve({
        stopped: true,
        drained: true,
        timedOut: false,
        hadInFlight: false,
        inFlight: false,
        cycleError: null
      });
    }

    const drainPromise = (async () => {
      let timeoutHandle = null;
      const timeoutToken = { __drainTimedOut: true };
      const timeoutPromise = new Promise((resolve) => {
        timeoutHandle = setTimeout(() => resolve(timeoutToken), drainTimeoutMs);
      });

      try {
        const winner = await Promise.race([inFlight, timeoutPromise]);
        if (winner === timeoutToken) {
          const stillInFlight = this.running || this.inFlightCycle !== null;
          if (stillInFlight) {
            if (this.logger && typeof this.logger.warn === 'function') {
              this.logger.warn(
                'Outbox relay drain timed out with in-flight cycle still running; ' +
                'not marking stopped and preserving leased state for safe recovery',
                { params: { drainTimeoutMs } }
              );
            }
            return {
              stopped: false,
              drained: false,
              timedOut: true,
              hadInFlight: true,
              inFlight: true,
              cycleError: null
            };
          }
          return {
            stopped: true,
            drained: true,
            timedOut: false,
            hadInFlight: true,
            inFlight: false,
            cycleError: null
          };
        }

        return {
          stopped: true,
          drained: true,
          timedOut: false,
          hadInFlight: true,
          inFlight: false,
          cycleError: winner ? winner.error : null
        };
      } finally {
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
        }
        if (this.activeDrainPromise === drainPromise) {
          this.activeDrainPromise = null;
        }
      }
    })();

    this.activeDrainPromise = drainPromise;
    return drainPromise;
  }
}

module.exports = {
  DEFAULT_RELAY_INTERVAL_MS,
  DEFAULT_RELAY_LEASE_MS,
  DEFAULT_RELAY_BATCH_SIZE,
  DEFAULT_RECOVERY_BATCH_SIZE,
  DEFAULT_COMPLETION_BATCH_SIZE,
  DEFAULT_ENQUEUE_BASE_BACKOFF_MS,
  DEFAULT_ENQUEUE_MAX_BACKOFF_MS,
  DEFAULT_FALLBACK_DISPATCH_LEASE_MS,
  DEFAULT_STOP_DRAIN_TIMEOUT_MS,
  PRODUCTION_DATABASE_NAMES,
  PRODUCTION_MONGO_PORTS,
  PRODUCTION_REDIS_PORTS,
  ExplicitMongoTargetError,
  isOutboxRelayEnabled,
  extractMongoDatabaseName,
  assertExplicitMongoTarget,
  assertExplicitRedisTarget,
  computeEnqueueBackoffMs,
  recoverExpiredDispatchLeases,
  recoverOrphanedQueuedJobs,
  relayPendingEnqueues,
  runOutboxRelayCycle,
  OutboxRelayWorker
};
